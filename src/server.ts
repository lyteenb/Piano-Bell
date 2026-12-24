import { relayModelFile } from './lib/modelRelay'
import handler from '@tanstack/react-start/server-entry'

const SECURITY_HEADERS: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'microphone=(), camera=(), geolocation=(), midi=(self), local-network=(), loopback-network=(), local-network-access=()',
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/model-files/')) {
      return relayModelFile(request, url.pathname.slice('/model-files/'.length))
    }
    const response = await (handler as any).fetch(request, env, ctx)
    const headers = new Headers(response.headers)
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  },
}
