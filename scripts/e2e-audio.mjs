import { chromium } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function makeTestWav(file) {
  const sr = 44100, duration = 7
  const total = Math.round(sr * duration)
  const samples = new Float32Array(total)
  const notes = [[60,0,0.8],[64,0.1,0.9],[67,0.2,1],[72,0.3,1.2],[67,1.2,0.8],[64,1.4,0.9],[60,1.6,1.2],[57,2.4,0.8],[60,2.6,0.9],[64,2.8,1.2],[67,3.2,0.8],[72,3.6,1.2],[60,4.6,1],[64,4.8,1],[67,5,1.2]]
  for (const [midi, start, length] of notes) {
    const f = 440 * 2 ** ((midi - 69) / 12), i0 = Math.round(start * sr), n = Math.round(length * sr)
    for (let i = 0; i < n && i0 + i < total; i++) {
      const t = i / sr, env = Math.min(1, t / 0.012) * Math.exp(-2.8 * t) * (1 - Math.exp(-Math.min(t, length) * 8))
      samples[i0 + i] += 0.22 * env * (Math.sin(2 * Math.PI * f * t) + 0.35 * Math.sin(4 * Math.PI * f * t) + 0.16 * Math.sin(6 * Math.PI * f * t))
    }
  }
  const buffer = Buffer.alloc(44 + total * 2)
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + total * 2, 4); buffer.write('WAVE', 8); buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(sr, 24)
  buffer.writeUInt32LE(sr * 2, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(total * 2, 40)
  for (let i = 0; i < total; i++) buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2)
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buffer)
}

const wav = process.env.PIANO_BELL_E2E_WAV || path.join(os.tmpdir(), 'piano-bell-test.wav')
if (!fs.existsSync(wav)) makeTestWav(wav)
const profile = process.env.PIANO_BELL_E2E_PROFILE || path.join(os.tmpdir(), 'piano-bell-e2e-profile')
const url = process.env.PIANO_BELL_URL || 'http://localhost:3000/'
const context = await chromium.launchPersistentContext(profile, {
  channel: 'msedge', headless: true, viewport: { width: 1500, height: 1000 },
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
})
const page = context.pages()[0] || await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('onnxruntime') && !m.text().includes('ERR_FILE_NOT_FOUND')) errors.push(m.text()) })
await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 })

// 1) Selecting media must open the clip editor first, without starting processing.
await page.locator('input[type=file][accept*=".wav"]').first().setInputFiles(wav)
await page.locator('.clip-timeline').waitFor({ state: 'visible', timeout: 10000 })
if (await page.locator('.pipe-step').count() !== 0) throw new Error('Processing started before clip confirmation')
await page.locator('.clip-waveform').waitFor({ state: 'visible', timeout: 30000 })
if (await page.locator('.clip-duet-switches .mantine-Switch-root').count() !== 5) throw new Error('DuET readable options should be shown in the modal when not skipping')
await page.getByRole('switch', { name: '跳过 DuET' }).check({ force: true })
if (await page.locator('.clip-duet-switches').count() !== 0) throw new Error('DuET readable options should hide when skipping')
await page.getByRole('switch', { name: '跳过 DuET' }).uncheck({ force: true })
if (await page.locator('.clip-duet-switches').count() !== 1) throw new Error('DuET readable options should return when skip is off')
await page.getByRole('switch', { name: '滑音线' }).uncheck({ force: true })
await page.locator('audio').evaluate((el) => el.readyState >= 1 ? true : new Promise((resolve) => el.addEventListener('loadedmetadata', () => resolve(true), { once: true })))
await page.getByRole('button', { name: '播放选中片段' }).click()
let previewTime = 0
for (let i = 0; i < 20 && previewTime <= 0.05; i++) {
  await page.waitForTimeout(200)
  previewTime = await page.locator('audio').evaluate((el) => el.currentTime)
}
if (!(previewTime > 0.05)) throw new Error(`Clip preview did not play: ${previewTime}`)
await page.getByRole('button', { name: '暂停预览' }).click()
const clipInputs = page.locator('.clip-controls .mantine-NumberInput-input')
await clipInputs.nth(0).fill('0.5'); await clipInputs.nth(0).blur()
await clipInputs.nth(1).fill('5.5'); await clipInputs.nth(1).blur()
if (await clipInputs.nth(0).inputValue() !== '0.5' || await clipInputs.nth(1).inputValue() !== '5.5') throw new Error('Clip range inputs did not update')
const clipShot = path.join(os.tmpdir(), 'piano-bell-e2e-clip.png'); await page.screenshot({ path: clipShot, fullPage: false }); console.log('clip screenshot:', clipShot)
await page.getByRole('button', { name: '开始转写与生成乐谱' }).click()

