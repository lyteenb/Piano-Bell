export interface ModelSources {
  transkunBase: string
  duetBase: string
  pianoBase: string
}

const STORAGE_KEY = 'piano-bell.model-sources.v1'

export const DEFAULT_MODEL_SOURCES: ModelSources = {
  transkunBase: 'https://hf-mirror.com/TuesdayCrowd/transkun-onnx/resolve/main/',
  // DuET has no official ONNX release. This pack is exported verbatim at FP32 by our build script.
  duetBase: 'https://hf-mirror.com/ioprlef/Piano-Bell-DuET-ONNX/resolve/main/',
  // Salamander Grand Piano V3 OGG pack prepared by scripts/models/prepare_salamander_piano.mjs.
  pianoBase: 'https://hf-mirror.com/ioprlef/Piano-Bell-Salamander-Piano/resolve/main/',
}

export const FALLBACK_MODEL_SOURCES: ModelSources = {
  transkunBase: 'https://huggingface.co/TuesdayCrowd/transkun-onnx/resolve/main/',
  duetBase: 'https://huggingface.co/ioprlef/Piano-Bell-DuET-ONNX/resolve/main/',
  pianoBase: 'https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano/resolve/main/',
}

export const LOCAL_MODEL_SOURCES: ModelSources = {
  transkunBase: '/local-models/transkun/',
  duetBase: '/local-models/duet-onnx-v1/',
  pianoBase: '/local-models/piano/',
}

export function isLocalModelSource(sources: ModelSources): boolean {
  return sources.transkunBase.startsWith('/') || sources.duetBase.startsWith('/') || sources.pianoBase.startsWith('/')
}

export function getDefaultModelSources(): ModelSources {
  return import.meta.env.DEV || import.meta.env.VITE_LOCAL_MODELS === '1' ? LOCAL_MODEL_SOURCES : DEFAULT_MODEL_SOURCES
}

export function getModelSources(): ModelSources {
  const fallback = getDefaultModelSources()
  if (typeof localStorage === 'undefined') return fallback
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<ModelSources>
    return {
      transkunBase: parsed.transkunBase?.trim() || fallback.transkunBase,
      duetBase: parsed.duetBase?.trim() || fallback.duetBase,
      pianoBase: parsed.pianoBase?.trim() || fallback.pianoBase,
    }
  } catch {
    return fallback
  }
}

export function setModelSources(sources: ModelSources): void {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(STORAGE_KEY, JSON.stringify(sources))
}

export function withTrailingSlash(base: string): string {
  return base.endsWith('/') ? base : `${base}/`
}

export function getPianoSampleSources(): { primary: string; fallback: string } {
  const sources = getModelSources()
  const primaryIsLocal = sources.pianoBase.startsWith('/')
  const localMode = Boolean(import.meta.env.DEV || import.meta.env.VITE_LOCAL_MODELS === '1')
  // In local dev, a stale saved remote URL should still be able to fall back to local-models/piano/.
  const fallback = primaryIsLocal
    ? DEFAULT_MODEL_SOURCES.pianoBase
    : localMode ? LOCAL_MODEL_SOURCES.pianoBase : FALLBACK_MODEL_SOURCES.pianoBase
  return {
    primary: withTrailingSlash(sources.pianoBase),
    fallback: withTrailingSlash(fallback),
  }
}

const MODEL_CACHE = 'piano-bell-models-v2'
const SYNTHETIC_CACHE_ORIGIN = 'https://piano-bell.local/models/'

function canonicalCacheKey(cacheKeyBase: string): string {
  return SYNTHETIC_CACHE_ORIGIN + cacheKeyBase.replace(/^\/+/, '')
}

async function openModelCache(): Promise<Cache | null> {
  if (typeof caches === 'undefined') return null
  try { return await caches.open(MODEL_CACHE) } catch { return null }
}

