/// <reference lib="webworker" />
import { computePcmPeaks, extractMonoAudio, type MonoAudio } from '../lib/media'

declare const self: DedicatedWorkerGlobalScope

interface StartRequest {
  type: 'start'
  id: string
  file: File
  targetSampleRate: number
  peakBuckets: number
}

interface CancelRequest {
  type: 'cancel'
  id: string
}

type AudioPrepWorkerRequest = StartRequest | CancelRequest

const controllers = new Map<string, AbortController>()

self.onmessage = (event: MessageEvent<AudioPrepWorkerRequest>) => {
  const data = event.data
  if (data.type === 'cancel') {
    controllers.get(data.id)?.abort()
    return
  }
  if (data.type !== 'start') return

  const controller = new AbortController()
  controllers.set(data.id, controller)
  let lastProgressAt = 0
  let lastProgressValue = -1
  const emitProgress = (progress: number, message: string) => {
    if (controller.signal.aborted) return
    const now = performance.now()
    const advanced = progress - lastProgressValue >= 0.01
    if (lastProgressValue >= 0 && now - lastProgressAt < 50 && !advanced) return
    lastProgressAt = now
    lastProgressValue = progress
    self.postMessage({ type: 'progress', id: data.id, progress, message })
  }
  void (async () => {
    try {
      const mono = await extractMonoAudio(
        data.file,
        data.targetSampleRate,
        emitProgress,
        controller.signal,
      )
      if (controller.signal.aborted) return
      const peaks = computePcmPeaks(mono.pcm, data.peakBuckets)
      const result: MonoAudio & { peaks: number[] } = { ...mono, peaks }
      const seen = new Set<ArrayBuffer>()
      const transfer: Transferable[] = []
      const pushBuf = (arr: Float32Array) => {
        if (arr.buffer instanceof ArrayBuffer && !seen.has(arr.buffer)) {
          seen.add(arr.buffer)
          transfer.push(arr.buffer)
        }
      }
      pushBuf(mono.pcm)
      if (mono.channelPcm) for (const ch of mono.channelPcm) pushBuf(ch)
      self.postMessage({ type: 'done', id: data.id, result }, transfer)
    } catch (error) {
      if (!controller.signal.aborted) {
        self.postMessage({ type: 'error', id: data.id, error: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (controllers.get(data.id) === controller) controllers.delete(data.id)
    }
  })()
}

export {}