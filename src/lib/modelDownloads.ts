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
    let loaded = 0
    progress(0, total)
    const queues: Part[][][] = Array.from({ length: Math.min(4, files.length) }, () => [])
    files.forEach((file, i) => queues[i % queues.length].push(parts(pack, base, file)))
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
  })
}
