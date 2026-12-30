const CACHE_NAME = 'piano-bell-shell-v1'

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith('piano-bell-') && k !== CACHE_NAME).map((k) => caches.delete(k))),
    ).then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  if (req.headers.has('range')) return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/local-models/') || url.pathname.startsWith('/models/') || url.pathname.startsWith('/api/')) {
    return
  }

  // Immutable Vite hashed assets: cache-first, preserving COOP/COEP headers on cached responses
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req)
        if (cached) return cached
        const res = await fetch(req)
        if (res.ok && res.type === 'basic') {
          cache.put(req, res.clone()).catch(() => undefined)
        }
        return res
      }),
    )
    return
  }

  // App shell HTML, python scripts, icons & manifest: network-first with offline cache fallback
  if (
    req.mode === 'navigate'
    || url.pathname.startsWith('/python/')
    || url.pathname === '/manifest.webmanifest'
    || url.pathname.startsWith('/icon')
  ) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const res = await fetch(req)
          if (res.ok && res.type === 'basic') {
            cache.put(req, res.clone()).catch(() => undefined)
          }
          return res
        } catch {
          const cached = await cache.match(req)
          if (cached) return cached
          if (req.mode === 'navigate') {
            const fallback = await cache.match('/')
            if (fallback) return fallback
          }
          throw new Error('Offline and no cached shell available')
        }
      }),
    )
  }
})
