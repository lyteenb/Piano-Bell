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
const scorePedal = await page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => { const request = indexedDB.open('piano-bell-local', 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
  const all = await new Promise((resolve, reject) => { const request = db.transaction('projects', 'readonly').objectStore('projects').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
  const latest = all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (!latest?.duet?.scoreMidiBase64) return null
  const binary = atob(latest.duet.scoreMidiBase64)
  let down = 0
  let up = 0
  for (let i = 0; i + 2 < binary.length; i += 1) {
    if ((binary.charCodeAt(i) & 0xf0) !== 0xb0 || binary.charCodeAt(i + 1) !== 64) continue
    if (binary.charCodeAt(i + 2) >= 64) down += 1
    else up += 1
  }
  return { down, up, bytes: binary.length }
})
console.log('score MIDI pedal:', scorePedal)
if (!scorePedal || scorePedal.down < 1 || scorePedal.up < 1) throw new Error('Exported score MIDI did not preserve mapped CC64 sustain pedal')

// Pure MIDI project: default MIDI synth, 原音频 disabled with hint, and sampled piano loads on demand.
const demoSoundCard = page.locator('.score-aside .review-side-card', { hasText: '声音' })
const demoSource = demoSoundCard.locator('[role="radiogroup"][aria-label="播放音源"]')
const demoQuality = demoSoundCard.locator('[role="radiogroup"][aria-label="钢琴音质"]')
const demoScoreInputs = await demoSource.locator('input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
const demoQualityInputs = await demoQuality.locator('input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
console.log('demo score sound source:', demoScoreInputs, 'quality:', demoQualityInputs)
if (!demoScoreInputs.find((item) => item.value === 'synth')?.checked) throw new Error('Pure MIDI project should default to MIDI 合成')
if (!demoScoreInputs.find((item) => item.value === 'original')?.disabled) throw new Error('Pure MIDI project must disable 原音频')
if (!demoQualityInputs.find((item) => item.value === 'fast')?.checked) throw new Error('Pure MIDI project should default to fast 4-layer quality')
if (!demoQualityInputs.find((item) => item.value === 'high' && !item.disabled)) throw new Error('High quality 8-layer option should be available')
if (!(await demoSoundCard.innerText()).includes('纯 MIDI 项目没有原始音频')) throw new Error('Pure MIDI project should explain why 原音频 is disabled')
await page.waitForFunction(() => document.querySelector('[aria-label="钢琴采样已就绪"]')?.textContent?.includes('4 层'), null, { timeout: 20000 })
await demoQuality.getByText('高质量 · 8 层', { exact: true }).click()
await page.waitForFunction(() => document.querySelector('[aria-label="钢琴采样已就绪"]')?.textContent?.includes('8 层'), null, { timeout: 30000 })

await page.getByRole('button', { name: /进入演奏瀑布流/ }).click()
await page.waitForSelector('.waterfall-stage', { timeout: 30000 })
await page.waitForTimeout(900)
const demoAudioItem = page.locator('.inspector-accordion .mantine-Accordion-item', { hasText: '音频同步与 MIDI 输出' })
const demoAudioPanel = demoAudioItem.locator('.mantine-Accordion-panel')
if (!(await demoAudioPanel.isVisible())) await demoAudioItem.locator('.mantine-Accordion-control').click()
await demoAudioPanel.waitFor({ state: 'visible' })
const demoWaterfallInputs = await demoAudioItem.locator('[role="radiogroup"][aria-label="播放音源"] input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
const demoWaterfallQuality = await demoAudioItem.locator('[role="radiogroup"][aria-label="钢琴音质"] input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
console.log('demo waterfall sound source:', demoWaterfallInputs, 'quality:', demoWaterfallQuality)
if (!demoWaterfallInputs.find((item) => item.value === 'synth')?.checked) throw new Error('Waterfall should share the MIDI 合成 source for pure MIDI projects')
if (!demoWaterfallInputs.find((item) => item.value === 'original')?.disabled) throw new Error('Waterfall must disable 原音频 for pure MIDI projects')
if (!demoWaterfallQuality.find((item) => item.value === 'high')?.checked) throw new Error('Waterfall should share the high-quality selection with 乐谱')
if (await demoAudioPanel.locator('.inspector-slider', { hasText: '音频偏移' }).count() !== 0) throw new Error('音频偏移 must be hidden in MIDI 合成 mode')
await page.waitForTimeout(1300)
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
