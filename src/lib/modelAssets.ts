import { DEFAULT_MODEL_SOURCES, FALLBACK_MODEL_SOURCES, withTrailingSlash, type ModelSources } from './modelSource'
import type { PianoSampleManifest } from './visualizer/pianoSamples'

export type Pack = keyof ModelSources
export const packs: Pack[] = ['transkunBase', 'duetBase', 'pianoBase']
export interface Asset { file: string; bytes: number; sha256?: string; chunks?: Asset[] }
export interface Part { key: string; file: string; bytes: number; start: number; total: number }
export const chunkSize = 16 * 1024 * 1024
// The published weights may be imported before their manifest. Use the same
// versioned cache keys as the downloader, but require the manifest for use.
export const publishedDuet: Asset[] = [
  { file: 'duet-encoder.onnx', bytes: 314353564, sha256: 'aeb56d0e2a37e4e42d27651d819e7d8b3b9257aaa833d3609651375684ed9c3d' },
  { file: 'duet-step.onnx', bytes: 143372169, sha256: 'e317adf117ddaef5afd7b88ebe5f16b0eb8163ee9f96d61f72dd4bebe5c9fb92' },
]
const transkun: Asset[] = [
  { file: 'transkun.onnx', bytes: 53391226 },
  { file: 'transkun-heads.onnx', bytes: 3422740 },
  { file: 'freq2mels.f32', bytes: 1876884 },
  { file: 'windows.f32', bytes: 98304 },
  { file: 'symbols.i32', bytes: 360 },
  { file: 'params.json', bytes: 0 },
]

export function sourceRoot(base: string) {
  const url = new URL(withTrailingSlash(base), location.origin)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('请填写 HTTPS 模型目录或本站目录路径')
  }
  if (location.protocol === 'https:' && url.protocol !== 'https:') throw new Error('请使用 HTTPS 模型源')
  return url.href
}

export function roots(pack: Pack, base: string) {
  const primary = sourceRoot(base)
  const mirror = DEFAULT_MODEL_SOURCES[pack]
  const origin = FALLBACK_MODEL_SOURCES[pack]
  return primary === mirror ? [primary, origin] : primary === origin ? [primary, mirror] : [primary]
}

export function cacheName(pack: Pack) {
  return pack === 'pianoBase' ? 'piano-bell-piano-samples-v3' : 'piano-bell-models-v2'
}

// Mirror and upstream carry the same pack. Keep custom directories isolated.
export function prefix(pack: Pack, base: string) {
  const urls = roots(pack, base)
  const root = urls.length > 1 ? DEFAULT_MODEL_SOURCES[pack] : urls[0]
  if (pack === 'pianoBase') return root
  const id = pack === 'transkunBase' ? 'transkun-onnx/' : 'duet/'
  const scope = urls.length > 1 ? '' : 'sources/' + encodeURIComponent(root) + '/'
  return 'https://piano-bell.local/models/' + scope + id
}

export function parseManifest(pack: Pack, data?: unknown): Asset[] {
  if (pack === 'transkunBase') return transkun
  let files: Asset[]
  if (pack === 'duetBase') {
    const manifest = data as { files: Asset[] }
    files = manifest.files
    if (files?.length !== 2 || files[0].file !== 'duet-encoder.onnx' || files[1].file !== 'duet-step.onnx') throw new Error('DuET 清单不完整')
  } else {
    const m = data as PianoSampleManifest
    if (m.format !== 'piano-bell-salamander-v3' || Object.keys(m.velocity).length < 16 || !Object.keys(m.release).length) throw new Error('钢琴采样清单不完整')
    files = [...Object.values(m.velocity).flatMap(layer => Object.values(layer)),
      ...Object.values(m.release), ...Object.values(m.pedals), ...Object.values(m.harmonics)]
      .map(f => ({ file: f.file, bytes: Number(f.bytes) }))
  }
  for (const f of files) {
    for (const entry of [f, ...(f.chunks ?? [])]) {
      if (!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(entry.file) || entry.file.split('/').some(s => s === '..' || s === '.')
        || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1) throw new Error('模型清单中的文件名或大小无效')
    }
    if (f.chunks?.length && f.chunks.reduce((n, c) => n + c.bytes, 0) !== f.bytes) throw new Error('模型分片大小不匹配')
  }
  return files
}

