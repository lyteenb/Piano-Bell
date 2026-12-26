import { prepareModels, importScoreFixture } from './model-setup.mjs'
import { chromium } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseMidiFile } from '../src/lib/midi.ts'
import { DEFAULT_HAND_SPLIT_OPTIONS } from '../src/lib/types.ts'

const PROFILE = process.env.PIANO_BELL_E2E_PROFILE || path.join(os.tmpdir(), 'piano-bell-e2e-profile')
const URL = process.env.PIANO_BELL_URL || 'http://localhost:3000/'
const context = await chromium.launchPersistentContext(PROFILE, {
  channel: 'msedge', headless: true, viewport: { width: 1500, height: 1000 },
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
})
const page = context.pages()[0] || await context.newPage()
async function latestProjectSnapshot(page) {
  return await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => { const request = indexedDB.open('piano-bell-local', 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
    const all = await new Promise((resolve, reject) => { const request = db.transaction('projects', 'readonly').objectStore('projects').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
    db.close()
    const latest = all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
    if (!latest) return null
    const channels = (notes) => [...new Set((notes ?? []).map((note) => note.channel))].sort((a, b) => a - b)
    return {
      id: latest.id,
      updatedAt: latest.updatedAt,
      cleanupOptions: latest.cleanupOptions,
      rawChannels: channels(latest.performanceMidi?.notes),
      rawCount: latest.performanceMidi?.notes?.length ?? 0,
      playbackChannels: channels(latest.cleaned?.notes),
      playbackCount: latest.cleaned?.notes?.length ?? 0,
      handSplit: latest.cleaned?.handSplit ?? null,
      removedTotal: latest.cleaned ? latest.cleaned.report.inputNotes - latest.cleaned.report.outputNotes : 0,
      removedUnplayable: latest.cleaned?.report?.removedUnplayable ?? 0,
      hasDuet: !!latest.duet,
    }
  })
}

function assertHandSplitSnapshot(snapshot, label, expectedEnabled = false) {
  console.log(label, snapshot)
  if (!snapshot) throw new Error(`${label}: latest project was not saved`)
  if (snapshot.cleanupOptions?.splitHands !== true) throw new Error(`${label}: splitHands should be enabled by default`)
  if (snapshot.cleanupOptions?.enabled !== expectedEnabled) throw new Error(`${label}: cleanup.enabled should be ${expectedEnabled}`)
  if (snapshot.rawCount < 1) throw new Error(`${label}: raw performance MIDI is empty`)
  if (JSON.stringify(snapshot.rawChannels) !== '[0]') throw new Error(`${label}: raw DuET input channels changed: ${JSON.stringify(snapshot.rawChannels)}`)
  if (snapshot.playbackChannels.length !== 2 || !snapshot.playbackChannels.includes(0) || !snapshot.playbackChannels.includes(2)) {
    throw new Error(`${label}: playback MIDI should contain hand channels 0 and 2: ${JSON.stringify(snapshot.playbackChannels)}`)
  }
  if (!snapshot.handSplit || snapshot.handSplit.left + snapshot.handSplit.right !== snapshot.playbackCount) {
    throw new Error(`${label}: hand split stats do not match playback note count: ${JSON.stringify(snapshot.handSplit)}`)
  }
  if (snapshot.playbackCount !== snapshot.rawCount - (snapshot.removedTotal ?? 0)) {
    throw new Error(`${label}: hand split unexpectedly changed the note count beyond cleanup removals`)
  }
  if (!expectedEnabled && snapshot.removedTotal !== 0) throw new Error(`${label}: lightweight cleanup removed notes while disabled`)
}

async function revealWaterfallTransport(page) {
  const dock = page.locator('.waterfall-transport-dock')
  await dock.waitFor({ state: 'visible', timeout: 5000 })
  await dock.hover()
  await page.locator('.waterfall-transport').waitFor({ state: 'visible', timeout: 5000 })
}
function assertDefaultHandSplitOptions(options, label) {
  for (const [key, value] of Object.entries(DEFAULT_HAND_SPLIT_OPTIONS)) {
    if (options?.[key] !== value) throw new Error(`${label}: ${key} expected ${value}, got ${options?.[key]}`)
  }
}
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('onnxruntime')) errors.push(m.text()) })
await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 })
await prepareModels(page, ['duetBase'])
await importScoreFixture(page)
const started = Date.now(); let last = ''
for (let i = 0; i < 180; i++) {
  await page.waitForTimeout(2500)
  const info = await page.evaluate(() => ({
    busy: document.querySelector('.global-busy')?.textContent || '',
    score: !!document.querySelector('.score-sheet'),
    alert: document.querySelector('.global-alert')?.textContent || document.querySelector('.mantine-Notification-root')?.textContent || '',
    status: document.querySelector('.pipeline-progress')?.textContent?.trim() || '',
  }))
  const text = info.busy || info.status || (info.score ? '乐谱已就绪' : '')
  if (text !== last) { console.log(`[${Math.round((Date.now() - started) / 1000)}s]`, text); last = text }
  if (info.score) {
    const headingCount = await page.evaluate(() => document.querySelectorAll('h1, .stage-header').length)
    if (headingCount) throw new Error(`Score page should not render a page-level title, found ${headingCount}`)
    console.log('SCORE_READY', Math.round((Date.now() - started) / 1000), 's'); break
  }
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
// Hand split is on by default for playback while DuET keeps the untouched channel-0 performance MIDI.
const demoHands = await latestProjectSnapshot(page)
assertHandSplitSnapshot(demoHands, 'demo hand split')

// Pure MIDI project: default MIDI synth, 原音频 disabled with hint, and sampled piano loads on demand.
const demoSoundCard = page.locator('.score-aside .review-side-card', { hasText: '声音' })
const demoSource = demoSoundCard.locator('[role="radiogroup"][aria-label="播放音源"]')
const demoQuality = demoSoundCard.locator('[role="radiogroup"][aria-label="钢琴音质"]')
const demoScoreInputs = await demoSource.locator('input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
const demoQualityInputs = await demoQuality.locator('input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
console.log('demo score sound source:', demoScoreInputs, 'quality:', demoQualityInputs)
if (!demoScoreInputs.find((item) => item.value === 'synth')?.checked) throw new Error('Pure MIDI project should default to MIDI 合成')
if (!demoScoreInputs.find((item) => item.value === 'original')?.disabled) throw new Error('Pure MIDI project must disable 原音频')
if (!demoQualityInputs.find((item) => item.value === 'fast')?.checked) throw new Error('Pure MIDI project should default to fast 8-layer quality')
if (!demoQualityInputs.find((item) => item.value === 'high' && !item.disabled)) throw new Error('High quality 16-layer option should be available')
if (!(await demoSoundCard.innerText()).includes('纯 MIDI 项目没有原始音频')) throw new Error('Pure MIDI project should explain why 原音频 is disabled')
await page.waitForFunction(() => document.querySelector('[aria-label="钢琴采样已就绪"]')?.textContent?.includes('8 层'), null, { timeout: 20000 })
await demoQuality.getByText('高质量 · 16 层', { exact: true }).click()
await page.waitForFunction(() => document.querySelector('[aria-label="钢琴采样已就绪"]')?.textContent?.includes('16 层'), null, { timeout: 30000 })

await page.getByRole('button', { name: /进入演奏瀑布流/ }).click()
await page.waitForSelector('.waterfall-stage', { timeout: 30000 })
await page.waitForTimeout(900)
const closedLayout = await page.evaluate(() => {
  const rect = (selector) => { const r = document.querySelector(selector)?.getBoundingClientRect(); return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null }
  const drawer = document.querySelector('.waterfall-inspector')
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    canvas: rect('.waterfall-canvas'), stage: rect('.waterfall-stage'),
    drawerOpen: !!drawer?.classList.contains('is-open'),
    drawerVisibility: drawer ? getComputedStyle(drawer).visibility : null,
  }
})
console.log('waterfall full-window closed:', closedLayout)
if (!closedLayout.canvas || Math.abs(closedLayout.canvas.w - closedLayout.viewport.w) > 1 || Math.abs(closedLayout.canvas.h - closedLayout.viewport.h) > 1) throw new Error(`Waterfall canvas should fill the whole window: ${JSON.stringify(closedLayout)}`)
if (closedLayout.drawerOpen || closedLayout.drawerVisibility !== 'hidden') throw new Error('Inspector drawer should start closed')
const edgeKeyboard = await page.evaluate(() => {
  const canvas = document.querySelector('.waterfall-canvas')
  const ctx = canvas?.getContext('2d')
  if (!canvas || !ctx) return null
  const rect = canvas.getBoundingClientRect()
  const y = Math.round((rect.height * 0.87) * (canvas.height / rect.height))
  const pixel = (x) => Array.from(ctx.getImageData(x, y, 1, 1).data)
  return { left: pixel(1), right: pixel(canvas.width - 2) }
})
const luma = (pixel) => pixel ? pixel[0] * 0.2126 + pixel[1] * 0.7152 + pixel[2] * 0.0722 : 0
console.log('keyboard edge pixels:', edgeKeyboard)
if (!edgeKeyboard || luma(edgeKeyboard.left) < 110 || luma(edgeKeyboard.right) < 110) throw new Error(`Keyboard should touch both viewport edges with no side gutters: ${JSON.stringify(edgeKeyboard)}`)
const savedKeyboard = await page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => { const request = indexedDB.open('piano-bell-local', 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
  const all = await new Promise((resolve, reject) => { const request = db.transaction('projects', 'readonly').objectStore('projects').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) })
  db.close()
  const latest = all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  return latest?.visualSettings?.keyboard ? { x: latest.visualSettings.keyboard.x, width: latest.visualSettings.keyboard.width } : null
})
console.log('saved keyboard layout:', savedKeyboard)
if (!savedKeyboard || savedKeyboard.x !== 0 || savedKeyboard.width !== 1) throw new Error(`Saved keyboard should be full width: ${JSON.stringify(savedKeyboard)}`)
const initialTransport = await page.evaluate(() => {
  const transport = document.querySelector('.waterfall-transport')
  const style = transport ? getComputedStyle(transport) : null
  return style ? { visibility: style.visibility, opacity: Number(style.opacity) } : null
})
console.log('waterfall transport idle:', initialTransport)
if (!initialTransport || initialTransport.visibility !== 'hidden' || initialTransport.opacity > 0.05) throw new Error(`Transport should stay hidden until hover: ${JSON.stringify(initialTransport)}`)
await page.getByRole('button', { name: '打开画面设置' }).click()
await page.locator('.waterfall-inspector.is-open').waitFor({ state: 'visible', timeout: 5000 })
await page.waitForTimeout(320)
const openLayout = await page.evaluate(() => {
  const rect = (selector) => { const r = document.querySelector(selector)?.getBoundingClientRect(); return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null }
  const drawer = document.querySelector('.waterfall-inspector')
  const style = drawer ? getComputedStyle(drawer) : null
  return { canvas: rect('.waterfall-canvas'), drawer: rect('.waterfall-inspector'), position: style?.position ?? '', zIndex: Number(style?.zIndex ?? 0), viewport: { w: window.innerWidth, h: window.innerHeight } }
})
console.log('waterfall overlay drawer:', openLayout)
if (Math.abs(openLayout.canvas.x) > 1 || Math.abs(openLayout.canvas.w - openLayout.viewport.w) > 1 || Math.abs(openLayout.canvas.h - openLayout.viewport.h) > 1) throw new Error('Opening the inspector drawer must not move or resize the full-window waterfall')
if (!openLayout.drawer || openLayout.drawer.x < 0 || openLayout.drawer.x + openLayout.drawer.w > openLayout.viewport.w + 1) throw new Error(`Inspector drawer is outside the viewport: ${JSON.stringify(openLayout.drawer)}`)
if (openLayout.position !== 'absolute' || openLayout.zIndex < 20) throw new Error(`Inspector drawer must overlay the waterfall layer: ${JSON.stringify(openLayout)}`)
const inspectorControls = page.locator('.waterfall-inspector .mantine-Accordion-control')
if (await inspectorControls.count() !== 8) throw new Error(`Inspector should have 8 subsections, found ${await inspectorControls.count()}`)
for (let index = 0; index < 8; index += 1) {
  const control = inspectorControls.nth(index)
  if ((await control.getAttribute('aria-expanded')) !== 'true' && !(await control.isDisabled())) {
    await control.click()
    await page.waitForTimeout(120)
  }
}
const resetLabels = await page.locator('.waterfall-inspector .inspector-reset-row button').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
console.log('inspector reset buttons:', resetLabels)
if (resetLabels.length !== 8 || new Set(resetLabels).size !== 8) throw new Error(`Every inspector subsection should have its own reset button: ${JSON.stringify(resetLabels)}`)
await page.locator('.waterfall-inspector').getByText('按轨道', { exact: true }).click()
await page.waitForTimeout(150)
if (!(await page.locator('.waterfall-inspector .inspector-title-row input[type="radio"][value="track"]').isChecked())) throw new Error('Color mode did not switch before reset test')
await page.getByRole('button', { name: '恢复音符与配色默认设置' }).click()
await page.waitForTimeout(250)
if (!(await page.locator('.waterfall-inspector .inspector-title-row input[type="radio"][value="channel"]').isChecked())) throw new Error('Notes subsection reset did not restore channel color mode')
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
// Saved performance MIDI keeps both hand channels and duplicates CC64 to channels 0 and 2.
const midiDownloadPromise = page.waitForEvent('download')
await demoAudioPanel.getByRole('button', { name: '保存当前演奏 MIDI' }).click()
const midiDownload = await midiDownloadPromise
const midiDownloadPath = await midiDownload.path()
if (!midiDownloadPath) throw new Error('Saved performance MIDI download has no path')
if (!midiDownload.suggestedFilename().endsWith('_hands.mid')) throw new Error(`Default split-only MIDI filename should end with _hands.mid: ${midiDownload.suggestedFilename()}`)
const midiBytes = fs.readFileSync(midiDownloadPath)
const exportedMidi = parseMidiFile(midiBytes.buffer.slice(midiBytes.byteOffset, midiBytes.byteOffset + midiBytes.byteLength), midiDownload.suggestedFilename())
const exportedChannels = [...new Set(exportedMidi.notes.map((note) => note.channel))].sort((a, b) => a - b)
const exportedCc64 = exportedMidi.channelEvents.filter((event) => (event.status & 0xf0) === 0xb0 && event.data1 === 64)
const ccForChannel = (channel) => exportedCc64
  .filter((event) => (event.status & 0x0f) === channel)
  .map((event) => [Math.round(event.time * 1000), event.data2])
const exportedCc0 = ccForChannel(0)
const exportedCc2 = ccForChannel(2)
console.log('saved performance MIDI:', { file: midiDownload.suggestedFilename(), notes: exportedMidi.notes.length, channels: exportedChannels, cc0: exportedCc0.length, cc2: exportedCc2.length })
if (JSON.stringify(exportedChannels) !== '[0,2]') throw new Error(`Saved performance MIDI lost hand channels: ${JSON.stringify(exportedChannels)}`)
if (exportedMidi.notes.length !== demoHands.rawCount) throw new Error('Saved performance MIDI changed the note count')
if (exportedCc0.length < 2 || exportedCc0.length !== exportedCc2.length || JSON.stringify(exportedCc0) !== JSON.stringify(exportedCc2)) {
  throw new Error('Saved performance MIDI did not duplicate identical CC64 events to channels 0 and 2')
}
await page.getByRole('button', { name: '关闭画面设置' }).click()
await page.locator('.waterfall-inspector.is-open').waitFor({ state: 'hidden', timeout: 5000 })
await page.waitForTimeout(1300)
const stage = await page.evaluate(() => {
  const canvas = document.querySelector('.waterfall-canvas')?.getBoundingClientRect()
  const score = document.querySelector('.waterfall-score')?.getBoundingClientRect()
  const svg = document.querySelector('.waterfall-score svg')?.getBoundingClientRect()
  return { canvas: canvas ? { w: Math.round(canvas.width), h: Math.round(canvas.height) } : null, score: score ? { w: Math.round(score.width), h: Math.round(score.height) } : null, svg: svg ? { w: Math.round(svg.width), h: Math.round(svg.height) } : null }
})
console.log('stage', stage)
if (!stage.canvas || Math.abs(stage.canvas.w - closedLayout.viewport.w) > 1 || Math.abs(stage.canvas.h - closedLayout.viewport.h) > 1) throw new Error(`Waterfall should remain full-window after closing the drawer: ${JSON.stringify(stage)}`)
console.log('accordions', await page.locator('.inspector-accordion .mantine-Accordion-control').allTextContents())
const stageShot = path.join(os.tmpdir(), 'piano-bell-e2e-waterfall.png')
await page.screenshot({ path: stageShot, fullPage: false })
console.log('screenshot:', stageShot)
await revealWaterfallTransport(page)
await page.waitForTimeout(340)
const revealedTransport = await page.evaluate(() => {
  const transport = document.querySelector('.waterfall-transport')
  const style = transport ? getComputedStyle(transport) : null
  const rect = transport?.getBoundingClientRect()
  return style && rect ? { visibility: style.visibility, opacity: Number(style.opacity), bottom: Math.round(rect.bottom), viewportH: window.innerHeight } : null
})
console.log('waterfall transport revealed:', revealedTransport)
if (!revealedTransport || revealedTransport.visibility !== 'visible' || revealedTransport.opacity < 0.95 || revealedTransport.bottom > revealedTransport.viewportH + 1) throw new Error(`Transport did not slide in on hover: ${JSON.stringify(revealedTransport)}`)
await page.mouse.move(750, 500)
await page.waitForTimeout(360)
const hiddenAfterHover = await page.evaluate(() => { const style = getComputedStyle(document.querySelector('.waterfall-transport')); return { visibility: style.visibility, opacity: Number(style.opacity) } })
if (hiddenAfterHover.visibility !== 'hidden' || hiddenAfterHover.opacity > 0.05) throw new Error(`Transport should collapse after hover leaves: ${JSON.stringify(hiddenAfterHover)}`)
await revealWaterfallTransport(page)
await page.waitForTimeout(340)
await page.locator('.waterfall-transport button').first().click()
await page.mouse.move(750, 500)
await page.waitForTimeout(380)
const hiddenWhilePlaying = await page.evaluate(() => { const style = getComputedStyle(document.querySelector('.waterfall-transport')); return { visibility: style.visibility, opacity: Number(style.opacity) } })
if (hiddenWhilePlaying.visibility !== 'hidden' || hiddenWhilePlaying.opacity > 0.05) throw new Error(`Transport should not stay pinned by mouse focus: ${JSON.stringify(hiddenWhilePlaying)}`)
await page.waitForTimeout(1850)
const timeText = await page.locator('.waterfall-transport .time-label').first().textContent()
console.log('playback time:', timeText)
if (!timeText || Number(timeText.split(':')[1]) < 1) throw new Error('Playback clock did not advance')
await page.locator('.floating-mode-tabs button').filter({ hasText: '整理' }).click()
await page.waitForSelector('.cleanup-paper')
const reviewHeadingCount = await page.evaluate(() => document.querySelectorAll('h1, .stage-header').length)
if (reviewHeadingCount) throw new Error(`Review page should not render a page-level title, found ${reviewHeadingCount}`)
const handsSwitch = page.getByRole('switch', { name: '左右手分手' })
const cleanupSwitch = page.getByRole('switch', { name: '启用轻量演奏清理' })
const expandAlgorithm = async () => {
  const toggle = page.locator('details.review-fold:not([open]) > summary', { hasText: '算法参数' })
  if (await toggle.count()) await toggle.click()
}
const algorithmPanel = page.locator('.algorithm-panel')
const advancedToggle = algorithmPanel.locator('.advanced-toggle')
const resetAlgorithmButton = page.getByRole('button', { name: '恢复默认算法参数' })
const maxFingersInput = page.getByLabel(/最多手指/)
const comfortSpanInput = page.getByLabel(/舒适跨度/)
const hardSpanInput = page.getByLabel('硬跨度共用', { exact: true })
const beamInput = page.getByLabel(/Beam 宽度/)
const groupWindowInput = page.getByLabel(/起音分组/)
if (!(await handsSwitch.isChecked())) throw new Error('Hand split should be checked by default in Review')
if (await cleanupSwitch.isChecked()) throw new Error('Lightweight cleanup master should remain off by default')
if (!(await page.locator('.review-counts[aria-label="左右手音符数"]').isVisible())) throw new Error('Hand split counts should be visible when enabled')
await expandAlgorithm()
if (!(await algorithmPanel.isVisible())) throw new Error('Algorithm options should be visible when hand split is enabled')
if (await algorithmPanel.locator('.primary-grid .mantine-NumberInput-input').count() !== 3) throw new Error('Shared options should expose max fingers and both spans outside the collapsible area')
if (await maxFingersInput.inputValue() !== '5' || await comfortSpanInput.inputValue() !== '12' || await hardSpanInput.inputValue() !== '14') throw new Error('Shared options should start with upstream defaults')
if ((await advancedToggle.getAttribute('aria-expanded')) !== 'false' || await page.locator('.advanced-body').isVisible()) throw new Error('Advanced parameters should be collapsed by default')
if (await page.locator('.advanced-body .mantine-NumberInput-input').count() !== 0) throw new Error('Collapsed advanced parameters should not render inputs')
if (!(await resetAlgorithmButton.isVisible())) throw new Error('Reset-defaults button should be visible with algorithm options')
console.log('hand split counts:', (await page.locator('.review-counts[aria-label="左右手音符数"]').innerText()).replace(/\s+/g, ' ').trim())
await advancedToggle.click()
await page.waitForSelector('.advanced-body', { state: 'visible' })
if (await page.locator('.advanced-body .mantine-NumberInput-input').count() !== 20) throw new Error('Advanced parameters should contain the remaining 20 options')
if (await algorithmPanel.locator('.mantine-NumberInput-input').count() !== 23) throw new Error('Algorithm panel should expose all 23 hand-split constants after expanding')
if (await beamInput.inputValue() !== '32' || await groupWindowInput.inputValue() !== '0.05') throw new Error('Advanced options should start with upstream defaults')
if (await algorithmPanel.locator('.algorithm-scope.scope-shared').count() !== 3) throw new Error('Shared group window / max fingers / hard span should be marked as shared')
if (await algorithmPanel.locator('.algorithm-scope.scope-split').count() !== 20) throw new Error('Split-only algorithm options should be marked as split-only')
if (await page.locator('.cleanup-paper .title-with-help > .algorithm-scope.scope-cleanup').count() !== 1) throw new Error('Lightweight cleanup heading should be marked cleanup-only')

// Changing a live option updates playback/save before either switch is changed.
await beamInput.fill('24')
await beamInput.press('Tab')
await page.waitForTimeout(650)
let configSnapshot = await latestProjectSnapshot(page)
if (configSnapshot.cleanupOptions?.handSplit?.beamWidth !== 24) throw new Error(`Custom beamWidth was not persisted: ${JSON.stringify(configSnapshot.cleanupOptions?.handSplit)}`)
if (configSnapshot.cleanupOptions?.handSplit?.maxFingers !== 5) throw new Error('Changing beamWidth should leave other algorithm defaults intact')

// Turning hand split off alone (cleanup already off) hides the options and restores raw playback MIDI.
await handsSwitch.uncheck({ force: true })
await page.waitForTimeout(650)
if (await page.locator('.review-counts[aria-label="左右手音符数"]').count() !== 0) throw new Error('Hand split counts remained visible after disabling splitHands')
if (await algorithmPanel.count() !== 0) throw new Error('Algorithm options should be hidden when both switches are off')
if (await resetAlgorithmButton.count() !== 0) throw new Error('Reset-defaults button should hide together with algorithm options')
let toggleSnapshot = await latestProjectSnapshot(page)
console.log('split off snapshot:', toggleSnapshot)
if (toggleSnapshot.cleanupOptions?.splitHands !== false || toggleSnapshot.cleanupOptions?.enabled !== false) throw new Error(`splitHands off was not persisted: ${JSON.stringify(toggleSnapshot.cleanupOptions)}`)
if (toggleSnapshot.cleanupOptions?.handSplit?.beamWidth !== 24) throw new Error('Hidden algorithm options lost their configured values')
if (toggleSnapshot.playbackChannels.length !== 0 || toggleSnapshot.handSplit !== null) throw new Error('Disabling splitHands should restore the raw playback object with no hand split metadata')
if (JSON.stringify(toggleSnapshot.rawChannels) !== '[0]') throw new Error('Disabling splitHands changed the raw DuET input')

// Lightweight cleanup is independent: enabling it alone re-shows the same options and uses shared limits live.
await cleanupSwitch.check({ force: true })
await page.waitForTimeout(250)
await expandAlgorithm()
if (!(await algorithmPanel.isVisible())) throw new Error('Algorithm options should reappear when lightweight cleanup is enabled')
if (await beamInput.inputValue() !== '24' || await maxFingersInput.inputValue() !== '5') throw new Error('Algorithm options should preserve their values across hide/show')
await page.locator('details.review-fold > summary', { hasText: '清理规则与统计' }).click()
const playableSwitch = page.getByRole('switch', { name: '可演奏性减音' })
await playableSwitch.check({ force: true })
await hardSpanInput.fill('48')
await hardSpanInput.press('Tab')
await page.waitForTimeout(650)
toggleSnapshot = await latestProjectSnapshot(page)
if (toggleSnapshot.cleanupOptions?.handSplit?.hardSpan !== 48 || toggleSnapshot.removedUnplayable !== 0) throw new Error('Raising shared hardSpan should be used live by playable reduction')
await maxFingersInput.fill('1')
await maxFingersInput.press('Tab')
await page.waitForTimeout(700)
toggleSnapshot = await latestProjectSnapshot(page)
console.log('cleanup only snapshot:', toggleSnapshot)
if (toggleSnapshot.cleanupOptions?.enabled !== true || toggleSnapshot.cleanupOptions?.splitHands !== false) throw new Error(`cleanup-only options were not persisted: ${JSON.stringify(toggleSnapshot.cleanupOptions)}`)
if (toggleSnapshot.cleanupOptions?.handSplit?.maxFingers !== 1 || toggleSnapshot.cleanupOptions?.handSplit?.beamWidth !== 24 || toggleSnapshot.cleanupOptions?.handSplit?.hardSpan !== 48) throw new Error('Shared algorithm options were not saved with cleanup-only mode')
if (toggleSnapshot.removedUnplayable < 1 || toggleSnapshot.playbackCount >= toggleSnapshot.rawCount) throw new Error('Playable reduction did not use the shared maxFingers option')
if (JSON.stringify(toggleSnapshot.playbackChannels) !== '[0]' || toggleSnapshot.handSplit !== null) throw new Error(`cleanup without hand split should keep channel 0: ${JSON.stringify(toggleSnapshot.playbackChannels)}`)
if (JSON.stringify(toggleSnapshot.rawChannels) !== '[0]') throw new Error('Cleanup changed the raw DuET input')
if (!(await page.locator('.cleanup-report').isVisible())) throw new Error('Cleanup report should appear after enabling lightweight cleanup')
const cleanupText = (await page.locator('.cleanup-report').textContent())?.replace(/\s+/g, ' ').trim() ?? ''
if (!/可演奏性\s*[1-9]/.test(cleanupText)) throw new Error(`Cleanup report did not show playable-reduction removals: ${cleanupText}`)
console.log('cleanup:', cleanupText)

await handsSwitch.check({ force: true })
await page.waitForTimeout(700)
const cleanupAndHands = await latestProjectSnapshot(page)
assertHandSplitSnapshot(cleanupAndHands, 'cleanup + hands split', true)
if (cleanupAndHands.cleanupOptions?.handSplit?.beamWidth !== 24 || cleanupAndHands.cleanupOptions?.handSplit?.maxFingers !== 1 || cleanupAndHands.cleanupOptions?.handSplit?.hardSpan !== 48) throw new Error('Both features should share the same configured options')
await expandAlgorithm()
if (!(await algorithmPanel.isVisible())) throw new Error('Algorithm options should stay visible when both features are enabled')
if (!(await page.locator('.review-counts[aria-label="左右手音符数"]').isVisible())) throw new Error('Hand split counts did not return after re-enabling splitHands')
// Reopen the project from the local library: saved cleanup choices and playback hand split must restore.
await page.locator('.floating-mode-tabs button', { hasText: '输入' }).click()
await page.waitForSelector('.project-open', { timeout: 10000 })
await page.locator('.project-open').first().click()
await page.waitForSelector('.score-sheet', { timeout: 15000 })
await page.locator('.floating-mode-tabs button', { hasText: '整理' }).click()
await page.waitForSelector('.cleanup-paper')
if (!(await handsSwitch.isChecked())) throw new Error('Reopened project lost splitHands=true')
if (!(await cleanupSwitch.isChecked())) throw new Error('Reopened project lost cleanup.enabled=true')
const reopenedSnapshot = await latestProjectSnapshot(page)
if (reopenedSnapshot.cleanupOptions?.handSplit?.beamWidth !== 24 || reopenedSnapshot.cleanupOptions?.handSplit?.maxFingers !== 1 || reopenedSnapshot.cleanupOptions?.handSplit?.hardSpan !== 48) throw new Error('Reopened project lost custom algorithm options')
assertHandSplitSnapshot(reopenedSnapshot, 'reopened project', true)

// Export `.pianobell.zip` and import it back: the new project must recover splitHands and raw DuET input.
await page.locator('.floating-mode-tabs button', { hasText: '乐谱' }).click()
await page.waitForSelector('.score-sheet')
const bundleDownloadPromise = page.waitForEvent('download')
await page.getByRole('button', { name: '导出项目包（含源文件）' }).click()
const bundleDownload = await bundleDownloadPromise
const bundlePath = await bundleDownload.path()
if (!bundlePath) throw new Error('Project bundle download has no path')
await page.locator('.floating-mode-tabs button', { hasText: '输入' }).click()
const bundleInput = page.locator('input[type=file][accept*=".zip"]').first()
await bundleInput.waitFor({ state: 'attached' })
const preImportSnapshot = await latestProjectSnapshot(page)
await bundleInput.setInputFiles(bundlePath)
await page.waitForSelector('.score-sheet', { timeout: 15000 })
await page.locator('.floating-mode-tabs button', { hasText: '整理' }).click()
await page.waitForSelector('.cleanup-paper')
if (!(await handsSwitch.isChecked())) throw new Error('Imported project bundle lost splitHands=true')
if (!(await cleanupSwitch.isChecked())) throw new Error('Imported project bundle lost cleanup.enabled=true')
await page.waitForTimeout(650)
const importedSnapshot = await latestProjectSnapshot(page)
if (importedSnapshot.cleanupOptions?.handSplit?.beamWidth !== 24 || importedSnapshot.cleanupOptions?.handSplit?.maxFingers !== 1 || importedSnapshot.cleanupOptions?.handSplit?.hardSpan !== 48) throw new Error('Imported project bundle lost custom algorithm options')
assertHandSplitSnapshot(importedSnapshot, 'imported project bundle', true)
if (importedSnapshot.id === preImportSnapshot.id) throw new Error('Importing a project bundle did not create a restored project record')

await expandAlgorithm()
// Reset defaults restores every upstream constant without changing either switch.
if (!(await resetAlgorithmButton.isVisible())) throw new Error('Reset-defaults button should be visible after importing the bundle')
await resetAlgorithmButton.click()
await page.waitForTimeout(700)
const resetSnapshot = await latestProjectSnapshot(page)
assertDefaultHandSplitOptions(resetSnapshot.cleanupOptions?.handSplit, 'reset algorithm options')
assertHandSplitSnapshot(resetSnapshot, 'reset algorithm options', true)
if (resetSnapshot.removedUnplayable >= importedSnapshot.removedUnplayable || resetSnapshot.removedUnplayable !== 0) throw new Error(`Resetting shared limits should live-rerun two-hand playable reduction with upstream defaults (expected 0 < ${importedSnapshot.removedUnplayable}, got ${resetSnapshot.removedUnplayable})`)
if (await maxFingersInput.inputValue() !== '5' || await comfortSpanInput.inputValue() !== '12' || await hardSpanInput.inputValue() !== '14') throw new Error('Reset button did not restore always-visible option values')
if (!(await page.locator('.advanced-body').isVisible())) await advancedToggle.click()
await page.waitForSelector('.advanced-body', { state: 'visible' })
if (await beamInput.inputValue() !== '32' || await groupWindowInput.inputValue() !== '0.05') throw new Error('Reset button did not restore advanced option values')
if (!(await handsSwitch.isChecked()) || !(await cleanupSwitch.isChecked())) throw new Error('Reset defaults should not toggle split/cleanup switches')
if (errors.length) { console.error(errors.slice(0, 12).join('\n')); process.exitCode = 1 }
await context.close()
