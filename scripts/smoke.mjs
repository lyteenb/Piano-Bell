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
const shell = await page.evaluate(() => {
  const nav = document.querySelector('.floating-mode-nav')
  return {
    topbar: !!document.querySelector('.app-topbar'),
    sidebar: !!document.querySelector('.workflow-rail'),
    navPosition: nav ? getComputedStyle(nav).position : null,
    modes: [...document.querySelectorAll('.floating-mode-nav button')].map((button) => button.textContent?.trim()),
  }
})
console.log('shell:', shell)
if (shell.topbar || shell.sidebar) throw new Error('Legacy topbar or workflow sidebar is still rendered')
if (shell.navPosition !== 'fixed' || shell.modes.join(',') !== '输入,转写,整理,乐谱,演奏') throw new Error('Floating stage navigation is incomplete')
const shot = path.join(os.tmpdir(), 'piano-bell-smoke-home.png')
await page.screenshot({ path: shot, fullPage: true })
console.log('screenshot:', shot)
await page.getByRole('button', { name: '模型源设置' }).click()
await page.getByRole('dialog').waitFor({ state: 'visible', timeout: 5000 })
await page.keyboard.press('Escape')
await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 5000 })
await page.getByRole('button', { name: '使用说明' }).click()
await page.getByRole('dialog').waitFor({ state: 'visible', timeout: 5000 })
console.log('settings and help dialogs: ok')

if (logs.length) { console.error(logs.join('\n')); process.exitCode = 1 }
await browser.close()