export async function fetchWithProgress(
  url: string,
  onProgress?: (loaded: number, total: number | null) => void,
  signal?: AbortSignal,
  useCache = false,
  cacheKeyBase?: string,
  onCacheWarning?: (message: string) => void,
): Promise<ArrayBuffer> {
  const cacheStore = useCache ? await openModelCache() : null
  const cacheKey = cacheKeyBase ? canonicalCacheKey(cacheKeyBase) : url
  if (cacheStore) {
    const cached = await cacheStore.match(cacheKey).catch(() => null)
    if (cached) {
      const buffer = await cached.arrayBuffer()
      onProgress?.(buffer.byteLength, buffer.byteLength)
      return buffer
    }
  }
  const response = await fetch(url, { signal, mode: 'cors' })
  if (!response.ok) throw new Error(`模型文件下载失败：${url}（HTTP ${response.status}）`)
  const totalHeader = response.headers.get('content-length')
  const total = totalHeader ? Number(totalHeader) : null
  let buffer: ArrayBuffer
  if (!response.body || !onProgress || !total) {
    onProgress?.(0, total)
    buffer = await response.arrayBuffer()
    onProgress?.(buffer.byteLength, total ?? buffer.byteLength)
  } else {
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
    buffer = out.buffer
  }
  if (cacheStore) {
    try {
      await cacheStore.put(cacheKey, new Response(buffer.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } }))
    } catch (error) {
      onCacheWarning?.(`模型缓存写入失败（可能浏览器存储空间不足）：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return buffer
}

export class RangeNotSupportedError extends Error {}

/**
 * Download a large model as 16 MiB HTTP Range pieces. Every completed piece is cached independently, so an
 * interrupted transfer resumes from the next missing piece instead of redownloading the whole file.
 */
export async function fetchRangeFile(
  url: string,
  totalBytes: number,
  options: {
    cacheKeyBase: string
    chunkBytes?: number
    concurrency?: number
    retries?: number
    requestTimeoutMs?: number
    signal?: AbortSignal
    onProgress?: (loaded: number, total: number) => void
    onCacheWarning?: (message: string) => void
  },
): Promise<{ buffer: Uint8Array; cachedChunks: number; downloadedChunks: number }> {
  const chunkBytes = options.chunkBytes ?? 16 * 1024 * 1024
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 6))
  const retries = Math.max(0, options.retries ?? 3)
  const timeoutMs = options.requestTimeoutMs ?? 90_000
  const output = new Uint8Array(totalBytes)
  const cacheStore = await openModelCache()
  const chunks: Array<{ index: number; start: number; end: number; expected: number; key: string }> = []
  for (let start = 0, index = 0; start < totalBytes; start += chunkBytes, index++) {
    const end = Math.min(totalBytes - 1, start + chunkBytes - 1)
    chunks.push({ index, start, end, expected: end - start + 1, key: canonicalCacheKey(`${options.cacheKeyBase}?range=${start}-${end}`) })
  }
  let loaded = 0
  let cachedChunks = 0
  let downloadedChunks = 0
  let cacheWarningSent = false
  const pending: typeof chunks = []
  for (const chunk of chunks) {
    let hit: ArrayBuffer | null = null
    if (cacheStore) {
      const cached = await cacheStore.match(chunk.key).catch(() => null)
      if (cached) {
        const candidate = await cached.arrayBuffer()
        if (candidate.byteLength === chunk.expected) hit = candidate
        else await cacheStore.delete(chunk.key).catch(() => false)
      }
    }
    if (hit) {
      output.set(new Uint8Array(hit), chunk.start)
      loaded += chunk.expected
      cachedChunks++
      options.onProgress?.(loaded, totalBytes)
    } else {
      pending.push(chunk)
    }
  }
  let cursor = 0
  let rangeUnsupported: RangeNotSupportedError | null = null
  const downloadChunk = async (chunk: (typeof chunks)[number]): Promise<ArrayBuffer> => {
    let lastError: unknown
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (options.signal?.aborted) throw new DOMException('模型下载已取消', 'AbortError')
      if (rangeUnsupported) throw rangeUnsupported
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const onAbort = () => controller.abort()
      options.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const response = await fetch(url, {
          headers: { Range: `bytes=${chunk.start}-${chunk.end}` },
          signal: controller.signal,
          mode: 'cors',
        })
        if (response.status === 200) {
          try { await response.body?.cancel() } catch { /* noop */ }
          rangeUnsupported = new RangeNotSupportedError('模型源不支持 HTTP Range，无法分片缓存。')
          throw rangeUnsupported
        }
        if (response.status !== 206) throw new Error(`HTTP ${response.status}`)
        const data = await response.arrayBuffer()
        if (data.byteLength !== chunk.expected) throw new Error(`分片大小不匹配：期望 ${chunk.expected}，收到 ${data.byteLength}`)
        return data
      } catch (error) {
        lastError = error
        if (error instanceof RangeNotSupportedError) throw error
        if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)))
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
    }
    throw new Error(`模型分片下载失败 ${url}（${chunk.start}-${chunk.end}）：${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }
  const worker = async () => {
    for (;;) {
      const next = cursor++
      if (next >= pending.length || rangeUnsupported) return
      const chunk = pending[next]
      const data = await downloadChunk(chunk)
      output.set(new Uint8Array(data), chunk.start)
      downloadedChunks++
      loaded += chunk.expected
      options.onProgress?.(Math.min(loaded, totalBytes), totalBytes)
      if (cacheStore) {
        try {
          await cacheStore.put(chunk.key, new Response(data.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } }))
        } catch (error) {
          if (!cacheWarningSent) {
            cacheWarningSent = true
            options.onCacheWarning?.(`模型分片缓存写入失败（可能浏览器存储空间不足）：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, pending.length)) }, () => worker()))
  if (rangeUnsupported) throw rangeUnsupported
  return { buffer: output, cachedChunks, downloadedChunks }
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
