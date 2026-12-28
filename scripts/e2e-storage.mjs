// Run against a Vite dev server. The browser context and all caches are isolated.
import { chromium, expect } from '@playwright/test'
const browser = await chromium.launch(process.env.PIANO_BELL_BROWSER
  ? { executablePath: process.env.PIANO_BELL_BROWSER } : { channel: 'msedge' })
try {
  const context = await browser.newContext()
  const url = process.env.PIANO_BELL_URL || 'http://localhost:3000/'
  const a = await context.newPage()
  const b = await context.newPage()
  await Promise.all([a, b].map(page => page.goto(new URL('src/lib/modelTransfer.ts', url).href)))
  await a.evaluate(async () => {
    const { withLock } = await import('/src/lib/modelTransfer.ts')
    const { prefix } = await import('/src/lib/modelAssets.ts')
    const key = prefix('duetBase', '/fixture/')
    await new Promise(ready => {
      window.active = withLock(key, () => new Promise(release => { window.release = release; ready() }))
    })
  })
  expect(await b.evaluate(async () => {
    const { withLock } = await import('/src/lib/modelTransfer.ts')
    const { prefix } = await import('/src/lib/modelAssets.ts')
    const abort = new AbortController()
    const waiting = withLock(prefix('duetBase', '/fixture/'), async () => 'unexpected', abort.signal)
    setTimeout(() => abort.abort(), 50)
    return waiting.catch(e => e.name)
  })).toBe('AbortError')
  await a.evaluate(() => { window.release(); return window.active })
  const inventory = await b.evaluate(async () => {
    const { cacheName, prefix, parts, inspectPack, readAsset, removePack } = await import('/src/lib/modelAssets.ts')
    const pack = 'duetBase', base = '/fixture/'
    const cache = await caches.open(cacheName(pack))
    const files = ['duet-encoder.onnx', 'duet-step.onnx'].map(file => ({ file, bytes: 3 }))
    await cache.put(prefix(pack, base) + 'manifest.json', new Response(JSON.stringify({ files })))
    const keys = files.map(file => parts(pack, base, file)[0].key)
    for (const key of keys) await cache.put(key, new Response('abc'))
    const status = async () => (await inspectPack(pack, base)).ready
    const states = [await status()]
    await cache.delete(keys[0])
    states.push(await status())
    await cache.put(keys[0], new Response('x'))
    await readAsset(pack, base, files[0]).catch(() => {})
    states.push(await status())
    await cache.put(keys[0], new Response('abc'))
    states.push(await status())
    await removePack(pack, base)
    states.push(await status())
    return states
  })
  expect(inventory).toEqual([true, false, false, true, false])
  await a.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('piano-bell-local', 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('media')
        req.result.createObjectStore('projects', { keyPath: 'id' }).put({
          id: 'old', createdAt: 42, updatedAt: 43, name: 'old', duration: 1, sourceKind: 'midi', performanceMidi: { notes: [] },
        })
      }
      req.onsuccess = () => { req.result.close(); resolve() }
      req.onerror = () => reject(req.error)
    })
    const store = await import('/src/lib/projectStore.ts')
    const [summary] = await store.listProjects()
    if (!summary || summary.performanceMidi) throw new Error('summary migration')
    const record = await store.loadProject('old')
    await store.saveProject({ ...record, createdAt: 80 })
    await store.savePreferences('old', { stage: 'score', pianoQuality: 'fast' })
    const loaded = await store.loadProject('old')
    if (loaded.createdAt !== 42 || loaded.stage !== 'score' || !loaded.performanceMidi) throw new Error('settings overlay')
  })
  console.log('Two-tab lock cancellation, cache eviction, repair and IndexedDB migration passed')
} finally {
  await browser.close()
}
