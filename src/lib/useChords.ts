import { useEffect, useState } from 'react'
import type { ParsedMidi } from './types'
import type { ChordSegment } from './pmc/chordAnalysis'

type Result = { segments: ChordSegment[]; pending: boolean; failed: boolean }
const empty: Result = { segments: [], pending: false, failed: false }
const loading = { ...empty, pending: true }
const cache = new WeakMap<ParsedMidi, Result>()
type Job = { worker: Worker; listeners: Set<() => void> }
const jobs = new WeakMap<ParsedMidi, Job>()

export function useChords(midi?: ParsedMidi | null): Result {
  const [, refresh] = useState(0)
  useEffect(() => {
    if (!midi?.notes.length || cache.has(midi)) return
    const update = () => refresh(n => n + 1)
    let job = jobs.get(midi)
    if (!job) {
      const listeners = new Set<() => void>()
      const finish = (result: Result) => {
        cache.set(midi, result)
        jobs.get(midi)?.worker.terminate()
        jobs.delete(midi)
        listeners.forEach(fn => fn())
      }
      try {
        const worker = new Worker(new URL('./chords.worker.ts', import.meta.url), { type: 'module' })
        job = { worker, listeners }
        jobs.set(midi, job)
        worker.onmessage = e => finish({ ...empty, segments: e.data })
        worker.onerror = worker.onmessageerror = () => finish({ ...empty, failed: true })
        worker.postMessage(midi)
      } catch {
        finish({ ...empty, failed: true })
        update()
        return
      }
    }
    job.listeners.add(update)
    return () => {
      job.listeners.delete(update)
      queueMicrotask(() => {
        if (!job.listeners.size && jobs.get(midi) === job) {
          job.worker.terminate()
          jobs.delete(midi)
        }
      })
    }
  }, [midi])
  return midi?.notes.length ? cache.get(midi) ?? loading : empty
}
