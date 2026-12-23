import type { BeatMappedMidiData } from './midi'
import type { DuetFrame, DuetRecord, EngravingConfig, MidiNoteEvent, ParsedMidi, TranskunProgress, TranskunResult } from './types'
import { DEFAULT_MODEL_SOURCES, FALLBACK_MODEL_SOURCES, getModelSources, isLocalModelSource } from './modelSource'

type ProgressHandler = (progress: Record<string, unknown>) => void

interface Pending {
  resolve: (value: any) => void
  reject: (error: Error) => void
  onProgress?: ProgressHandler
}

class WorkerRpc {
  private worker: Worker | null = null
  private pending = new Map<string, Pending>()
  private counter = 0
  constructor(private readonly factory: () => Worker) {}

  private ensure(): Worker {
    if (this.worker) return this.worker
    const worker = this.factory()
    worker.onmessage = (event: MessageEvent) => {
      const data = event.data
      const item = this.pending.get(data.id)
      if (!item) return
      if (data.type === 'progress') item.onProgress?.(data.progress)
      else if (data.type === 'result') {
        this.pending.delete(data.id)
        item.resolve(data.result)
      } else if (data.type === 'error') {
        this.pending.delete(data.id)
        item.reject(new Error(data.error || 'Worker 执行失败'))
      }
    }
    worker.onerror = (event) => {
      for (const item of this.pending.values()) item.reject(new Error(event.message || 'Worker 崩溃'))
      this.pending.clear()
      worker.terminate()
      this.worker = null
    }
    this.worker = worker
    return worker
  }

  call<T>(type: string, payload: Record<string, unknown>, transfer: Transferable[] = [], onProgress?: ProgressHandler): Promise<T> {
    const worker = this.ensure()
    const id = `${Date.now()}-${++this.counter}`
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress })
      worker.postMessage({ ...payload, type, id }, transfer)
    })
  }

  clear(): void {
    if (!this.worker) return
    const id = `clear-${++this.counter}`
    this.worker.postMessage({ type: 'clear-cache', id })
  }

  terminate(): void {
    this.worker?.terminate()
    this.worker = null
    for (const item of this.pending.values()) item.reject(new Error('任务已取消'))
    this.pending.clear()
  }
}

const transkunRpc = new WorkerRpc(() => new Worker(new URL('../workers/transkun.worker.ts', import.meta.url), { type: 'module' }))
const duetRpc = new WorkerRpc(() => new Worker(new URL('../workers/duet.worker.ts', import.meta.url), { type: 'module' }))
const engravingRpc = new WorkerRpc(() => new Worker(new URL('../workers/engraving.worker.ts', import.meta.url), { type: 'module' }))

export async function transcribePcm(
  pcm: Float32Array,
  onProgress: (p: TranskunProgress) => void,
  channelPcm?: Float32Array[],
): Promise<TranskunResult> {
  const sources = getModelSources()
  const channelsCopy = channelPcm && channelPcm.length > 1 ? channelPcm.map((ch) => ch.slice()) : undefined
  const copy = pcm.slice()
  const transfer: Transferable[] = [copy.buffer]
  if (channelsCopy) for (const ch of channelsCopy) transfer.push(ch.buffer)
  return transkunRpc.call<TranskunResult>('transcribe', {
    pcm: copy,
    ...(channelsCopy ? { channels: channelsCopy } : {}),
    sourceBase: sources.transkunBase,
    fallbackBase: isLocalModelSource(sources) ? DEFAULT_MODEL_SOURCES.transkunBase : FALLBACK_MODEL_SOURCES.transkunBase,
    executionProvider: 'webgpu',
  }, transfer, (p) => onProgress(p as unknown as TranskunProgress))
}

export interface DuetWorkerResult {
  records: DuetRecord[]
  frames: DuetFrame[]
  notesSorted: MidiNoteEvent[]
}

export async function runDuetInference(notes: MidiNoteEvent[], pedal: Array<{ time: number; value: number }>, duration: number, onProgress: ProgressHandler): Promise<DuetWorkerResult> {
  const sources = getModelSources()
  return duetRpc.call<DuetWorkerResult>('run', {
    modelBase: sources.duetBase,
    fallbackBase: isLocalModelSource(sources) ? DEFAULT_MODEL_SOURCES.duetBase : FALLBACK_MODEL_SOURCES.duetBase,
    notes: notes.map((n) => ({ ...n })),
    pedal,
    duration,
  }, [], onProgress)
}

export interface EngravingWorkerResult {
  musicxml: string
  review: unknown
  summary: Record<string, unknown>
  report: Record<string, unknown>
  score_notes: number[][]
  bar_starts: number[]
  bar_lengths: number[]
  meters: string[]
  keys: number[]
  is_grace: boolean[]
  engraved_bars?: Array<{
    index: number
    number: number
    start_beat: number
    length_beats: number
    numerator: number
    denominator: number
    pickup?: boolean
  }>
  engraved_sync?: Array<[number, number, number, number, number, number?]>
  beat_mapped_midi?: BeatMappedMidiData | null
}

export function preloadEngraving(): void {
  void engravingRpc.call<{ ready: boolean }>('preload', {}).catch(() => undefined)
}

export async function runEngraving(payload: Record<string, unknown>, onProgress: ProgressHandler): Promise<EngravingWorkerResult> {
  return engravingRpc.call<EngravingWorkerResult>('engrave', { payload }, [], onProgress)
}

export function clearWorkerCaches(): void {
  transkunRpc.clear()
  duetRpc.clear()
  engravingRpc.clear()
}

export function cancelAllWorkers(): void {
  transkunRpc.terminate()
  duetRpc.terminate()
  engravingRpc.terminate()
}

export type { EngravingConfig, ParsedMidi }
