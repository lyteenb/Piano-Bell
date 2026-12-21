import { chromium } from '@playwright/test'
import os from 'node:os'
import path from 'node:path'

const PROFILE = process.env.PIANO_BELL_E2E_PROFILE || path.join(os.tmpdir(), 'piano-bell-e2e-profile')
const URL = process.env.PIANO_BELL_URL || 'http://localhost:3000/'
const context = await chromium.launchPersistentContext(PROFILE, {
  channel: 'msedge', headless: true, viewport: { width: 1500, height: 1000 },
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
})
const page = context.pages()[0] || await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('onnxruntime')) errors.push(m.text()) })
await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 })
console.log('gpu', await page.evaluate(async () => ({ isolated: crossOriginIsolated, adapter: !!(navigator.gpu && await navigator.gpu.requestAdapter()) })))
await page.getByRole('button', { name: '载入示例演奏' }).click()
const started = Date.now(); let last = ''
for (let i = 0; i < 180; i++) {
  await page.waitForTimeout(2500)
  const info = await page.evaluate(() => ({
    busy: document.querySelector('.global-busy')?.textContent || '',
    score: !!document.querySelector('.score-sheet'),
    alert: document.querySelector('.global-alert')?.textContent || document.querySelector('.mantine-Notification-root')?.textContent || '',
    h1: document.querySelector('h1')?.textContent || '',
  }))
  const text = info.busy || info.h1
  if (text !== last) { console.log(`[${Math.round((Date.now() - started) / 1000)}s]`, text); last = text }
  if (info.score) { console.log('SCORE_READY', Math.round((Date.now() - started) / 1000), 's'); break }
  if (info.alert.includes('失败') || info.alert.includes('没有完成')) throw new Error(`Pipeline failed: ${info.alert}`)
  if (i === 179) throw new Error('Timed out waiting for DuET score')
}
await page.getByRole('button', { name: /进入演奏瀑布流/ }).click()
await page.waitForSelector('.waterfall-stage', { timeout: 30000 })
await page.waitForTimeout(2200)
const stage = await page.evaluate(() => {
  const canvas = document.querySelector('.waterfall-canvas')?.getBoundingClientRect()
  const score = document.querySelector('.waterfall-score')?.getBoundingClientRect()
  const svg = document.querySelector('.waterfall-score svg')?.getBoundingClientRect()
  return { canvas: canvas ? { w: Math.round(canvas.width), h: Math.round(canvas.height) } : null, score: score ? { w: Math.round(score.width), h: Math.round(score.height) } : null, svg: svg ? { w: Math.round(svg.width), h: Math.round(svg.height) } : null }
})
console.log('stage', stage)
console.log('accordions', await page.locator('.inspector-accordion .mantine-Accordion-control').allTextContents())
const stageShot = path.join(os.tmpdir(), 'piano-bell-e2e-waterfall.png')
await page.screenshot({ path: stageShot, fullPage: false })
console.log('screenshot:', stageShot)
await page.locator('.waterfall-transport button').first().click()
await page.waitForTimeout(2200)
const timeText = await page.locator('.waterfall-transport .time-label').first().textContent()
console.log('playback time:', timeText)
if (!timeText || Number(timeText.split(':')[1]) < 1) throw new Error('Playback clock did not advance')
await page.locator('.floating-mode-tabs button').filter({ hasText: '整理' }).click()
await page.waitForSelector('.cleanup-paper')
await page.locator('.cleanup-paper input[type=checkbox]').first().check({ force: true })
await page.waitForTimeout(600)
console.log('cleanup:', (await page.locator('.cleanup-report').textContent())?.replace(/\s+/g, ' ').trim())
if (errors.length) { console.error(errors.slice(0, 12).join('\n')); process.exitCode = 1 }
await context.close()