// 2) Normal DuET pipeline with the trimmed clip.
await page.locator('.pipe-step').first().waitFor({ state: 'visible', timeout: 10000 })
const pipelineStepCount = await page.locator('.pipe-step').count()
if (pipelineStepCount !== 10) throw new Error(`Expected 10 detailed pipeline steps, found ${pipelineStepCount}`)
const dino = page.locator('.offline-game')
await dino.waitFor({ state: 'visible', timeout: 5000 })
const dinoHeight = (await dino.boundingBox())?.height ?? 0
if (dinoHeight < 180) throw new Error(`Offline dino game is too small: ${dinoHeight}px`)
await dino.click()
if (await dino.getAttribute('data-game-state') !== 'running') throw new Error('Offline dino game did not start')
const stepBounds = [3, 14, 17, 39, 48, 51, 60, 76, 94, 100]
const seenSteps = new Set()
const syncMismatches = []
const started = Date.now(); let last = ''
for (let i = 0; i < 180; i++) {
  await page.waitForTimeout(2500)
  const info = await page.evaluate(() => {
    const stepEls = [...document.querySelectorAll('.pipe-step')]
    const activeIdx = stepEls.findIndex((el) => el.classList.contains('active'))
    const progressText = document.querySelector('.pipeline-progress .mono')?.textContent?.trim() || ''
    return {
      busy: document.querySelector('.global-busy')?.textContent || '',
      score: !!document.querySelector('.score-sheet'),
      alert: document.querySelector('.global-alert')?.textContent || document.querySelector('.mantine-Notification-root')?.textContent || '',
      h1: document.querySelector('h1')?.textContent || '',
      pipeline: {
        count: stepEls.length,
        activeIdx,
        activeTitle: stepEls[activeIdx]?.querySelector('strong')?.textContent || '',
        percent: Number.parseInt(progressText, 10),
      },
    }
  })
  if (info.pipeline.count === 10) {
    if (info.pipeline.activeTitle) seenSteps.add(info.pipeline.activeTitle)
    if (info.pipeline.activeIdx >= 0 && Number.isFinite(info.pipeline.percent)) {
      const expectedIdx = stepBounds.findIndex((upper) => info.pipeline.percent < upper)
      if (expectedIdx !== info.pipeline.activeIdx) syncMismatches.push(`${info.pipeline.percent}% -> ${info.pipeline.activeTitle} (expected index ${expectedIdx})`)
    }
  }
  const text = info.busy || info.h1
  if (text !== last) { console.log(`[${Math.round((Date.now() - started) / 1000)}s]`, text); last = text }
  if (info.score) { console.log('AUDIO_PIPELINE_READY', Math.round((Date.now() - started) / 1000), 's'); break }
  if (info.alert.includes('失败') || info.alert.includes('没有完成')) throw new Error(`Audio pipeline failed: ${info.alert}`)
  if (i === 179) throw new Error('Timed out waiting for audio pipeline')
}
console.log('pipeline steps seen:', [...seenSteps])
if (syncMismatches.length) throw new Error(`Pipeline step/progress sync mismatches: ${syncMismatches.slice(0, 5).join('; ')}`)
console.log('score badges:', await page.locator('.score-sheet-meta .mantine-Badge-label').allTextContents())
const savedClip = await page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => { const r = indexedDB.open('piano-bell-local', 1); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
  const all = await new Promise((resolve, reject) => { const r = db.transaction('projects', 'readonly').objectStore('projects').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
  const latest = all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  return latest ? { clipStart: latest.clipStart, clipEnd: latest.clipEnd, skipDuet: latest.skipDuet, duration: latest.duration, autoGliss: latest.duet?.engravingConfig?.auto_gliss } : null
})
if (!savedClip || Math.abs((savedClip.clipStart ?? 0) - 0.5) > 0.05 || Math.abs((savedClip.clipEnd ?? 0) - 5.5) > 0.05) throw new Error(`Trimmed clip was not persisted: ${JSON.stringify(savedClip)}`)
if (savedClip.autoGliss !== false) throw new Error('DuET modality option selected in the modal was not applied')
console.log('saved clip:', savedClip)
const shot = path.join(os.tmpdir(), 'piano-bell-e2e-audio.png'); await page.screenshot({ path: shot, fullPage: true }); console.log('screenshot:', shot)

// 2b) Source audio must keep playing in both 乐谱 and 演奏 after the home -> /studio route transition.
if (!(await page.locator('audio.media-proxy').count())) throw new Error('Score stage did not mount the source audio element')
await page.locator('.score-transport button').first().click()
await page.waitForTimeout(700)
const scoreAudio = await page.locator('audio.media-proxy').evaluate((el) => ({ paused: el.paused, currentTime: el.currentTime, ready: el.readyState, error: el.error?.message ?? null }))
if (scoreAudio.error || scoreAudio.paused || !(scoreAudio.currentTime > 0.05)) throw new Error(`Score source audio did not play: ${JSON.stringify(scoreAudio)}`)
await page.locator('.score-transport button').nth(1).click()
await page.locator('.floating-mode-tabs button', { hasText: '演奏' }).click()
await page.locator('.waterfall-stage').waitFor({ state: 'visible', timeout: 15000 })
await page.waitForTimeout(700)
const waterfallMedia = await page.locator('audio.media-proxy').evaluate((el) => ({ ready: el.readyState, error: el.error?.message ?? null }))
if (waterfallMedia.error || waterfallMedia.ready < 2) throw new Error(`Waterfall source audio broke after route transition: ${JSON.stringify(waterfallMedia)}`)
await page.locator('.waterfall-transport button').first().click()
await page.waitForTimeout(800)
const waterfallAudio = await page.locator('audio.media-proxy').evaluate((el) => ({ paused: el.paused, currentTime: el.currentTime, error: el.error?.message ?? null }))
console.log('external audio parity:', { score: scoreAudio, waterfall: waterfallAudio })
if (waterfallAudio.error || waterfallAudio.paused || !(waterfallAudio.currentTime > 0.05)) throw new Error(`Waterfall source audio did not play after route transition: ${JSON.stringify(waterfallAudio)}`)
await page.locator('.waterfall-transport button').first().click()
// Non-skipped projects keep the DuET readable options visible in Review.
await page.locator('.floating-mode-tabs button', { hasText: '整理' }).click()
await page.waitForSelector('.engrave-paper', { timeout: 10000 })
if (await page.locator('.engrave-paper input[type=checkbox]').count() !== 5) throw new Error('DuET readable options should be shown for non-skipped projects')
if (await page.getByRole('switch', { name: '滑音线' }).isChecked()) throw new Error('Review should retain the modal DuET option setting')

// 3) Skip-DuET pass: go straight to waterfall, disable score and score sync, hide readable options.
await page.locator('.floating-mode-tabs button', { hasText: '输入' }).click()
await page.waitForTimeout(300)
await page.locator('input[type=file][accept*=".wav"]').first().setInputFiles(wav)
await page.locator('.clip-waveform').waitFor({ state: 'visible', timeout: 30000 })
await page.getByRole('switch', { name: '跳过 DuET' }).check({ force: true })
if (await page.locator('.clip-duet-switches').count() !== 0) throw new Error('DuET readable options should be hidden before skipping')
await page.getByRole('button', { name: '开始转写并进入瀑布流' }).click()
await page.locator('.waterfall-stage').waitFor({ state: 'visible', timeout: 60000 })
await page.waitForTimeout(500)
const skipState = await page.evaluate(() => {
  const scoreTab = [...document.querySelectorAll('.floating-mode-tabs button')].find((b) => b.textContent?.includes('乐谱'))
  const syncControl = [...document.querySelectorAll('.waterfall-inspector .mantine-Accordion-control')].find((b) => b.textContent?.includes('曲谱同步'))
  return {
    appClass: document.querySelector('.piano-app')?.className,
    scoreTabDisabled: scoreTab ? scoreTab.disabled : null,
    syncText: syncControl?.textContent?.trim(),
    syncDisabled: syncControl ? syncControl.disabled : null,
    hasScoreOverlay: !!document.querySelector('.waterfall-score'),
  }
})
console.log('skip state:', skipState)
if (!skipState.appClass?.includes('mode-perform')) throw new Error('Skip-DuET pipeline did not enter waterfall mode')
if (!skipState.scoreTabDisabled) throw new Error('Score tab should be disabled after skipping DuET')
if (!skipState.syncDisabled || !skipState.syncText?.includes('需 DuET')) throw new Error('Score sync section should be disabled after skipping DuET')
if (skipState.hasScoreOverlay) throw new Error('Score overlay should be absent after skipping DuET')
const skipShot = path.join(os.tmpdir(), 'piano-bell-e2e-skip.png'); await page.screenshot({ path: skipShot, fullPage: false }); console.log('skip screenshot:', skipShot)
await page.locator('.floating-mode-tabs button', { hasText: '整理' }).click()
await page.waitForSelector('.cleanup-paper', { timeout: 10000 })
if (await page.locator('.engrave-paper').count() !== 0) throw new Error('DuET readable options must be hidden when DuET was skipped')
await page.locator('.floating-mode-tabs button', { hasText: '转写' }).click()
await page.waitForSelector('.pipeline-panel', { timeout: 10000 })
const skippedSteps = await page.locator('.pipe-step.skipped').count()
if (skippedSteps !== 4) throw new Error(`Expected 4 skipped DuET steps, found ${skippedSteps}`)
console.log('skipped pipeline steps:', skippedSteps)

if (errors.length) { console.error(errors.slice(0, 12).join('\n')); process.exitCode = 1 }
await context.close()