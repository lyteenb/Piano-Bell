import { defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'piano-bell',
    compatibilityDate: '2026-12-16',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: 'src/server.ts',
    observability: { enabled: true },
  },
})
