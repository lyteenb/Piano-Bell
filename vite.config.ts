import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { cloudflare } from '@cloudflare/vite-plugin'

const LOCAL_MODEL_MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.onnx': 'application/octet-stream',
  '.f32': 'application/octet-stream',
  '.i32': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.ogg': 'audio/ogg',
}

/**
 * Serve gitignored local-models/ only in Vite dev/preview. Production builds never copy these files,
 * so model weights are neither committed to GitHub nor bundled into the Cloudflare Worker.
 */
function localModelsPlugin(): Plugin {
  const root = path.resolve(process.cwd(), 'local-models')
  const middleware = async (req: any, res: any, next: () => void) => {
    const rawUrl = String(req.url ?? '')
    if (!rawUrl.startsWith('/local-models/')) return next()
    try {
      const relative = decodeURIComponent(rawUrl.split('?')[0].slice('/local-models/'.length))
      const filePath = path.resolve(root, relative)
      if (filePath !== root && !filePath.startsWith(root + path.sep)) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }
      const info = await stat(filePath).catch(() => null)
      if (!info?.isFile()) {
        res.statusCode = 404
        res.end('Local model not found')
        return
      }
      res.setHeader('Content-Type', LOCAL_MODEL_MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream')
      res.setHeader('Accept-Ranges', 'bytes')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      const range = typeof req.headers.range === 'string' ? req.headers.range : ''
      const match = /^bytes=(\d+)-(\d*)$/.exec(range)
      if (match) {
        const start = Number(match[1])
        const end = match[2] ? Math.min(info.size - 1, Number(match[2])) : info.size - 1
        if (!Number.isFinite(start) || start < 0 || start > end || start >= info.size) {
          res.statusCode = 416
          res.setHeader('Content-Range', `bytes */${info.size}`)
          res.end()
          return
        }
        res.statusCode = 206
        res.setHeader('Content-Range', `bytes ${start}-${end}/${info.size}`)
        res.setHeader('Content-Length', String(end - start + 1))
        createReadStream(filePath, { start, end }).pipe(res)
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Length', String(info.size))
      createReadStream(filePath).pipe(res)
    } catch (error) {
      res.statusCode = 500
      res.end(error instanceof Error ? error.message : 'Local model server error')
    }
  }
  return {
    name: 'piano-bell-local-models',
    configureServer(server) { server.middlewares.use((req, res, next) => void middleware(req, res, next)) },
    configurePreviewServer(server) { server.middlewares.use((req, res, next) => void middleware(req, res, next)) },
  }
}

export default defineConfig(({ command }) => ({
  resolve: { tsconfigPaths: true },
  plugins: [
    localModelsPlugin(),
    cloudflare({
      viteEnvironment: { name: 'ssr' },
      // Only production has prerendered HTML. In dev let the router handle
      // requests for / and /studio before the public 404 page.
      config: command === 'serve' ? config => ({
        ...config,
        worker: { ...config.worker, assets: { ...config.worker.assets, notFoundHandling: 'none' } },
      }) : undefined,
    }),
    tailwindcss(),
    tanstackStart({
      // Both routes use the same workbench. Keep the PDF and worker imports lazy.
      router: { codeSplittingOptions: { defaultBehavior: [] } },
      pages: [{ path: '/' }, { path: '/studio' }],
      prerender: { enabled: true, autoStaticPathsDiscovery: false, autoSubfolderIndex: false, crawlLinks: false },
    }),
    viteReact(),
    {
      name: 'piano-bell-drop-unused-ort-wasm',
      enforce: 'post',
      generateBundle(_options, bundle) {
        // ORT WebGPU loads its WASM runtime from the matching CDN via wasmPaths. Vite's unused 28.7 MiB
        // asyncify asset would exceed Cloudflare's 25 MiB per-file Static Assets limit.
        for (const [fileName, output] of Object.entries(bundle)) {
          if (output.type === 'asset' && /(^|\/)ort-wasm-.*\.wasm$/.test(fileName)) delete bundle[fileName]
        }
      },
    },
  ],
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['onnxruntime-web', 'pyodide'] },
}))
