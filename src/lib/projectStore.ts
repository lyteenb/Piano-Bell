import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { fromBase64, parseDuetScoreMidiForPlayback, toBase64, writeCleanedDuetScoreMidi, writeMidi } from './midi'
import { framesToCsv } from './pipeline'
import type { CleanedResult, DuetArtifacts, MidiNoteEvent, ParsedMidi, ProjectRecord } from './types'

const DB_NAME = 'piano-bell-local'
const DB_VERSION = 1

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('media')) db.createObjectStore('media')
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => { db.close(); dbPromise = null }
      db.onclose = () => { dbPromise = null }
      resolve(db)
    }
    req.onerror = () => {
      dbPromise = null
      reject(req.error ?? new Error('无法打开本地项目数据库'))
    }
  })
  return dbPromise
}

async function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode)
    const request = run(transaction.objectStore(store))
    transaction.oncomplete = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('本地存储失败'))
    transaction.onerror = () => reject(transaction.error ?? new Error('本地存储事务失败'))
    transaction.onabort = () => reject(transaction.error ?? new Error('本地存储事务已中止'))
  })
}

// Metadata and its source must commit together. A successful put can
// still be followed by a transaction abort (for example, quota exhaustion).
async function editProject(write: (transaction: IDBTransaction) => void): Promise<void> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['projects', 'media'], 'readwrite')
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error ?? new Error('项目写入中止'))
    try { write(transaction) } catch (error) {
      transaction.abort()
      reject(error)
    }
  })
}

export async function saveProject(project: ProjectRecord, source?: Blob): Promise<void> {
  await editProject(transaction => {
    transaction.objectStore('projects').put({ ...project, updatedAt: Date.now() })
    if (source) transaction.objectStore('media').put(source, project.id)
  })
}

export async function loadProject(id: string): Promise<ProjectRecord | null> {
  const result = await tx<ProjectRecord | undefined>('projects', 'readonly', (s) => s.get(id))
  return result ?? null
}

export async function listProjects(): Promise<ProjectRecord[]> {
  const result = await tx<ProjectRecord[]>('projects', 'readonly', (s) => s.getAll())
  return (result ?? []).sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function deleteProject(id: string): Promise<void> {
  await editProject(transaction => {
    transaction.objectStore('projects').delete(id)
    transaction.objectStore('media').delete(id)
  })
}

export async function saveProjectMedia(id: string, blob: Blob): Promise<void> {
  await tx('media', 'readwrite', (s) => s.put(blob, id))
}

export async function loadProjectMedia(id: string): Promise<Blob | null> {
  const result = await tx<Blob | undefined>('media', 'readonly', (s) => s.get(id))
  return result ?? null
}

export async function deleteProjectMedia(id: string): Promise<void> {
  await tx('media', 'readwrite', (s) => s.delete(id))
}

export function newProjectId(): string {
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1500)
}

export function downloadText(text: string, filename: string, type = 'text/plain;charset=utf-8'): void {
  downloadBlob(new Blob([text], { type }), filename)
}

