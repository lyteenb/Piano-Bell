import vocabulary from './duet/vocabulary.json'
import { writeMidi } from './midi'
import { runDuetInference, runEngraving } from './workers'
import type {
  DuetArtifacts, DuetFrame, DuetRecord, EngravingConfig, MidiNoteEvent, ParsedMidi, SyncMap, SyncPoint, TranskunResult,
} from './types'

function sortPerformanceNotes(notes: MidiNoteEvent[]): MidiNoteEvent[] {
  return notes.map((n, i) => ({ ...n, id: `perf-${i}` })).sort((a, b) =>
    a.start - b.start || a.track - b.track || a.channel - b.channel || a.pitch - b.pitch || a.end - b.end,
  )
}

export function performanceFromTranskun(result: TranskunResult, name: string): ParsedMidi {
  const notes = sortPerformanceNotes(result.notes.map((n, index) => ({
    id: `note-${index}`, sourceId: index, track: 0, channel: 0, pitch: n.pitch, velocity: n.velocity,
    start: n.onsetSample / result.sampleRate, end: (n.onsetSample + n.durationSample) / result.sampleRate,
  })))
  const pedal = result.pedal.map((p) => ({ time: p.sample / result.sampleRate, value: p.on ? 127 : 0 })).sort((a, b) => a.time - b.time)
  const duration = Math.max(notes[notes.length - 1]?.end ?? 0, pedal[pedal.length - 1]?.time ?? 0)
  return {
    name, format: 0, ppq: 480,
    tracks: [{ index: 0, name: 'Transkun performance', noteCount: notes.length, channels: [0] }],
    notes, pedal,
    tempos: [{ time: 0, microsecondsPerBeat: 500000, bpm: 120 }],
    timeSignatures: [{ tick: 0, time: 0, numerator: 4, denominator: 4 }],
    keySignatures: [], channelEvents: [], duration, endTime: duration,
    cleanup: { inputNoteOnEvents: result.notes.length, retainedNotes: notes.length, unmatchedNoteOffEvents: 0, nonpositiveDurationNotes: 0, unclosedNoteOnEvents: 0 },
  }
}

export function normalizedPerformance(parsed: ParsedMidi): ParsedMidi {
  return { ...parsed, notes: sortPerformanceNotes(parsed.notes) }
}

function reviewList(review: unknown): unknown[] {
  if (Array.isArray(review)) return review
  if (review && typeof review === 'object') {
    const obj = review as Record<string, any>
    if (Array.isArray(obj.items)) return obj.items
    if (Array.isArray(obj.reviews)) return obj.reviews
    const values = Object.values(obj).filter((v) => Array.isArray(v))
    if (values.length) return values.flat()
    return Object.keys(obj).length ? [obj] : []
  }
  return []
}

function buildScoreMidi(scoreNotes: number[][]): Uint8Array {
  const notes: MidiNoteEvent[] = scoreNotes.filter((row) => row[2] > 0).map((row, index) => ({
    id: `score-${index}`, track: row[3] >= 1 ? 1 : 0, channel: row[3] >= 1 ? 1 : 0,
    pitch: row[0], velocity: 80, start: row[1] * 0.5, end: (row[1] + row[2]) * 0.5, staff: row[3],
  }))
  return writeMidi(notes, { ppq: 480, tempoMicroseconds: 500000 })
}

function buildSync(performance: ParsedMidi, records: DuetRecord[], sorted: MidiNoteEvent[], barStarts: number[], barLengths: number[], duration: number): SyncMap {
  const points: SyncPoint[] = []
  for (const record of records) {
    const perf = sorted[record.input_id]
    if (!perf) continue
    const barIndex = Math.max(0, Math.min(barStarts.length - 1, record.bar))
    const fraction = vocabulary.fraction_ticks[record.row[2]] ?? 0
    const beat = (barStarts[barIndex] ?? 0) + record.row[1] + fraction / 480
    points.push({ inputId: record.input_id, scoreBar: record.bar, scoreBeat: beat, performanceTime: perf.start, pitch: record.pitch })
  }
  points.sort((a, b) => a.performanceTime - b.performanceTime || a.scoreBeat - b.scoreBeat)
  const lastBar = barStarts.length ? (barStarts[barStarts.length - 1] + (barLengths[barLengths.length - 1] ?? 0)) : 0
  void performance
  return { duration, scoreDurationQuarters: lastBar, bpm: 120, points }
}

