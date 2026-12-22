import { useSyncExternalStore } from 'react'
import { computePcmPeaks, extractMonoAudio, type MonoAudio } from './media'

export const AUDIO_PREP_PEAK_BUCKETS = 260
const AUDIO_PREP_DONE_RAW_PROGRESS = 0.82
const MAX_CACHED_TASKS = 3
const TASK_STORE_LISTENERS = new Set<() => void>()

export type AudioPrepStatus = 'running' | 'ready' | 'error'
export type AudioPrepStep = 'container' | 'decode' | 'resample'

export interface AudioPrepSnapshot {
  key: string
  status: AudioPrepStatus
  /** 0..1 phase progress for the waveform/prep UI (99% max while still running). */
  progress: number
  /** Raw progress emitted by extractMonoAudio (0.02..0.82), used to line up pipeline stages. */
  rawProgress: number
  step: AudioPrepStep
  error: string | null
  duration: number
  peaks: number[]
  mono: MonoAudio | null
  submitted: boolean
}

export interface AudioPrepHandle {
  key: string
  getSnapshot: () => AudioPrepSnapshot
  promise: Promise<MonoAudio>
  subscribe: (listener: () => void) => () => void
}

interface AudioPrepTask extends AudioPrepHandle {
  file: File
  controller: AbortController
  snapshot: AudioPrepSnapshot
  listeners: Set<() => void>
  workerJobId: string | null
}

interface WorkerAudioPrepResult extends MonoAudio {
  peaks: number[]
}

interface AudioPrepWorkerJob {
  resolve: (result: WorkerAudioPrepResult) => void
  reject: (error: Error) => void
  onProgress: (progress: number, message: string) => void
}

const tasks = new Map<string, AudioPrepTask>()
const debugStats = { created: 0, aborted: 0, completed: 0 }
let audioPrepWorker: Worker | null = null
const audioPrepWorkerJobs = new Map<string, AudioPrepWorkerJob>()
let audioPrepJobSequence = 0

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  try { return new DOMException('Aborted', 'AbortError') } catch { return new Error('Aborted') }
}

