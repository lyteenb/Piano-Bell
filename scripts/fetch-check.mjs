import { chromium } from '@playwright/test'
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'] })
const page = await browser.newPage()
await page.goto('http://localhost:3000/', { waitUntil: 'networkidle' })
const res = await page.evaluate(async () => {
  const out = {}
  for (const [k,u] of Object.entries({
    duetManifest: 'https://github.com/lyteenb/Piano-Bell/releases/download/duet-onnx-v1/manifest.json',
    transkunParams: 'https://hf-mirror.com/TuesdayCrowd/transkun-onnx/resolve/main/params.json',
    ortWasm: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.jsep.wasm',
    pyodideLock: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide-lock.json'
  })) {
    try { const r = await fetch(u, { mode: 'cors' }); out[k] = { ok: r.ok, status: r.status, type: r.headers.get('content-type'), len: r.headers.get('content-length') } } catch (e) { out[k] = { error: String(e) } }
  }
  return { isolated: crossOriginIsolated, out }
})
console.log(JSON.stringify(res, null, 2))
await browser.close()
