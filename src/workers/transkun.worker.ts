/// <reference lib="webworker" />
import { loadTranskunBuffers, type TranskunBuffers } from '../lib/transkun/buffers'
import { TranskunHeadsModel, TranskunModel } from '../lib/transkun/onnxModel'
import { TranskunTranscriber } from '../lib/transkun/transcriber'
import { withTrailingSlash } from '../lib/modelSource'
import { readTranskun } from '../lib/modelAssets'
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
  emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.02, message: '读取 Transkun 前端参数' })
  const buffers = await loadTranskunBuffers(root)
  emit({ stage: 'models', segmentsDone: 0, segmentsTotal: 0, progress: 0.1, message: '读取 Transkun 主模型（约 57 MB）' })
  const modelBytes = await readTranskun(root, 'transkun.onnx')
  const headsBuffer = await readTranskun(root, 'transkun-heads.onnx')
  const model = new TranskunModel(modelBytes)
  const heads = new TranskunHeadsModel(headsBuffer)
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
    const engine = await loadEngine(data.sourceBase, data.executionProvider ?? 'wasm', emit)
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
