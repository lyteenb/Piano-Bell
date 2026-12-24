import { FALLBACK_MODEL_SOURCES } from './modelSource'
import { chunkSize, type Pack } from './modelAssets'

// Only the application's published assets are eligible. Never accept a caller-supplied host.
const smallFiles: Record<Pack, RegExp> = {
  transkunBase: /^(?:transkun-heads\.onnx|freq2mels\.f32|windows\.f32|symbols\.i32|params\.json)$/,
  duetBase: /^manifest\.json$/,
  pianoBase: /^(?:manifest\.json|(?:velocity\/v(?:[1-9]|1[0-6])\/(?:A|C|Ds|Fs)[0-8]|release\/rel(?:[1-9]|[1-7]\d|8[0-8])|pedals\/pedal[DU][12]|harmonics\/harmS(?:A|C|Ds|Fs)[0-8])\.ogg)$/,
}

const largeFiles = new Map([
  ['transkunBase/transkun.onnx', 53391226],
  ['duetBase/duet-encoder.onnx', 314353564],
  ['duetBase/duet-step.onnx', 143372169],
])

export async function relayModelFile(request: Request, path: string) {
  const reject = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
  if (request.method !== 'GET') return reject(405)
  const site = request.headers.get('Sec-Fetch-Site')
  if (site && site !== 'same-origin') return reject(403)
  const slash = path.indexOf('/')
  const pack = path.slice(0, slash) as Pack
  const file = path.slice(slash + 1)
  if (slash < 1 || !Object.hasOwn(smallFiles, pack)) return reject(404)
  const size = largeFiles.get(path)
  const range = request.headers.get('Range')
  let expectedRange = ''
  if (size) {
    // Only relay aligned chunks, never a whole 300 MB model.
    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '')
    if (!match) return reject(416)
    const start = Number(match[1]), end = Number(match[2])
    if (start >= size || start % chunkSize || end !== Math.min(size, start + chunkSize) - 1) return reject(416)
    expectedRange = 'bytes ' + start + '-' + end + '/' + size
  } else if (range || !smallFiles[pack].test(file)) return reject(404)

  try {
    const upstream = await fetch(FALLBACK_MODEL_SOURCES[pack] + file, {
      headers: range ? { Range: range } : {},
      redirect: 'follow',
      signal: request.signal,
    })
    if (upstream.status !== (size ? 206 : 200) || (size && upstream.headers.get('Content-Range') !== expectedRange)
      || upstream.headers.get('Content-Type')?.includes('text/html')) {
      await upstream.body?.cancel()
      return reject(502)
    }
    const headers = new Headers({
      'Content-Type': file.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    })
    if (size) {
      headers.set('Content-Range', expectedRange)
      headers.set('Accept-Ranges', 'bytes')
    }
    return new Response(upstream.body, { status: upstream.status, headers })
  } catch { return reject(502) }
}
