import { cacheName, chunkSize, parseManifest, prefix, roots, type Pack, type Part } from './modelAssets'

export async function withLock<T>(key: string, action: () => Promise<T>) {
  return navigator.locks ? navigator.locks.request('piano-bell:' + key, action) : action()
}

// A CDN may serve manifests but reject Range redirects. Remember the working
// endpoint for the rest of this worker's queue without changing saved settings.
const preferred = new Map<string, string>()
export async function fromSource<T>(pack: Pack, base: string, file: string, consume: (response: Response) => Promise<T>, range?: string, signal?: AbortSignal): Promise<T> {
  const urls = roots(pack, base)
  // Only retry the built-in mirror pair via our same-origin public file endpoint.
  // Keep custom sources and local development files entirely client-side.
  const relay = '/model-files/' + pack + '/'
  if (urls.length === 2) urls.push(relay)
  const remembered = preferred.get(base)
  if (remembered && urls.includes(remembered)) {
    urls.splice(urls.indexOf(remembered), 1)
    urls.unshift(remembered)
  }
  let last: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const root of urls) {
      if (signal?.aborted) throw new DOMException('已取消', 'AbortError')
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal?.addEventListener('abort', abort, { once: true })
      let timer = setTimeout(() => controller.abort(), 15000)
      try {
        const response = await fetch(root + file, {
          mode: 'cors', headers: range ? { Range: range } : {}, signal: controller.signal,
        })
        clearTimeout(timer)
        if (!response.ok || response.headers.get('Content-Type')?.includes('text/html')) throw new Error('HTTP ' + response.status)
        // A slow connection can still be making progress long after a fixed
        // deadline. Only time out a relay stream when it actually stalls.
        let source = response
        if (root === relay && response.body) {
          const reader = response.body.getReader()
          const body = new ReadableStream<Uint8Array>({
            async pull(stream) {
              timer = setTimeout(abort, 90000)
              try {
                const next = await reader.read()
                if (next.done) stream.close()
                else stream.enqueue(next.value)
              } finally { clearTimeout(timer) }
            },
            cancel: reason => reader.cancel(reason),
          })
          source = new Response(body, { status: response.status, headers: response.headers })
        } else {
          timer = setTimeout(abort, range ? 600000 : 180000)
        }
        const result = await consume(source)
        preferred.set(base, root)
        return result
      } catch (error) {
        if (error instanceof DOMException && error.name === 'QuotaExceededError') throw error
        last = error
      } finally {
        signal?.removeEventListener('abort', abort)
        clearTimeout(timer)
      }
    }
  }
  throw new Error(file + ' 下载失败，检查网络和模型源。' + (last instanceof Error ? last.message : ''))
}

export function validate(pack: Pack, file: string, bytes: ArrayBuffer, expected: number) {
  if (!bytes.byteLength || (expected && bytes.byteLength !== expected)) throw new Error(file + ' 大小不匹配')
  if (file === 'manifest.json') parseManifest(pack, JSON.parse(new TextDecoder().decode(bytes)))
  if (file === 'params.json' && !JSON.parse(new TextDecoder().decode(bytes)).nMels) throw new Error('转写参数无效')
  if (file.endsWith('.ogg') && new DataView(bytes).getUint32(0) !== 0x4f676753) throw new Error('采样格式错误')
}

// The player and the download pool use the same locks, keys and validation.
export async function getSmallFile(pack: Pack, base: string, file: string, expected = 0, required = true, key = prefix(pack, base) + file, signal?: AbortSignal) {
  return withLock(key, async () => {
    const cache = typeof caches === 'undefined' ? undefined : await caches.open(cacheName(pack)).catch(() => undefined)
    if (!cache && required) throw new Error('浏览器存储不可用，请使用 HTTPS 或 localhost')
    const hit = await cache?.match(key)
    if (hit) {
      try {
        const bytes = await hit.arrayBuffer()
        validate(pack, file, bytes, expected)
        return { bytes, fromCache: true }
      } catch { await cache?.delete(key) }
    }
    const bytes = await fromSource(pack, base, file, async res => {
      const data = await res.arrayBuffer()
      validate(pack, file, data, expected)
      return data
    }, undefined, signal)
    try { await cache?.put(key, new Response(bytes)) } catch (error) { if (required) throw error }
    return { bytes, fromCache: false }
  })
}

export async function downloadFile(pack: Pack, base: string, group: Part[], report: (bytes: number) => void) {
  const first = group[0]
  if (first.total <= chunkSize || first.bytes === first.total) {
    for (const p of group) {
      const result = await getSmallFile(pack, base, p.file, p.bytes, true, p.key)
      report(result.bytes.byteLength)
    }
    return
  }
  const cache = await caches.open(cacheName(pack))
  const missing: Part[] = []
  for (const p of group) {
    const hit = await cache.match(p.key)
    if (hit && (await hit.arrayBuffer()).byteLength === p.bytes) report(p.bytes)
    else missing.push(p)
  }
  if (!missing.length) return
  const pending = new Set(missing)
  const save = async (p: Part, data: Uint8Array<ArrayBuffer>, reported = 0) => {
    if (data.byteLength !== p.bytes) throw new Error('模型分片长度错误')
    if (!pending.has(p)) return
    await cache.put(p.key, new Response(data))
    pending.delete(p)
    report(p.bytes - reported)
  }
  const load = (p: Part, allowFull: boolean) => {
    const bounds = p.start + '-' + (p.start + p.bytes - 1)
    return fromSource(pack, base, p.file, async res => {
      if (res.status === 206) {
        const contentRange = res.headers.get('content-range')
        if (contentRange && contentRange !== 'bytes ' + bounds + '/' + p.total) throw new Error('模型分片位置错误')
        if (!res.body) throw new Error('模型分片为空')
        const reader = res.body.getReader()
        const data = new Uint8Array(p.bytes)
        let offset = 0, reported = 0, last = performance.now()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            data.set(value, offset)
            offset += value.length
            if (performance.now() - last >= 250) {
              report(offset - reported)
              reported = offset
              last = performance.now()
            }
          }
          if (offset !== p.bytes) throw new Error('模型分片下载中断')
          await save(p, data, reported)
        } catch (error) {
          // Roll back provisional progress before retrying from a different mirror.
          report(-reported)
          await reader.cancel().catch(() => undefined)
          throw error
        }
        return
      }
      // Servers without Range support: split a single response as it arrives.
      if (!allowFull || res.status !== 200 || !res.body) {
        await res.body?.cancel()
        throw new Error('源站不支持此分片')
      }
      const reader = res.body.getReader()
      let index = 0, used = 0
      const buffer = new Uint8Array(chunkSize)
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          for (let pos = 0; pos < value.length;) {
            const part = group[index]
            if (!part) throw new Error('模型超过清单大小')
            const n = Math.min(value.length - pos, part.bytes - used)
            buffer.set(value.subarray(pos, pos + n), used)
            used += n
            pos += n
            if (used === part.bytes) {
              await save(part, buffer.subarray(0, used))
              index++
              used = 0
            }
          }
        }
        if (index !== group.length) throw new Error('下载中断')
      } finally { await reader.cancel().catch(() => undefined) }
    }, 'bytes=' + bounds)
  }
  await load(missing[0], true)
  let cursor = 1
  const lane = async () => {
    while (pending.size && cursor < missing.length) await load(missing[cursor++], false)
  }
  await Promise.all([lane(), lane(), lane()])
}
