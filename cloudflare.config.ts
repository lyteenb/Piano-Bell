import { defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'piano-bell',
    domains: ['pb.eggcrack.sbs'],
    compatibilityDate: '2026-12-16',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: 'src/server.ts',
    assets: { notFoundHandling: '404-page' },
    observability: { enabled: true },
  },
})
