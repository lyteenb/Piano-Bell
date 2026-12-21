import { chromium } from '@playwright/test'
import os from 'node:os'
import path from 'node:path'

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
const logs = []
page.on('console', (m) => { if (m.type() === 'error') logs.push(`[console:error] ${m.text()}`) })
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`))
await page.goto(process.env.PIANO_BELL_URL || 'http://localhost:3000/', { waitUntil: 'networkidle', timeout: 60000 })
await page.waitForTimeout(800)
console.log('title:', await page.title())
console.log('h1:', await page.locator('h1').first().textContent())
console.log('webgpu:', await page.evaluate(async () => ({ hasGpu: !!navigator.gpu, adapter: !!(navigator.gpu && await navigator.gpu.requestAdapter()), isolated: crossOriginIsolated })))
const shot = path.join(os.tmpdir(), 'piano-bell-smoke-home.png')
await page.screenshot({ path: shot, fullPage: true })
console.log('screenshot:', shot)
if (logs.length) { console.error(logs.join('\n')); process.exitCode = 1 }
await browser.close()