export function safeDownloadBase(name: string): string {
  return (name.replace(/\.[^.]+$/, '').trim() || 'piano-bell').replace(/[\\/:*?"<>|]+/g, '_')
}

export interface BundleInput {
  project: ProjectRecord
  performance?: ParsedMidi
  duet?: DuetArtifacts
  cleaned?: CleanedResult
  sourceBlob?: Blob | null
}

export function buildProjectBundle(input: BundleInput): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  const manifest = {
    format: 'piano-bell-project-v1',
    app: 'Piano Bell',
    createdAt: new Date().toISOString(),
    project: { ...input.project, duet: input.project.duet ? { ...input.project.duet, scoreMidiBase64: undefined } : undefined },
  }
  files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2))
  if (input.performance) {
    files['performance.mid'] = writeMidi(input.performance.notes, {
      pedal: input.performance.pedal,
      ppq: input.performance.ppq || 960,
      tempoMicroseconds: input.performance.tempos[0]?.microsecondsPerBeat ?? 500000,
      tempos: input.performance.tempos,
      timeSignatures: input.performance.timeSignatures,
      pedalChannels: [0],
    })
  }
  if (input.cleaned) {
    files['performance.cleaned.mid'] = writeMidi(input.cleaned.notes, {
      pedal: input.cleaned.pedal,
      ppq: input.performance?.ppq || 960,
      tempoMicroseconds: input.performance?.tempos[0]?.microsecondsPerBeat ?? 500000,
      tempos: input.performance?.tempos,
      timeSignatures: input.performance?.timeSignatures,
      pedalChannels: input.cleaned.handSplit ? [0, 2] : [0],
    })
    files['cleanup.report.json'] = strToU8(JSON.stringify(input.cleaned.report, null, 2))
  }
  if (input.duet) {
    files['score.musicxml'] = strToU8(input.duet.musicxml)
    files['score.mid'] = input.duet.scoreMidi
    if (input.project.cleanupOptions?.useDuetMidi && input.project.cleanupOptions?.cleanDuetMidi && input.duet.scoreMidi?.byteLength && input.cleaned) {
      const duetPlayback = parseDuetScoreMidiForPlayback(input.duet.scoreMidi, 'score.midi')
      files['score.cleaned.midi'] = writeCleanedDuetScoreMidi(duetPlayback, input.cleaned.notes)
    }
    files['review.json'] = strToU8(JSON.stringify(input.duet.review, null, 2))
    files['report.json'] = strToU8(JSON.stringify(input.duet.report, null, 2))
    files['sync.json'] = strToU8(JSON.stringify(input.duet.sync, null, 2))
    files['frames.csv'] = strToU8(framesToCsv(input.duet.frames))
  }
  // Source blobs are read asynchronously in buildProjectBundleWithSource.
  return zipSync(files, { level: 6 })
}

export const MAX_BUNDLE_SOURCE_BYTES = 300 * 1024 * 1024

export async function buildProjectBundleWithSource(input: BundleInput): Promise<Uint8Array> {
  const base = safeDownloadBase(input.project.name)
  const files: Record<string, Uint8Array> = {}
  const manifest = {
    format: 'piano-bell-project-v1',
    app: 'Piano Bell',
    createdAt: new Date().toISOString(),
    project: { ...input.project, duet: input.project.duet ? { ...input.project.duet, scoreMidiBase64: undefined } : undefined },
  }
  files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2))
  if (input.performance) {
    files['performance.mid'] = writeMidi(input.performance.notes, {
      pedal: input.performance.pedal,
      ppq: input.performance.ppq || 960,
      tempoMicroseconds: input.performance.tempos[0]?.microsecondsPerBeat ?? 500000,
      tempos: input.performance.tempos,
      timeSignatures: input.performance.timeSignatures,
      pedalChannels: [0],
    })
  }
  if (input.cleaned) {
    files['performance.cleaned.mid'] = writeMidi(input.cleaned.notes, {
      pedal: input.cleaned.pedal,
      ppq: input.performance?.ppq || 960,
      tempoMicroseconds: input.performance?.tempos[0]?.microsecondsPerBeat ?? 500000,
      tempos: input.performance?.tempos,
      timeSignatures: input.performance?.timeSignatures,
      pedalChannels: input.cleaned.handSplit ? [0, 2] : [0],
    })
    files['cleanup.report.json'] = strToU8(JSON.stringify(input.cleaned.report, null, 2))
  }
  if (input.duet) {
    files['score.musicxml'] = strToU8(input.duet.musicxml)
    files['score.mid'] = input.duet.scoreMidi
    if (input.project.cleanupOptions?.useDuetMidi && input.project.cleanupOptions?.cleanDuetMidi && input.duet.scoreMidi?.byteLength && input.cleaned) {
      const duetPlayback = parseDuetScoreMidiForPlayback(input.duet.scoreMidi, 'score.midi')
      files['score.cleaned.midi'] = writeCleanedDuetScoreMidi(duetPlayback, input.cleaned.notes)
    }
    files['review.json'] = strToU8(JSON.stringify(input.duet.review, null, 2))
    files['report.json'] = strToU8(JSON.stringify(input.duet.report, null, 2))
    files['sync.json'] = strToU8(JSON.stringify(input.duet.sync, null, 2))
    files['frames.csv'] = strToU8(framesToCsv(input.duet.frames))
  }
  if (input.sourceBlob && input.sourceBlob.size <= MAX_BUNDLE_SOURCE_BYTES) {
    const ext = input.project.sourceName.split('.').pop() || 'bin'
    files[`source.${ext}`] = new Uint8Array(await input.sourceBlob.arrayBuffer())
  }
  void base
  return zipSync(files, { level: 6 })
}

