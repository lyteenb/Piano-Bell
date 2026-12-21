export interface ModelSources {
  transkunBase: string
  duetBase: string
}

const STORAGE_KEY = 'piano-bell.model-sources.v1'

export const DEFAULT_MODEL_SOURCES: ModelSources = {
  transkunBase: 'https://hf-mirror.com/TuesdayCrowd/transkun-onnx/resolve/main/',
  // DuET has no official ONNX release. This pack is exported verbatim at FP32 by our build script.
  duetBase: 'https://cdn.jsdelivr.net/gh/lyteenb/Piano-Bell@model-pack-v1/model-packs/duet-onnx-v1/',
}

export const FALLBACK_MODEL_SOURCES: ModelSources = {
  transkunBase: 'https://huggingface.co/TuesdayCrowd/transkun-onnx/resolve/main/',
  duetBase: 'https://github.com/lyteenb/Piano-Bell/releases/download/duet-onnx-v1/',
}

export function getModelSources(): ModelSources {
  if (typeof localStorage === 'undefined') return DEFAULT_MODEL_SOURCES
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_MODEL_SOURCES
    const parsed = JSON.parse(raw) as Partial<ModelSources>
    return {
      transkunBase: parsed.transkunBase?.trim() || DEFAULT_MODEL_SOURCES.transkunBase,
      duetBase: parsed.duetBase?.trim() || DEFAULT_MODEL_SOURCES.duetBase,
    }
  } catch {
    return DEFAULT_MODEL_SOURCES
  }
}

export function setModelSources(sources: ModelSources): void {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(STORAGE_KEY, JSON.stringify(sources))
}

export function withTrailingSlash(base: string): string {
  return base.endsWith('/') ? base : `${base}/`
}

export async function fetchWithProgress(
  url: string,
  onProgress?: (loaded: number, total: number | null) => void,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal, mode: 'cors' })
  if (!response.ok) throw new Error(`模型文件下载失败：${url}（HTTP ${response.status}）`)
  const totalHeader = response.headers.get('content-length')
  const total = totalHeader ? Number(totalHeader) : null
  if (!response.body || !onProgress || !total) {
    onProgress?.(0, total)
    const buffer = await response.arrayBuffer()
    onProgress?.(buffer.byteLength, total ?? buffer.byteLength)
    return buffer
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      loaded += value.byteLength
      onProgress(loaded, total)
    }
  }
  const out = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out.buffer
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}
