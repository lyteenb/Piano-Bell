import { useEffect, useSyncExternalStore } from 'react'
import { inspectPack, packs, prefix, removePack, sourceRoot, type Pack } from './modelAssets'
import { installPack } from './modelDownloads'
import { getDefaultModelSources, getModelSources, setModelSources, type ModelSources } from './modelSource'
import { withLock } from './modelTransfer'
import { pianoSampleBank } from './visualizer/pianoSamples'
import { clearWorkerCaches } from './workers'

type Inventory = Partial<Record<Pack, Awaited<ReturnType<typeof inspectPack>>>>
interface Library {
  sources: ModelSources
  inventory: Inventory
  job?: { pack: Pack; deleting: boolean; importing: boolean; loaded: number; total: number }
  error?: string
  checked?: boolean
  storage?: StorageEstimate
  persisted?: boolean
}
const initial: Library = { sources: getDefaultModelSources(), inventory: {} }
let state = initial
const listeners = new Set<() => void>()
let revision = 0
let controller: AbortController | undefined
const snapshot = () => state
const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
function update(patch: Partial<Library>) {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}
function report(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  update({ error: /quota|exceeded.*storage/i.test(message) || (error instanceof DOMException && error.name === 'QuotaExceededError')
    ? '浏览器存储空间不足，已保存的分片会保留。请清理空间后继续下载。' : message })
}

export async function refreshLibrary() {
  const ticket = ++revision
  const sources = getModelSources()
  if (packs.some(pack => state.sources[pack] !== sources[pack])) {
    if (state.sources.pianoBase !== sources.pianoBase) void pianoSampleBank.clear()
    clearWorkerCaches()
    update({ sources, inventory: {} })
  }
  try {
    const storage = await navigator.storage?.estimate?.().catch(() => undefined)
    const persisted = await navigator.storage?.persisted?.().catch(() => false)
    if (revision !== ticket) return
    if (!window.isSecureContext || !window.caches) {
      update({ inventory: {}, storage, persisted, checked: true, error: '模型保存需要安全连接。请使用 HTTPS 或在开发机上打开 localhost。' })
      return
    }
    const inventory: Inventory = {}
    await Promise.all(packs.map(async pack => { inventory[pack] = await inspectPack(pack, sources[pack]) }))
    if (revision === ticket) update({ inventory, storage, persisted, checked: true })
  } catch (error) {
    if (revision === ticket) {
      update({ inventory: {} })
      report(error)
    }
  }
}

export function useModelLibrary() {
  const value = useSyncExternalStore(subscribe, snapshot, () => initial)
  useEffect(() => {
    void refreshLibrary()
    const onChange = ({ data }: MessageEvent) => {
      if (data?.deleting || data?.importing) {
        if (data.pack === 'pianoBase') void pianoSampleBank.clear()
        else clearWorkerCaches()
      }
      void refreshLibrary()
    }
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('piano-bell-models') : null
    channel?.addEventListener('message', onChange)
    const onVisible = () => { if (!document.hidden) void refreshLibrary() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', refreshLibrary)
    window.addEventListener('storage', refreshLibrary)
    const unsubscribe = pianoSampleBank.subscribe(() => {
      if (['ready', 'error'].includes(pianoSampleBank.getStatus().state)) void refreshLibrary()
    })
    return () => {
      unsubscribe()
      channel?.close()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', refreshLibrary)
      window.removeEventListener('storage', refreshLibrary)
    }
  }, [])
  return value
}

export function saveSources(draft: ModelSources) {
  if (state.job) return
  try {
    const clean = { ...draft }
    for (const pack of packs) {
      clean[pack] = clean[pack].trim() || getDefaultModelSources()[pack]
      sourceRoot(clean[pack])
    }
    setModelSources(clean)
    update({ error: undefined })
    void refreshLibrary()
    return clean
  } catch (error) { report(error) }
}

export function pauseDownload() { controller?.abort() }

export async function changePack(pack: Pack, deleting = false, files?: File[]) {
  if (state.job) return
  const base = state.sources[pack]
  const job = { pack, deleting, importing: !!files, loaded: 0, total: 0 }
  const task = new AbortController()
  controller = task
  update({ job, error: undefined })
  try {
    if (deleting) {
      await withLock(prefix(pack, base), async () => {
        if (pack === 'pianoBase') {
          if (pianoSampleBank.getStatus().state === 'loading') throw new Error('采样正在加载，请稍后删除')
          await pianoSampleBank.clear()
        } else clearWorkerCaches()
        await removePack(pack, base)
      })
    } else if (files) {
      const { importPack } = await import('./modelImport')
      await importPack(pack, base, files, task.signal, (loaded, total) => update({ job: { ...job, loaded, total } }))
      if (pack === 'pianoBase') await pianoSampleBank.clear()
      else clearWorkerCaches()
    } else {
      await installPack(pack, base, task.signal, (loaded, total) => update({ job: { ...job, loaded, total } }))
    }
  } catch (error) {
    if (!task.signal.aborted) report(error)
  } finally {
    await refreshLibrary()
    controller = undefined
    update({ job: undefined })
    if (typeof BroadcastChannel === 'function') {
      const channel = new BroadcastChannel('piano-bell-models')
      channel.postMessage({ pack, deleting, importing: !!files })
      channel.close()
    }
  }
}
