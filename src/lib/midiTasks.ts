import type { ParsedMidi } from './types'
import type { PlaybackMidiResult } from './cleanup'
import { executeMidiTask, type MidiTask } from './midiOperations'

type Result<T extends MidiTask> = T extends { kind: 'parse' } ? ParsedMidi :
  T extends { kind: 'preview' } ? PlaybackMidiResult : Uint8Array

type PreviewTask = Extract<MidiTask, { kind: 'preview' }>
type Entry = { score?: Uint8Array; key: string; result: PlaybackMidiResult }
// Raw inputs are replaced on project edits. Keep only the most recent pair for A/B comparisons.
const recent = new WeakMap<ParsedMidi, Entry[]>()
function previewKey(task: PreviewTask) {
  return JSON.stringify([task.source.skipDuet, task.options])
}
export function cachedPreview(task: PreviewTask) {
  const { performance, duet } = task.source
  if (!performance) return
  const key = previewKey(task)
  return recent.get(performance)?.find(e => e.score === duet?.scoreMidi && e.key === key)?.result
}
export function rememberPreview(task: PreviewTask, result: PlaybackMidiResult) {
  const { performance, duet } = task.source
  if (!performance) return
  const key = previewKey(task)
  const score = duet?.scoreMidi
  const previous = recent.get(performance)?.find(e => e.score === score && e.key !== key)
  const entry = { score, key, result }
  recent.set(performance, previous ? [entry, previous] : [entry])
}
export async function previewMidi(task: PreviewTask, signal: AbortSignal) {
  signal.throwIfAborted()
  const cached = cachedPreview(task)
  if (cached) return cached
  const result = await runMidiTask(task, signal)
  signal.throwIfAborted()
  rememberPreview(task, result)
  return result
}

export function runMidiTask<T extends MidiTask>(task: T, signal?: AbortSignal): Promise<Result<T>> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  const local = () => executeMidiTask(task) as Promise<Result<T>>
  const small = task.kind === 'parse' ? task.file.size < 8192 :
    task.kind === 'preview' ? (task.source.performance?.notes.length ?? 0) < 1000 && !task.source.duet :
    task.song.notes.length < 1000 && !task.score
  if (small || typeof Worker === 'undefined') return local()
  return new Promise((resolve, reject) => {
    let worker: Worker
    try { worker = new Worker(new URL('./cleanup.worker.ts', import.meta.url), { type: 'module' }) }
    catch { resolve(local()); return }
    const finish = () => {
      signal?.removeEventListener('abort', abort)
      worker.terminate()
    }
    const abort = () => { finish(); reject(signal?.reason) }
    signal?.addEventListener('abort', abort, { once: true })
    worker.onmessage = ({ data }) => {
      finish()
      if (data.error) reject(new Error(data.error))
      else resolve(data.result)
    }
    worker.onmessageerror = worker.onerror = () => { finish(); resolve(local()) }
    try { worker.postMessage(task) } catch { finish(); resolve(local()) }
  })
}
