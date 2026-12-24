// Probe the actual operations used by the app without starting playback or encoding frames.
function simd() {
  // () -> v128 { i32.const 0; i8x16.splat }
  return WebAssembly.validate(new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
    10, 8, 1, 6, 0, 65, 0, 253, 15, 11,
  ]))
}

async function video() {
  const supported = await Promise.all(['avc1.42001f', 'vp09.00.31.08', 'av01.0.05M.08', 'hvc1.1.6.L93.B0'].map(async codec => {
    try {
      const result = await VideoEncoder.isConfigSupported({ codec, width: 1280, height: 720, framerate: 30, bitrate: 4000000 })
      return result.supported
    } catch { return false }
  }))
  return supported.some(Boolean)
}

async function cacheAccess() {
  const key = 'pb-test-' + crypto.randomUUID()
  const cache = await caches.open(key)
  try {
    await cache.put('/' + key, new Response('ok'))
    return await (await cache.match('/' + key))?.text() === 'ok'
  } finally { await caches.delete(key) }
}

function projectAccess() {
  return new Promise<boolean>((resolve, reject) => {
    const name = 'pb-test-' + Date.now() + '-' + Math.random()
    const open = indexedDB.open(name, 1)
    open.onupgradeneeded = () => open.result.createObjectStore('test')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('test', 'readwrite')
        const store = tx.objectStore('test')
        store.put('ok', 'probe')
        const read = store.get('probe')
        tx.oncomplete = () => resolve(read.result === 'ok')
        tx.onabort = () => resolve(false)
      } catch (error) { reject(error) }
      finally {
        db.close()
        indexedDB.deleteDatabase(name)
      }
    }
  })
}

async function probe(test: () => boolean | Promise<boolean>) {
  let timeout = 0
  try {
    return await Promise.race([test(), new Promise<undefined>(resolve => {
      timeout = window.setTimeout(() => resolve(undefined), 5000)
    })])
  } catch { return false }
  finally { window.clearTimeout(timeout) }
}

export async function checkBrowserSupport() {
  const [wasm, audio, encoder, cache, projects] = await Promise.all([
    probe(simd),
    probe(() => typeof AudioContext === 'function' && new OfflineAudioContext(1, 1, 44100).sampleRate === 44100),
    probe(video), probe(cacheAccess), probe(projectAccess),
  ])
  return { secure: window.isSecureContext, wasm, audio, encoder, cache, projects }
}
export type BrowserSupport = Awaited<ReturnType<typeof checkBrowserSupport>>