export function parts(pack: Pack, base: string, asset: Asset): Part[] {
  const version = pack === 'duetBase' ? (asset.sha256?.slice(0, 16) || 'duet-epoch83-v1') + '/' : ''
  const key = prefix(pack, base) + version + asset.file
  if (asset.chunks?.length) return asset.chunks.map(c => ({
    file: c.file, bytes: c.bytes, total: c.bytes, start: 0, key: key + '/' + c.file,
  }))
  const result: Part[] = []
  for (let start = 0; start < Math.max(1, asset.bytes); start += chunkSize) {
    const bytes = Math.min(chunkSize, asset.bytes - start)
    const suffix = asset.bytes > chunkSize ? '?range=' + start + '-' + (start + bytes - 1) : ''
    result.push({ file: asset.file, key: key + suffix, start, bytes, total: asset.bytes })
  }
  return result
}

export async function cachedAssets(cache: Cache, pack: Pack, base: string) {
  if (pack === 'transkunBase') return transkun
  const manifest = await cache.match(prefix(pack, base) + 'manifest.json')
  if (!manifest) throw new Error('请在模型源设置里下载模型')
  return parseManifest(pack, await manifest.json())
}

export async function readAsset(pack: Pack, base: string, file: Asset) {
  const cache = await caches.open(cacheName(pack))
  const buffer = new Uint8Array(file.bytes)
  let offset = 0
  for (const part of parts(pack, base, file)) {
    const hit = await cache.match(part.key)
    const bytes = hit && await hit.arrayBuffer()
    if (!bytes || !bytes.byteLength || (part.bytes && bytes.byteLength !== part.bytes)) {
      if (hit) await cache.delete(part.key)
      throw new Error(file.file + ' 缓存缺失，请在模型源设置里继续下载')
    }
    if (!file.bytes) return new Uint8Array(bytes)
    buffer.set(new Uint8Array(bytes), offset)
    offset += bytes.byteLength
  }
  return buffer
}

export function readTranskun(base: string, name: string) {
  return readAsset('transkunBase', base, transkun.find(x => x.file === name)!)
}

export async function inspectPack(pack: Pack, base: string) {
  const cache = await caches.open(cacheName(pack))
  const root = prefix(pack, base)
  const keys = new Set((await cache.keys()).map(k => k.url).filter(url => url.startsWith(root)))
  const partial = keys.size > 0
  const complete: string[] = []
  if (!partial) return { ready: false, partial, loaded: 0, total: 0, complete }
  const cached = await cachedAssets(cache, pack, base).catch(() => undefined)
  const files = cached ?? (pack === 'duetBase' ? publishedDuet : [])
  if (cached && pack === 'duetBase') complete.push('manifest.json')
  let loaded = 0, total = 0, ready = !!cached && files.length > 0
  for (const file of files) {
    let saved = true
    for (const part of parts(pack, base, file)) {
      total += part.bytes
      if (keys.has(part.key)) loaded += part.bytes
      else saved = false
    }
    if (!saved) ready = false
    else if (pack !== 'pianoBase') complete.push(file.file)
  }
  return { ready, partial, loaded, total, complete }
}

export async function removePack(pack: Pack, base: string) {
  const cache = await caches.open(cacheName(pack))
  const root = prefix(pack, base)
  const keys = (await cache.keys()).filter(k => k.url.startsWith(root))
  for (let i = 0; i < keys.length; i += 16) await Promise.all(keys.slice(i, i + 16).map(k => cache.delete(k)))
}
