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

function parseClock(text) {
  const first = String(text || '').split('/')[0].trim()
  const parts = first.split(':').map((part) => Number(part))
  if (!parts.length || parts.some((part) => !Number.isFinite(part))) return Number.NaN
  return parts.reduce((total, part) => total * 60 + part, 0)
}

function installAudioProbe() {
  const OriginalAudioContext = window.AudioContext
  const originalConnect = AudioNode.prototype.connect
  const stat = { contexts: 0, oscillators: 0, bufferSources: 0, probe: null }
  window.__pianoBellAudio = {
    stat,
    reset() { stat.oscillators = 0; stat.bufferSources = 0 },
    measure() {
      const analyser = stat.probe
      if (!analyser) return { rms: 0, peak: 0, state: 'none', time: 0 }
      const context = analyser.context
      if (context.state === 'closed') return { rms: 0, peak: 0, state: 'closed', time: context.currentTime }
      const samples = new Float32Array(analyser.fftSize)
      analyser.getFloatTimeDomainData(samples)
      let peak = 0
      let sum = 0
      for (const value of samples) { peak = Math.max(peak, Math.abs(value)); sum += value * value }
      return { rms: Math.sqrt(sum / samples.length), peak, state: context.state, time: context.currentTime }
    },
  }
  window.AudioContext = class extends OriginalAudioContext {
    constructor(...args) {
      super(...args)
      stat.contexts += 1
      this.__pianoBellProbe = this.createAnalyser()
      this.__pianoBellProbe.fftSize = 4096
      originalConnect.call(this.__pianoBellProbe, this.destination)
      stat.probe = this.__pianoBellProbe
    }
    createOscillator() { stat.oscillators += 1; return super.createOscillator() }
    createBufferSource() { stat.bufferSources += 1; return super.createBufferSource() }
  }
  AudioNode.prototype.connect = function connect(destination, ...args) {
    if (destination instanceof AudioDestinationNode) {
      const context = this.context
      if (context && context.__pianoBellProbe && this !== context.__pianoBellProbe) {
        return originalConnect.call(this, context.__pianoBellProbe, ...args)
      }
    }
    return originalConnect.call(this, destination, ...args)
  }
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
await page.addInitScript(installAudioProbe)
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

// 2b) Audio source switching: default sampled MIDI synth, per-project shared selection, and seamless live switching.
const scoreSoundCard = page.locator('.score-aside .review-side-card', { hasText: '声音' })
const scoreSource = scoreSoundCard.locator('[role="radiogroup"][aria-label="播放音源"]')
const scoreQuality = scoreSoundCard.locator('[role="radiogroup"][aria-label="钢琴音质"]')
const scoreInputs = await scoreSource.locator('input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
const qualityInputs = await scoreQuality.locator('input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
console.log('score source default:', scoreInputs, 'quality default:', qualityInputs)
if (!scoreInputs.find((item) => item.value === 'synth')?.checked) throw new Error('Default audio source should be MIDI 合成')
if (!scoreInputs.find((item) => item.value === 'original' && !item.disabled)) throw new Error('Audio project should allow 原音频')
if (!qualityInputs.find((item) => item.value === 'fast')?.checked) throw new Error('Default piano quality should be fast 4 layers')
if (!qualityInputs.find((item) => item.value === 'high' && !item.disabled)) throw new Error('High quality 8 layers should be selectable')
await page.waitForFunction(() => document.querySelector('[aria-label="钢琴采样已就绪"]')?.textContent?.includes('4 层'), null, { timeout: 20000 })
await page.evaluate(() => window.__pianoBellAudio.reset())
await page.locator('.score-transport button').first().click()
await page.waitForTimeout(500)
const synthPlay = await page.evaluate(() => ({ stat: { ...window.__pianoBellAudio.stat, probe: undefined }, measure: window.__pianoBellAudio.measure(), audioPaused: document.querySelector('audio.media-proxy')?.paused, clock: document.querySelector('.score-transport .mono')?.textContent }))
console.log('score synth play:', { bufferSources: synthPlay.stat.bufferSources, peak: +synthPlay.measure.peak.toFixed(4), audioPaused: synthPlay.audioPaused })
if (!synthPlay.audioPaused) throw new Error('Default MIDI synth mode should not play original audio')
if (synthPlay.stat.bufferSources < 1) throw new Error('Default MIDI synth mode did not use sampled piano buffers')
if (!(synthPlay.measure.peak > 0.002)) throw new Error(`Default MIDI synth mode produced no audio signal: ${JSON.stringify(synthPlay.measure)}`)
const clockBeforeSwitch = parseClock(synthPlay.clock)

// Switch to high quality 8 layers while playing: keep playing and continue from the same position.
await scoreQuality.getByText('高质量 · 8 层', { exact: true }).click()
await page.waitForFunction(() => document.querySelector('[aria-label="钢琴采样已就绪"]')?.textContent?.includes('8 层'), null, { timeout: 20000 })
await page.waitForTimeout(250)
const highQualityPlay = await page.evaluate(() => ({
  stat: { ...window.__pianoBellAudio.stat, probe: undefined },
  measure: window.__pianoBellAudio.measure(),
  clock: document.querySelector('.score-transport .mono')?.textContent,
  playing: !!document.querySelector('.score-transport button[aria-label="暂停乐谱播放"]'),
}))
console.log('score high quality switch:', { bufferSources: highQualityPlay.stat.bufferSources, peak: +highQualityPlay.measure.peak.toFixed(4), clock: highQualityPlay.clock, playing: highQualityPlay.playing })
if (!highQualityPlay.playing) throw new Error('Playing state was not preserved when switching to high quality')
if (!(parseClock(highQualityPlay.clock) >= clockBeforeSwitch)) throw new Error('Playback position moved backwards when switching quality')
if (highQualityPlay.stat.bufferSources < 1) throw new Error('High quality mode did not use sampled piano buffers')
if (!(highQualityPlay.measure.peak > 0.002)) throw new Error(`High quality mode produced no audio signal: ${JSON.stringify(highQualityPlay.measure)}`)

// Switch to 原音频 while playing: the transport must keep playing from the same position.
await scoreSource.getByText('原音频', { exact: true }).click()
await page.waitForTimeout(350)
const originalPlay = await page.evaluate(() => {
  const el = document.querySelector('audio.media-proxy')
  return {
    audio: el ? { paused: el.paused, currentTime: el.currentTime, ready: el.readyState, error: el.error?.message ?? null } : null,
    clock: document.querySelector('.score-transport .mono')?.textContent,
    playing: !!document.querySelector('.score-transport button[aria-label="暂停乐谱播放"]'),
  }
})
console.log('score switch to original:', { clockBeforeSwitch, ...originalPlay })
if (!originalPlay.audio || originalPlay.audio.paused || originalPlay.audio.error || !(originalPlay.audio.currentTime > 0.05)) throw new Error(`Switching to original audio did not start playback: ${JSON.stringify(originalPlay)}`)
if (!originalPlay.playing) throw new Error('Playing state was not preserved when switching audio source')
if (!(parseClock(originalPlay.clock) >= clockBeforeSwitch)) throw new Error('Playback position moved backwards when switching audio source')
await page.locator('.score-transport button').nth(1).click()

// Navigate to 演奏: the source selection must be shared and 原音频 must play.
await page.locator('.floating-mode-tabs button', { hasText: '演奏' }).click()
await page.locator('.waterfall-stage').waitFor({ state: 'visible', timeout: 15000 })
await page.waitForTimeout(500)
const audioItem = page.locator('.inspector-accordion .mantine-Accordion-item', { hasText: '音频同步与 MIDI 输出' })
const audioPanel = audioItem.locator('.mantine-Accordion-panel')
if (!(await audioPanel.isVisible())) await audioItem.locator('.mantine-Accordion-control').click()
await audioPanel.waitFor({ state: 'visible' })
const waterfallSource = audioItem.locator('[role="radiogroup"][aria-label="播放音源"]')
const waterfallInputs = await waterfallSource.locator('input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
if (!waterfallInputs.find((item) => item.value === 'original')?.checked) throw new Error('Audio source selection was not shared with 演奏')
if (await audioPanel.locator('.inspector-slider', { hasText: '音频偏移' }).count() !== 1) throw new Error('音频偏移 should be visible in 原音频 mode')
if (await audioItem.locator('[role="radiogroup"][aria-label="钢琴音质"]').count() !== 0) throw new Error('钢琴音质 control should be hidden in 原音频 mode')
await page.locator('.waterfall-transport button').first().click()
await page.waitForTimeout(600)
const waterfallOriginal = await page.evaluate(() => {
  const el = document.querySelector('audio.media-proxy')
  return { paused: el?.paused, currentTime: el?.currentTime, error: el?.error?.message ?? null, clock: document.querySelector('.waterfall-transport .time-label')?.textContent }
})
if (waterfallOriginal.error || waterfallOriginal.paused || !(waterfallOriginal.currentTime > 0.05)) throw new Error(`Waterfall original audio did not play: ${JSON.stringify(waterfallOriginal)}`)

// Switch back to sampled MIDI synth while playing: position/state stay, media pauses, offset hides.
await page.evaluate(() => window.__pianoBellAudio.reset())
const beforeSynthSwitchClock = parseClock(await page.locator('.waterfall-transport .time-label').first().textContent())
await waterfallSource.getByText('MIDI 合成', { exact: true }).click()
await page.waitForTimeout(600)
const waterfallQualityInputs = await audioItem.locator('[role="radiogroup"][aria-label="钢琴音质"] input').evaluateAll((els) => els.map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })))
if (!waterfallQualityInputs.find((item) => item.value === 'high')?.checked) throw new Error('Piano quality selection was not shared with 演奏')
const waterfallSynth = await page.evaluate(() => ({
  stat: { ...window.__pianoBellAudio.stat, probe: undefined },
  audioPaused: document.querySelector('audio.media-proxy')?.paused,
  clock: document.querySelector('.waterfall-transport .time-label')?.textContent,
  playing: !!document.querySelector('.waterfall-transport button[aria-label="暂停"]'),
  measure: window.__pianoBellAudio.measure(),
}))
console.log('waterfall switch to synth:', { beforeSynthSwitchClock, bufferSources: waterfallSynth.stat.bufferSources, peak: +waterfallSynth.measure.peak.toFixed(4), playing: waterfallSynth.playing })
if (!waterfallSynth.audioPaused) throw new Error('Original audio kept playing after switching to MIDI 合成')
if (!waterfallSynth.playing) throw new Error('Playing state was not preserved when switching to MIDI 合成 in waterfall')
if (!(parseClock(waterfallSynth.clock) >= beforeSynthSwitchClock)) throw new Error('Playback position moved backwards when switching to MIDI 合成')
if (!(waterfallSynth.stat.bufferSources > 0)) throw new Error('Switching to MIDI 合成 did not start sampled piano playback')
if (!(waterfallSynth.measure.peak > 0.002)) throw new Error(`Switching to MIDI 合成 produced no audio signal: ${JSON.stringify(waterfallSynth.measure)}`)
if (await audioPanel.locator('.inspector-slider', { hasText: '音频偏移' }).count() !== 0) throw new Error('音频偏移 should be hidden in MIDI 合成 mode')
await page.locator('.waterfall-transport button').first().click()

// The project-level choice must be persisted and mirrored to legacy audio.enabled.
await waterfallSource.getByText('原音频', { exact: true }).click()
await page.waitForTimeout(700)
const savedSource = await page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => { const r = indexedDB.open('piano-bell-local', 1); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
  const all = await new Promise((resolve, reject) => { const r = db.transaction('projects', 'readonly').objectStore('projects').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
  const latest = all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  return latest ? { audioSource: latest.audioSource, audioEnabled: latest.visualSettings?.audio?.enabled, pianoQuality: latest.pianoQuality } : null
})
console.log('saved audio source:', savedSource)
if (savedSource?.audioSource !== 'original' || savedSource?.audioEnabled !== true) throw new Error(`Audio source choice was not persisted: ${JSON.stringify(savedSource)}`)
if (savedSource?.pianoQuality !== 'high') throw new Error(`Piano quality choice was not persisted: ${JSON.stringify(savedSource)}`)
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