export function parseProjectBundle(bytes: Uint8Array): { manifest: any; files: Record<string, Uint8Array> } {
  const files = unzipSync(bytes)
  if (!files['manifest.json']) throw new Error('项目包缺少 manifest.json')
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  if (manifest.format !== 'piano-bell-project-v1') throw new Error('不是 Piano Bell 项目包')
  const midi: ParsedMidi | undefined = manifest.project?.performanceMidi
  if (!midi || !Array.isArray(midi.notes) || !midi.notes.length ||
    !Number.isFinite(midi.duration) || midi.duration < 0 ||
    !Array.isArray(midi.tempos) || !Array.isArray(midi.pedal) || !Array.isArray(midi.timeSignatures) ||
    midi.notes.some(note => !note || !Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127 ||
      !Number.isFinite(note.start) || !Number.isFinite(note.end) || note.end < note.start || !Number.isFinite(note.velocity))) {
    throw new Error('项目包中的演奏 MIDI 数据不完整或格式错误。')
  }
  return { manifest, files }
}

export function duetToProjectRecord(duet: DuetArtifacts): NonNullable<ProjectRecord['duet']> {
  return {
    musicxml: duet.musicxml,
    review: duet.review,
    scoreMidiBase64: toBase64(duet.scoreMidi),
    records: duet.records,
    frames: duet.frames,
    report: duet.report,
    sync: duet.sync,
    engravingConfig: duet.engravingConfig,
  }
}

export function duetFromProjectRecord(record: NonNullable<ProjectRecord['duet']>): DuetArtifacts {
  return {
    musicxml: record.musicxml,
    review: record.review,
    scoreMidi: record.scoreMidiBase64 ? fromBase64(record.scoreMidiBase64) : new Uint8Array(),
    records: record.records,
    frames: record.frames,
    report: record.report,
    sync: record.sync,
    engravingConfig: record.engravingConfig,
  }
}

export function projectMidiForPlayback(project: ProjectRecord): ParsedMidi | null {
  return project.performanceMidi ?? null
}

export function notesToPerformance(notes: MidiNoteEvent[], name: string, duration: number, pedal: Array<{ time: number; value: number }> = []): ParsedMidi {
  let resolvedDuration = Number.isFinite(duration) ? Math.max(0, duration) : 0
  for (const note of notes) if (Number.isFinite(note.end) && note.end > resolvedDuration) resolvedDuration = note.end
  for (const ev of pedal) if (Number.isFinite(ev.time) && ev.time > resolvedDuration) resolvedDuration = ev.time
  return {
    name, format: 0, ppq: 480,
    tracks: [{ index: 0, name: 'Performance', noteCount: notes.length, channels: [0] }],
    notes, pedal,
    tempos: [{ time: 0, bpm: 120, microsecondsPerBeat: 500000 }],
    timeSignatures: [{ tick: 0, time: 0, numerator: 4, denominator: 4 }],
    keySignatures: [], channelEvents: [], duration: resolvedDuration, endTime: resolvedDuration,
    cleanup: { inputNoteOnEvents: notes.length, retainedNotes: notes.length, unmatchedNoteOffEvents: 0, nonpositiveDurationNotes: 0, unclosedNoteOnEvents: 0 },
  }
}