export function audioPrepKeyForFile(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}|${file.type}`
}

export function audioPrepStepForProgress(rawProgress: number, message = ''): AudioPrepStep {
  if (rawProgress <= 0.03 || message.includes('容器')) return 'container'
  if (rawProgress >= 0.72 || message.includes('重采样') || message.includes('准备完成')) return 'resample'
  return 'decode'
}

export function audioPrepPhasePercent(snapshot: AudioPrepSnapshot): number {
  if (snapshot.status === 'ready') return 100
  return Math.max(0, Math.min(99, Math.round(snapshot.progress * 100)))
}

export function audioPrepLabel(snapshot: AudioPrepSnapshot): string {
  if (snapshot.status === 'ready') return '音频准备完成'
  return `处理频谱图中 · ${audioPrepPhasePercent(snapshot)}%`
}

/** Keep audio prep below the 18% Transkun handoff so the pipeline never jumps while PCM is still preparing. */
export function audioPrepOverallProgress(snapshot: AudioPrepSnapshot): number {
  if (snapshot.status === 'ready') return 0.18
  const raw = Math.max(0, Math.min(AUDIO_PREP_DONE_RAW_PROGRESS, Number.isFinite(snapshot.rawProgress) ? snapshot.rawProgress : 0))
  return Math.max(0.02, Math.min(0.17, 0.02 + raw * 0.16))
}

function notifyStore(): void {
  for (const listener of [...TASK_STORE_LISTENERS]) listener()
}

function publishDebugState(): void {
  if (typeof window === 'undefined' || !import.meta.env.DEV) return
  ;(window as any).__pianoBellAudioPrep = {
    ...debugStats,
    worker: Boolean(audioPrepWorker),
    cache: [...tasks.values()].map((task) => ({
      key: task.key,
      status: task.snapshot.status,
      submitted: task.snapshot.submitted,
      progress: audioPrepPhasePercent(task.snapshot),
    })),
  }
}

function publishTask(task: AudioPrepTask, patch: Partial<AudioPrepSnapshot>): void {
  task.snapshot = { ...task.snapshot, ...patch }
  for (const listener of [...task.listeners]) listener()
  notifyStore()
  publishDebugState()
}

function publishProgress(task: AudioPrepTask, raw: number, message: string): void {
  if (task.controller.signal.aborted || tasks.get(task.key) !== task) return
  const rawProgress = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0
  publishTask(task, {
    status: 'running',
    rawProgress,
    progress: Math.min(0.99, rawProgress / AUDIO_PREP_DONE_RAW_PROGRESS),
    step: audioPrepStepForProgress(rawProgress, message),
    error: null,
  })
}

function failAudioPrepWorker(error: Error): void {
  for (const job of audioPrepWorkerJobs.values()) job.reject(error)
  audioPrepWorkerJobs.clear()
}

function ensureAudioPrepWorker(): Worker {
  if (audioPrepWorker) return audioPrepWorker
  const worker = new Worker(new URL('../workers/audioPrep.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (event: MessageEvent) => {
    const data = event.data as {
      type?: string
      id?: string
      progress?: number
      message?: string
      result?: WorkerAudioPrepResult
      error?: string
    }
    if (!data || typeof data.id !== 'string') return
    const job = audioPrepWorkerJobs.get(data.id)
    if (!job) return
    if (data.type === 'progress') {
      job.onProgress(Number.isFinite(data.progress) ? Number(data.progress) : 0, String(data.message ?? ''))
      return
    }
    audioPrepWorkerJobs.delete(data.id)
    if (data.type === 'done' && data.result) job.resolve(data.result)
    else job.reject(new Error(data.error || '音频预处理失败'))
  }
  worker.onerror = (event) => {
    failAudioPrepWorker(new Error(event.message || '音频预处理 Worker 运行失败'))
    worker.terminate()
    if (audioPrepWorker === worker) audioPrepWorker = null
  }
  audioPrepWorker = worker
  return worker
}

async function runAudioPrepOnMainThread(task: AudioPrepTask): Promise<WorkerAudioPrepResult> {
  const mono = await extractMonoAudio(task.file, 44100, (raw, message) => publishProgress(task, raw, message), task.controller.signal)
  return { ...mono, peaks: computePcmPeaks(mono.pcm, AUDIO_PREP_PEAK_BUCKETS) }
}

function runAudioPrepInWorker(task: AudioPrepTask): Promise<WorkerAudioPrepResult> {
  let worker: Worker
  try {
    worker = ensureAudioPrepWorker()
  } catch {
    return runAudioPrepOnMainThread(task)
  }
  const jobId = `${task.key}#${++audioPrepJobSequence}`
  task.workerJobId = jobId
  return new Promise<WorkerAudioPrepResult>((resolve, reject) => {
    audioPrepWorkerJobs.set(jobId, {
      resolve: (result) => {
        task.workerJobId = null
        resolve(result)
      },
      reject: (error) => {
        task.workerJobId = null
        reject(error)
      },
      onProgress: (progress, message) => publishProgress(task, progress, message),
    })
    try {
      worker.postMessage({
        type: 'start',
        id: jobId,
        file: task.file,
        targetSampleRate: 44100,
        peakBuckets: AUDIO_PREP_PEAK_BUCKETS,
      })
    } catch (error) {
      audioPrepWorkerJobs.delete(jobId)
      task.workerJobId = null
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function extractTaskAudio(task: AudioPrepTask): Promise<WorkerAudioPrepResult> {
  if (typeof Worker === 'undefined') return runAudioPrepOnMainThread(task)
  return runAudioPrepInWorker(task)
}

function pruneAudioPrepCache(protectedKey: string): void {
  if (tasks.size <= MAX_CACHED_TASKS) return
  for (const [key, task] of [...tasks]) {
    if (tasks.size <= MAX_CACHED_TASKS) break
    if (key === protectedKey) continue
    if (task.snapshot.status === 'running' || task.listeners.size > 0) continue
    tasks.delete(key)
  }
}

async function waitForDevPrepGate(signal: AbortSignal): Promise<void> {
  if (!import.meta.env.DEV) return
  const holdMs = Number((globalThis as any).__pianoBellAudioPrepHoldMs)
  if (!Number.isFinite(holdMs) || holdMs <= 0) return
  if (signal.aborted) throw abortError(signal)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, holdMs)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function runAudioPrepTask(task: AudioPrepTask): Promise<MonoAudio> {
  const promise = extractTaskAudio(task).then(async (result) => {
    // Test-only gate used by e2e-audio to deterministically exercise submit-while-processing and cancel cleanup.
    await waitForDevPrepGate(task.controller.signal)
    if (tasks.get(task.key) !== task || task.controller.signal.aborted) throw abortError(task.controller.signal)
    const { peaks, ...mono } = result
    debugStats.completed += 1
    publishTask(task, {
      status: 'ready',
      rawProgress: AUDIO_PREP_DONE_RAW_PROGRESS,
      progress: 1,
      step: 'resample',
      error: null,
      duration: mono.duration,
      peaks,
      mono,
    })
    return mono
  }).catch((error) => {
    if (tasks.get(task.key) === task) {
      if (task.controller.signal.aborted) {
        tasks.delete(task.key)
        notifyStore()
      } else {
        publishTask(task, {
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        })
      }
      publishDebugState()
    }
    throw error
  })
  // Keep an unobserved task from producing an unhandled rejection if its modal is dismissed.
  void promise.catch(() => undefined)
  return promise
}

function createAudioPrepTask(file: File): AudioPrepTask {
  const key = audioPrepKeyForFile(file)
  const controller = new AbortController()
  const listeners = new Set<() => void>()
  let task: AudioPrepTask
  task = {
    key,
    file,
    controller,
    listeners,
    workerJobId: null,
    snapshot: {
      key,
      status: 'running',
      progress: 0,
      rawProgress: 0,
      step: 'container',
      error: null,
      duration: 0,
      peaks: [],
      mono: null,
      submitted: false,
    },
    getSnapshot: () => task.snapshot,
    promise: Promise.resolve(null as unknown as MonoAudio),
    subscribe: (listener) => {
      task.listeners.add(listener)
      return () => { task.listeners.delete(listener) }
    },
  }
  return task
}

/** Return the existing in-memory task for this file, or start the single extraction for it. */
export function ensureAudioPrepTask(file: File): AudioPrepHandle {
  const key = audioPrepKeyForFile(file)
  const existing = tasks.get(key)
  if (existing && existing.snapshot.status !== 'error') {
    // Refresh LRU order so recently re-opened files stay cached.
    tasks.delete(key)
    tasks.set(key, existing)
    return existing
  }
  if (existing) tasks.delete(key)
  const task = createAudioPrepTask(file)
  tasks.set(key, task)
  debugStats.created += 1
  pruneAudioPrepCache(key)
  task.promise = runAudioPrepTask(task)
  notifyStore()
  publishDebugState()
  return task
}

export function peekAudioPrepSnapshot(fileOrKey: File | string): AudioPrepSnapshot | null {
  const key = typeof fileOrKey === 'string' ? fileOrKey : audioPrepKeyForFile(fileOrKey)
  return tasks.get(key)?.snapshot ?? null
}

/** Once submitted, modal unmount/cancel must not abort the task. */
export function markAudioPrepSubmitted(fileOrKey: File | string): void {
  const key = typeof fileOrKey === 'string' ? fileOrKey : audioPrepKeyForFile(fileOrKey)
  const task = tasks.get(key)
  if (!task || task.snapshot.submitted) return
  task.snapshot = { ...task.snapshot, submitted: true }
  for (const listener of [...task.listeners]) listener()
  notifyStore()
  publishDebugState()
}

/** Explicit pre-submit cancel: abort the extraction and release cached PCM for this file. */
export function cancelAudioPrepTask(fileOrKey: File | string): void {
  const key = typeof fileOrKey === 'string' ? fileOrKey : audioPrepKeyForFile(fileOrKey)
  const task = tasks.get(key)
  if (!task || task.snapshot.submitted) return
  tasks.delete(key)
  const workerJobId = task.workerJobId
  task.workerJobId = null
  task.controller.abort()
  if (workerJobId) {
    audioPrepWorker?.postMessage({ type: 'cancel', id: workerJobId })
    const job = audioPrepWorkerJobs.get(workerJobId)
    if (job) {
      audioPrepWorkerJobs.delete(workerJobId)
      job.reject(abortError(task.controller.signal))
    }
  }
  debugStats.aborted += 1
  for (const listener of [...task.listeners]) listener()
  notifyStore()
  publishDebugState()
}

export function subscribeAudioPrepStore(listener: () => void): () => void {
  TASK_STORE_LISTENERS.add(listener)
  return () => { TASK_STORE_LISTENERS.delete(listener) }
}

export function useAudioPrepSnapshot(file: File | null): AudioPrepSnapshot | null {
  const key = file ? audioPrepKeyForFile(file) : null
  return useSyncExternalStore(
    subscribeAudioPrepStore,
    () => (key ? tasks.get(key)?.snapshot ?? null : null),
    () => null,
  )
}