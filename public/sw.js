const CACHE_NAME = 'piano-bell-shell-v2'
const oldShell = /^piano-bell-shell-v[0-9]+$/
const assetPath = /^\/assets\/[\w.-]+\.(?:js|css)$/

async function entryFiles(html) {
  const text = await html.text()
  const paths = [...new Set(text.match(/\/assets\/[\w.-]+\.(?:js|css)/g) || [])]
  if (!paths.some(p => p.endsWith('.js')) || !paths.some(p => p.endsWith('.css'))) throw new Error('Incomplete shell')
  return paths
}

async function ready(cache) {
  const page = await cache.match('/')
  if (!page) return false
  const paths = await entryFiles(page)
  return (await Promise.all(paths.map(path => cache.match(path)))).every(Boolean)
}

// Only replace an offline entry after all its hashed dependencies are readable.
async function savePage(cache, path, page) {
  const files = await entryFiles(page.clone())
  await Promise.all(files.map(async url => {
    if (await cache.match(url)) return
    const res = await fetch(url, { cache: 'force-cache' })
    if (!res.ok || res.type !== 'basic' || /text\/html/.test(res.headers.get('content-type'))) throw new Error(url)
    await cache.put(url, res)
  }))
  const previous = await cache.match(path)
  await cache.put(path, page)
  if (previous && (await entryFiles(previous)).join() !== files.join()) {
    // Keep the two navigation entries and their dependencies even on mixed-version tabs.
    const keep = new Set(files)
    const other = await cache.match(path === '/' ? '/studio' : '/')
    if (other) for (const url of await entryFiles(other)) keep.add(url)
    const assets = (await cache.keys()).filter(k => assetPath.test(new URL(k.url).pathname))
    const unused = assets.filter(k => !keep.has(new URL(k.url).pathname))
    for (const key of unused.slice(0, Math.max(0, unused.length - 40))) await cache.delete(key)
  }
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    const page = await fetch('/', { cache: 'no-cache' })
    if (!page.ok) throw new Error('Home unavailable')
    await savePage(cache, '/', page)
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (oldShell.test(name) && name !== CACHE_NAME) await caches.delete(name)
    }
    await self.clients.claim()
  })())
})

self.addEventListener('message', event => {
  if (event.data !== 'shell-status') return
  event.waitUntil(caches.open(CACHE_NAME).then(ready).catch(() => false)
    .then(available => event.source?.postMessage({ type: 'shell-status', available })))
})

self.addEventListener('fetch', event => {
  const req = event.request
  if (req.method !== 'GET' || req.headers.has('range')) return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  const path = url.pathname
  const asset = path.startsWith('/assets/')
  const nav = req.mode === 'navigate' && ['/', '/studio', '/studio/'].includes(path)
  if (!asset && !nav && !path.startsWith('/python/') && path !== '/manifest.webmanifest' && !path.startsWith('/icon')) return
  const key = nav ? (path === '/' ? '/' : '/studio') : req
  const job = (async () => {
    const cache = await caches.open(CACHE_NAME).catch(() => null)
    if (!cache) return { response: await fetch(req) }
    if (asset) {
      const hit = await cache.match(req)
      if (hit) return { response: hit }
    }
    try {
      const response = await fetch(req)
      if (response.ok && response.type === 'basic') {
        const copy = response.clone()
        const write = nav ? savePage(cache, key, copy) : cache.put(key, copy)
        return { response, write }
      }
      return { response }
    } catch (error) {
      const response = await cache.match(key) || (nav && await cache.match('/'))
      if (response) return { response }
      throw error
    }
  })()
  event.respondWith(job.then(result => result.response))
  event.waitUntil(job.then(result => result.write).catch(() => undefined))
})