async function engraveFromRecords(
  performance: ParsedMidi, records: DuetRecord[], frames: DuetFrame[], title: string,
  engravingConfig: EngravingConfig, progressStart: number, progressSpan: number,
  onProgress: (progress: Record<string, unknown>) => void,
): Promise<DuetArtifacts> {
  const normalized = normalizedPerformance(performance)
  const sorted = normalized.notes
  const duration = Math.max(normalized.duration, ...sorted.map((n) => n.end))
  const frameRows = frames.map((f) => [
    f.time, f.p_background, f.p_ordinary_beat, f.p_downbeat, f.p_any_beat,
    f.phase_cos_raw, f.phase_sin_raw, f.bar_phase_0_1,
  ])
  onProgress({ stage: 'engrave', progress: progressStart, message: '可读化排版 · 加载 DuET 原版 Python 模块', step: 'pyodide' })
  const engraving = await runEngraving({
    performance: {
      notes: sorted.map((n) => ({ pitch: n.pitch, onset: n.start, offset: n.end, vel: n.velocity })),
      pedal_time: normalized.pedal.map((p) => p.time),
      pedal_value: normalized.pedal.map((p) => p.value),
      duration_sec: duration,
    },
    records, frames: frameRows, title,
    config: engravingConfig as unknown as Record<string, unknown>,
    engraving_version: '1.3.2',
  }, (p) => {
    const stage = String(p.stage ?? 'engrave')
    onProgress({
      ...p,
      progress: progressStart + Number(p.progress ?? 0) * progressSpan,
      step: stage === 'pyodide' ? 'pyodide' : 'engrave',
    })
  })
  const scoreMidi = buildScoreMidi(engraving.score_notes)
  const sync = buildSync(normalized, records, sorted, engraving.bar_starts, engraving.bar_lengths, duration)
  onProgress({ stage: 'done', progress: 1, message: 'DuET 完成', step: 'complete' })
  return {
    musicxml: engraving.musicxml,
    review: reviewList(engraving.review),
    scoreMidi, records, frames,
    report: {
      ...engraving.report,
      summary: engraving.summary,
      input_notes: sorted.length,
      windows: Math.ceil((Math.max(...sorted.map((n) => n.start)) + 32) / 32),
      model: 'Wayne42/DuET epoch83 · ONNX FP32 · WebGPU',
      cleanup_policy: 'DuET input is always the raw Transkun/imported performance MIDI; optional cleanup only affects playback/export.',
    },
    sync, engravingConfig,
  }
}

export async function runDuetPipeline(
  performance: ParsedMidi, title: string, engravingConfig: EngravingConfig,
  onProgress: (progress: Record<string, unknown>) => void,
): Promise<DuetArtifacts> {
  const normalized = normalizedPerformance(performance)
  const notes = normalized.notes
  if (!notes.length) throw new Error('没有可用于 DuET 的有效音符。')
  const duration = Math.max(normalized.duration, ...notes.map((n) => n.end))
  onProgress({ stage: 'duet', progress: 0.02, message: '启动 DuET FP32 / WebGPU', step: 'duet-model' })
  const duet = await runDuetInference(notes, normalized.pedal, duration, (p) => {
    const raw = Number(p.progress ?? 0)
    const stage = String(p.stage ?? 'duet')
    onProgress({
      ...p,
      progress: 0.02 + raw * 0.48,
      step: stage === 'decode' || stage === 'done' ? 'duet-decode' : 'duet-model',
    })
  })
  return engraveFromRecords(normalized, duet.records, duet.frames, title, engravingConfig, 0.52, 0.46, onProgress)
}

export async function reengraveWithConfig(
  performance: ParsedMidi, records: DuetRecord[], frames: DuetFrame[], title: string,
  engravingConfig: EngravingConfig, onProgress: (progress: Record<string, unknown>) => void,
): Promise<DuetArtifacts> {
  return engraveFromRecords(normalizedPerformance(performance), records, frames, title, engravingConfig, 0.04, 0.92, onProgress)
}

export function framesToCsv(frames: DuetFrame[]): string {
  const head = 'performance_time_sec,p_background,p_ordinary_beat,p_downbeat,p_any_beat,phase_cos_raw,phase_sin_raw,bar_phase_0_1'
  return head + '\n' + frames.map((f) => [
    f.time, f.p_background, f.p_ordinary_beat, f.p_downbeat, f.p_any_beat, f.phase_cos_raw, f.phase_sin_raw, f.bar_phase_0_1,
  ].join(',')).join('\n')
}
