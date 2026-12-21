import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { cloudflare } from '@cloudflare/vite-plugin'

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    cloudflare({ viteEnvironment: { name: 'ssr' } }),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
    {
      name: 'piano-bell-drop-unused-ort-wasm',
      enforce: 'post',
      generateBundle(_options, bundle) {
        // ORT WebGPU loads its matching WASM runtime from onnxruntime-web's CDN via wasmPaths.
        // Vite emits an unused 28.7 MiB asyncify asset, which exceeds Cloudflare's 25 MiB per-file limit.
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
})
