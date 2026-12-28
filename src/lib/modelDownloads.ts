import { cachedAssets, cacheName, inspectPack, parts, prefix, type Pack, type Part } from './modelAssets'
import { getSmallFile, withLock } from './modelTransfer'

export async function installPack(pack: Pack, base: string, signal: AbortSignal, progress: (loaded: number, total: number) => void) {
  if (!window.isSecureContext || !window.caches) throw new Error('请通过 HTTPS 或 localhost 下载模型')
  void navigator.storage?.persist?.().catch(() => false)
  return withLock(prefix(pack, base), async () => {
    if (signal.aborted) throw new DOMException('已取消', 'AbortError')
    const cache = await caches.open(cacheName(pack))
    if (pack !== 'transkunBase') await getSmallFile(pack, base, 'manifest.json', 0, true, undefined, signal)
    if (signal.aborted) throw new DOMException('已取消', 'AbortError')
    const files = await cachedAssets(cache, pack, base)
    const total = files.reduce((n, f) => n + f.bytes, 0)
    const budget = await navigator.storage?.estimate?.().catch(() => undefined)
    if (budget?.quota) {
      const inventory = await inspectPack(pack, base)
      const needed = Math.max(0, total - inventory.loaded)
      const available = Math.max(0, budget.quota - (budget.usage ?? 0))
      if (needed > available) throw new Error('存储空间不足，还需下载约 ' + Math.ceil(needed / 1048576) +
        ' MiB，可用约 ' + Math.floor(available / 1048576) + ' MiB。已保存的分片会保留，清理空间后可继续下载。')
    }
    let loaded = 0
    progress(0, total)
    const queues: Part[][][] = Array.from({ length: Math.min(4, files.length) }, () => [])
    files.forEach((file, i) => queues[i % queues.length].push(parts(pack, base, file)))
    signal.throwIfAborted()
    const workers: Worker[] = []
    try {
      await Promise.all(queues.map(jobs => new Promise<void>((resolve, reject) => {
        const worker = new Worker(new URL('../workers/model.worker.ts', import.meta.url), { type: 'module' })
        workers.push(worker)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        worker.onerror = e => reject(new Error(e.message || '下载线程启动失败'))
        worker.onmessage = ({ data }) => {
          if (data.error) reject(new Error(data.error))
          else if (data.done) resolve()
          else {
            loaded += data.bytes
            progress(Math.min(total, loaded), total)
          }
        }
        worker.postMessage({ pack, base, jobs })
      })))
      if (!(await inspectPack(pack, base)).ready) throw new Error('文件保存不完整，请继续下载')
    } finally {
      workers.forEach(worker => worker.terminate())
    }
  }, signal)
}
