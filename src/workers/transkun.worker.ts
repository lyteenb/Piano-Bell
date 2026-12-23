/// <reference lib="webworker" />
import { loadTranskunBuffers, type TranskunBuffers } from '../lib/transkun/buffers'
import { TranskunHeadsModel, TranskunModel } from '../lib/transkun/onnxModel'
import { TranskunTranscriber } from '../lib/transkun/transcriber'
import { fetchRangeFile, fetchWithProgress, RangeNotSupportedError, withTrailingSlash } from '../lib/modelSource'
import type { TranskunProgress, TranskunResult } from '../lib/types'

declare const self: DedicatedWorkerGlobalScope

interface Engine {
  buffers: TranskunBuffers
  model: TranskunModel
  heads: TranskunHeadsModel
  base: string
  provider: 'webgpu' | 'wasm'
}

let cachedEngine: Engine | null = null

async function loadEngine(
  base: string,
  source: 'webgpu' | 'wasm',
  emit: (progress: TranskunProgress) => void,
): Promise<Engine> {
  const root = withTrailingSlash(base)
  if (cachedEngine && cachedEngine.base === root && cachedEngine.provider === source) return cachedEngine
  emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.02, message: '下载 Transkun 前端参数' })
  const buffers = await loadTranskunBuffers(root)
  emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.1, message: '下载 Transkun 主模型（约 57 MB）' })
  const warn = (message: string) => emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.1, message })
  let modelBytes: Uint8Array
  try {
    const ranged = await fetchRangeFile(root + 'transkun.onnx', 53_391_226, {
      cacheKeyBase: 'transkun-onnx/transkun.onnx',
      onCacheWarning: warn,
      onProgress: (loaded, total) => {
        const p = total ? loaded / total : 0.5
        emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.1 + p * 0.55, message: `下载 Transkun 主模型 ${(p * 100).toFixed(0)}%` })
      },
    })
    modelBytes = ranged.buffer
  } catch (error) {
    if (!(error instanceof RangeNotSupportedError)) throw error
    const full = await fetchWithProgress(root + 'transkun.onnx', (loaded, total) => {
      const p = total ? loaded / total : 0.5
      emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.1 + p * 0.55, message: `下载 Transkun 主模型 ${(p * 100).toFixed(0)}%` })
    }, undefined, true, 'transkun-onnx/transkun.onnx', warn)
    modelBytes = new Uint8Array(full)
  }
  emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.66, message: '下载 Transkun 属性头' })
  const headsBuffer = await fetchWithProgress(root + 'transkun-heads.onnx', undefined, undefined, true, 'transkun-onnx/transkun-heads.onnx', warn)
  const model = new TranskunModel(modelBytes)
  const heads = new TranskunHeadsModel(new Uint8Array(headsBuffer))
  const eps = source === 'wasm' ? ['wasm'] : ['webgpu', 'wasm']
  await model.load(eps)
  await heads.load(eps)
  cachedEngine = { buffers, model, heads, base: root, provider: source }
  return cachedEngine
}

self.onmessage = async (event: MessageEvent) => {
  const data = event.data as {
    type: string
    id: string
    pcm?: Float32Array
    channels?: Float32Array[]
    sourceBase?: string
    fallbackBase?: string
    executionProvider?: 'webgpu' | 'wasm'
  }
  if (data.type === 'clear-cache') {
    cachedEngine = null
    self.postMessage({ type: 'cleared', id: data.id })
    return
  }
  if (data.type !== 'transcribe' || !data.pcm || !data.sourceBase) return
  const emit = (progress: TranskunProgress) => self.postMessage({ type: 'progress', id: data.id, progress })
  try {
    let engine: Engine
    try {
      engine = await loadEngine(data.sourceBase, data.executionProvider ?? 'wasm', emit)
    } catch (primaryError) {
      if (!data.fallbackBase || data.fallbackBase === data.sourceBase) throw primaryError
      emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.02, message: `主模型源不可用，切换备用源：${primaryError instanceof Error ? primaryError.message : String(primaryError)}` })
      cachedEngine = null
      engine = await loadEngine(data.fallbackBase, data.executionProvider ?? 'wasm', emit)
    }
    const transcriber = new TranskunTranscriber(engine.buffers, engine.model, engine.heads)
    const audioInput: Float32Array | Float32Array[] =
      Array.isArray(data.channels) && data.channels.length > 1 ? data.channels : data.pcm
    const result = await transcriber.transcribe(audioInput, (p) => {
      const ratio = p.segmentsTotal > 0 ? p.segmentsDone / p.segmentsTotal : 0
      emit({
        stage: p.stage,
        segmentsDone: p.segmentsDone,
        segmentsTotal: p.segmentsTotal,
        progress: 0.74 + ratio * 0.24,
        message: `${p.stage} · ${p.segmentsDone}/${p.segmentsTotal}`,
      })
    })
    const output: TranskunResult = {
      notes: result.notes,
      pedal: result.pedal,
      sampleRate: engine.buffers.params.fs,
      noteCount: result.noteCount,
    }
    emit({ stage: 'done', segmentsDone: 1, segmentsTotal: 1, progress: 1, message: 'Transkun 转写完成' })
    self.postMessage({ type: 'result', id: data.id, result: output })
  } catch (error) {
    self.postMessage({ type: 'error', id: data.id, error: error instanceof Error ? error.message : String(error) })
  }
}

export {}
