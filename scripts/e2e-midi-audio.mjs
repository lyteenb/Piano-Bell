import { prepareModels } from './model-setup.mjs'
import { chromium } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const midiFile = process.env.PIANO_BELL_E2E_MIDI || path.join(os.tmpdir(), 'piano-bell-long-3144.mid')
const dryProbeFile = path.join(os.tmpdir(), 'piano-bell-dry-probe.mid')
const pedalProbeFile = path.join(os.tmpdir(), 'piano-bell-pedal-probe.mid')
const url = process.env.PIANO_BELL_URL || 'http://localhost:3000/'

function varLen(value) {
  let v = Math.max(0, Math.round(value)) & 0x0fffffff
  const bytes = [v & 0x7f]
  v >>= 7
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80)
    v >>= 7
  }
  return bytes
}

function writeMidiFile(file, ppq, events, endTick) {
  events.sort((a, b) => a.tick - b.tick || a.kind - b.kind || a.order - b.order)
  const track = []
  const tempo = 500000
  track.push(...varLen(0), 0xff, 0x51, 0x03, (tempo >> 16) & 255, (tempo >> 8) & 255, tempo & 255)
  let previousTick = 0
  for (const event of events) {
    track.push(...varLen(event.tick - previousTick), ...event.bytes)
    previousTick = event.tick
  }
  track.push(...varLen(Math.max(0, endTick - previousTick)), 0xff, 0x2f, 0x00)
  const header = [
    ...Array.from('MThd').map((c) => c.charCodeAt(0)),
    0, 0, 0, 6, 0, 0, 0, 1, (ppq >> 8) & 255, ppq & 255,
  ]
  const trackHeader = [...Array.from('MTrk').map((c) => c.charCodeAt(0)), (track.length >>> 24) & 255, (track.length >>> 16) & 255, (track.length >>> 8) & 255, track.length & 255]
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.from([...header, ...trackHeader, ...track]))
}

function writeLongMidi(file) {
  const ppq = 480
  const ticksPerSecond = ppq * 2
  const events = []
  let order = 0
  // Spread velocities across all 8 @tonejs/piano layers: fast uses 4, high quality uses 8.
  const velocities = [10, 30, 43, 57, 71, 86, 102, 120]
  let noteIndex = 0
  const addNote = (pitch, start, duration) => {
    const velocity = velocities[noteIndex % velocities.length]
    noteIndex += 1
    const on = Math.max(0, Math.round(start * ticksPerSecond))
    const off = Math.max(on + 1, Math.round((start + duration) * ticksPerSecond))
    events.push({ tick: on, kind: 1, order: order++, bytes: [0x90, pitch, velocity] })
    events.push({ tick: off, kind: 0, order: order++, bytes: [0x80, pitch, 0] })
  }
  const addPedal = (time, down) => {
    events.push({ tick: Math.max(0, Math.round(time * ticksPerSecond)), kind: 2, order: order++, bytes: [0xb0, 64, down ? 127 : 0] })
  }
  // 262 bars x 12 notes = 3144 notes; every bar also carries a sustain-pedal phrase.
  for (let bar = 0; bar < 262; bar += 1) {
    const t = bar * 2
    addPedal(t + 0.01, true)
    addPedal(t + 1.95, false)
    addNote(59, t, 0.25)
    addNote(62, t, 0.25)
    addNote(36, t, 2)
    addNote(55, t + 0.25, 0.25)
    addNote(52, t + 0.5, 0.25)
    addNote(59, t + 0.75, 0.5)
    addNote(62, t + 0.75, 0.5)
    addNote(67, t + 0.9, 0.2)
    addNote(55, t + 1.25, 0.5)
    addNote(52, t + 1.5, 0.5)
    addNote(64, t + 1.65, 0.2)
    addNote(55, t + 1.75, 0.25)
  }
  writeMidiFile(file, ppq, events, 262 * 2 * ticksPerSecond)
}

function writePedalProbeMidi(file, withPedal) {
  const ppq = 480
  const ticksPerSecond = ppq * 2
  let order = 0
  const events = []
  if (withPedal) events.push({ tick: 0, kind: -1, order: order++, bytes: [0xb0, 64, 127] })
  events.push({ tick: 0, kind: 1, order: order++, bytes: [0x90, 60, 100] })
  events.push({ tick: Math.round(0.15 * ticksPerSecond), kind: 0, order: order++, bytes: [0x80, 60, 0] })
  if (withPedal) events.push({ tick: Math.round(1.6 * ticksPerSecond), kind: 2, order: order++, bytes: [0xb0, 64, 0] })
  // Keep the song open past the pedal-up so its release tail can be observed.
  writeMidiFile(file, ppq, events, Math.round(2.5 * ticksPerSecond))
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
  const stat = { contexts: 0, closedContexts: 0, oscillators: 0, bufferSources: 0, probe: null, context: null }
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
      for (const value of samples) {
        peak = Math.max(peak, Math.abs(value))
        sum += value * value
      }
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
      stat.context = this
    }
    createOscillator() {
      stat.oscillators += 1
      return super.createOscillator()
    }
    createBufferSource() {
      stat.bufferSources += 1
      return super.createBufferSource()
    }
  }
  const originalClose = OriginalAudioContext.prototype.close
  OriginalAudioContext.prototype.close = function close() {
    stat.closedContexts += 1
    return originalClose.call(this)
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

async function revealWaterfallTransport(page) {
  const dock = page.locator('.waterfall-transport-dock')
  await dock.waitFor({ state: 'visible', timeout: 5000 })
  await dock.hover()
  await page.locator('.waterfall-transport').waitFor({ state: 'visible', timeout: 5000 })
}

async function sampleAudio(page, durationMs = 1200, stepMs = 100) {
  let maxRms = 0
  let maxPeak = 0
  let last = null
  const started = Date.now()
  while (Date.now() - started < durationMs) {
    await page.waitForTimeout(stepMs)
    const meter = await page.evaluate(() => window.__pianoBellAudio.measure())
    if (meter) {
      last = meter
      maxRms = Math.max(maxRms, meter.rms)
      maxPeak = Math.max(maxPeak, meter.peak)
    }
  }
  return { maxRms, maxPeak, last }
}

async function audioStats(page) {
  return page.evaluate(() => ({ ...window.__pianoBellAudio.stat }))
}

async function waitForAudioClock(page, timeoutMs = 4000) {
  const started = Date.now()
  let last = null
  while (Date.now() - started < timeoutMs) {
    last = await page.evaluate(() => window.__pianoBellAudio.measure())
    if (last && last.state === 'running' && last.time > 0.02) return last
    await page.waitForTimeout(50)
  }
  return last
}

async function waitForClock(page, selector, target, timeoutMs = 8000) {
  let value = 0
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    value = parseClock(await page.locator(selector).first().textContent())
    if (value >= target) return value
    await page.waitForTimeout(40)
  }
  return value
}

async function openMidiPreview(page, file) {
  await page.locator('input[type=file][accept*=".mid"]').first().setInputFiles(file)
  await page.locator('.midi-preview-roll').waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(200)
}

async function closeMidiPreview(page) {
  const modal = page.locator('.mantine-Modal-content')
  await modal.getByRole('button', { name: '取消' }).click()
  await modal.waitFor({ state: 'hidden', timeout: 5000 })
  await page.waitForTimeout(150)
}

async function waitForSampleStatus(page, label, timeout = 15000, text = '') {
  const selector = `[aria-label="${label}"]`
  const locator = text ? page.locator(selector, { hasText: text }).first() : page.locator(selector).first()
  await locator.waitFor({ state: 'visible', timeout })
}

function requestedVelocityLayers(urls, startIndex = 0) {
  const layers = new Set()
  for (const url of urls.slice(startIndex)) {
    const match = /\/velocity\/v(\d+)\//.exec(url)
    if (match) layers.add(Number(match[1]))
  }
  return [...layers].sort((a, b) => a - b)
}

writeLongMidi(midiFile)
writePedalProbeMidi(dryProbeFile, false)
writePedalProbeMidi(pedalProbeFile, true)

const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
})
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } })
const errors = []
const requestedSampleUrls = []
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
page.on('console', (message) => {
  if (message.type() === 'error' && !message.text().includes('onnxruntime')) errors.push(`console: ${message.text()}`)
})
await page.addInitScript(installAudioProbe)
// Slow local sample delivery slightly so the loading/progress UI and oscillator fallback are observable.
await page.route('**/local-models/piano/**', async (route) => {
  requestedSampleUrls.push(route.request().url())
  await new Promise((resolve) => setTimeout(resolve, 180))
  await route.continue()
})

await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 })
await prepareModels(page, [])
await openMidiPreview(page, midiFile)
await page.locator('[aria-label="钢琴采样加载状态"]').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
const loadingVisible = await page.locator('[aria-label="钢琴采样加载状态"]').count()
if (!loadingVisible) throw new Error('Salamander sample loading progress was not shown before playback')
const loadingText = await page.locator('[aria-label="钢琴采样加载状态"]').first().innerText()
console.log('sample loading:', loadingText.replace(/\s+/g, ' '))
if (!loadingText.includes('快速 · 8 层')) throw new Error(`Default quality loading text should mention fast 8 layers: ${loadingText}`)
const beforePlay = await audioStats(page)
if (beforePlay.contexts !== 0) throw new Error(`Audio should stay lazy before playback: ${JSON.stringify(beforePlay)}`)

// 1) Playback starts immediately with oscillator fallback, then switches to sampled piano once ready.
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const clockStarted = await waitForAudioClock(page)
if (!clockStarted || !(clockStarted.time > 0.02)) throw new Error(`AudioContext clock did not start: ${JSON.stringify(clockStarted)}`)
const duringLoad = await sampleAudio(page, 500, 100)
const duringLoadStats = await audioStats(page)
console.log('fallback while loading:', { peak: +duringLoad.maxPeak.toFixed(4), oscillators: duringLoadStats.oscillators, samples: duringLoadStats.bufferSources, state: duringLoad.last?.state, audioTime: duringLoad.last?.time, contexts: duringLoadStats.contexts })
if (!(duringLoad.maxPeak > 0.001)) throw new Error('Oscillator fallback did not produce audio while samples were loading')
await waitForSampleStatus(page, '钢琴采样已就绪', 15000, '8 层')
const readyText = await page.locator('[aria-label="钢琴采样已就绪"]').first().innerText()
if (!readyText.includes('8 层')) throw new Error(`Default samples should report 8 layers: ${readyText}`)
const fastLayers = requestedVelocityLayers(requestedSampleUrls)
console.log('fast quality velocity layers:', fastLayers)
if (fastLayers.join(',') !== '1,3,5,7,9,11,13,16') throw new Error(`Fast quality should only load its 8 layers: ${fastLayers.join(',')}`)
const readyStats = await audioStats(page)
if (readyStats.bufferSources < 1) throw new Error('Salamander samples did not start playing after loading')
const sampleWindow = await sampleAudio(page, 700, 100)
const afterSwitchStats = await audioStats(page)
const modalTime = parseClock(await page.locator('.clip-time-readout').textContent())
console.log('sampled modal:', { peak: +sampleWindow.maxPeak.toFixed(4), rms: +sampleWindow.maxRms.toFixed(4), bufferSources: afterSwitchStats.bufferSources, oscillators: afterSwitchStats.oscillators, time: modalTime })
if (!(sampleWindow.maxPeak > 0.004) || !(sampleWindow.maxRms > 0.001)) throw new Error(`Sampled piano produced no measurable audio: ${JSON.stringify(sampleWindow)}`)
if (afterSwitchStats.oscillators > 400) throw new Error(`Oscillator fallback scheduled too many nodes: ${afterSwitchStats.oscillators}`)
if (afterSwitchStats.oscillators - readyStats.oscillators > 100) throw new Error('Oscillators kept being created after sampled piano became ready')
if (!(modalTime > 0.8)) throw new Error(`MIDI preview clock did not advance: ${modalTime}`)

// 1b) Fast 8 layers -> high quality 16 layers while playing: keep sampled audio running during the load,
// then swap at the same position and decode the eight extra high-quality layers.
const modalQuality = page.locator('.mantine-Modal-content [role="radiogroup"][aria-label="钢琴音质"]')
if (!(await modalQuality.isVisible())) throw new Error('MIDI preview modal should expose the piano quality control')
const beforeQualityStats = await audioStats(page)
const beforeQualityTime = parseClock(await page.locator('.clip-time-readout').textContent())
const highPhaseStart = requestedSampleUrls.length
await modalQuality.getByText('高质量 · 16 层', { exact: true }).click()
await page.waitForFunction(() => document.querySelector('[aria-label="钢琴采样加载状态"]')?.textContent?.includes('高质量 · 16 层'), null, { timeout: 5000 })
const highLoadingPeaks = []
let highReady = false
let highReadyClock = beforeQualityTime
const highStart = Date.now()
while (Date.now() - highStart < 30000) {
  await page.waitForTimeout(100)
  const meter = await page.evaluate(() => window.__pianoBellAudio.measure())
  highLoadingPeaks.push(meter.peak)
  const readyNode = page.locator('[aria-label="钢琴采样已就绪"]', { hasText: '16 层' }).first()
  if (await readyNode.count() && await readyNode.isVisible()) {
    highReady = true
    highReadyClock = parseClock(await page.locator('.clip-time-readout').textContent())
    break
  }
}
const highLoadMs = Date.now() - highStart
const afterHighStats = await audioStats(page)
const highLoadMaxPeak = highLoadingPeaks.length ? Math.max(...highLoadingPeaks) : 0
console.log('high quality switch:', {
  ready: highReady,
  loadMs: highLoadMs,
  samples: highLoadingPeaks.length,
  maxPeak: +highLoadMaxPeak.toFixed(4),
  bufferSources: afterHighStats.bufferSources - beforeQualityStats.bufferSources,
  oscillators: afterHighStats.oscillators - beforeQualityStats.oscillators,
  clockBefore: beforeQualityTime,
  clockAfter: highReadyClock,
})
if (!highReady) throw new Error('High quality 16-layer samples did not become ready within 30s')
if (!(highReadyClock >= beforeQualityTime + 0.05)) throw new Error(`Playback did not keep advancing while high quality loaded: ${beforeQualityTime} -> ${highReadyClock}`)
if (afterHighStats.oscillators - beforeQualityStats.oscillators > 0) throw new Error('High quality loading fell back to oscillators instead of keeping sampled audio')
if (afterHighStats.bufferSources - beforeQualityStats.bufferSources < 2) throw new Error('Sampled piano stopped scheduling voices while high quality layers loaded')
if (!(highLoadMaxPeak > 0.003)) throw new Error(`Piano went silent while loading high quality layers: ${highLoadMaxPeak}`)
if (!(await page.getByRole('button', { name: '暂停 MIDI 预览' }).isVisible())) throw new Error('Playback state was not preserved while switching to high quality')
const highLayers = requestedVelocityLayers(requestedSampleUrls, highPhaseStart)
console.log('high quality added velocity layers:', highLayers)
if (highLayers.join(',') !== '2,4,6,8,10,12,14,15') throw new Error(`High quality should add exactly the 8 extra layers: ${highLayers.join(',')}`)
const highSampleWindow = await sampleAudio(page, 700, 100)
console.log('sampled modal high quality:', { peak: +highSampleWindow.maxPeak.toFixed(4), rms: +highSampleWindow.maxRms.toFixed(4) })
if (!(highSampleWindow.maxPeak > 0.004) || !(highSampleWindow.maxRms > 0.001)) throw new Error(`High quality sampled piano produced no measurable audio: ${JSON.stringify(highSampleWindow)}`)

// 2) Pause must silence voices; resuming continues on the sampled piano.
await page.getByRole('button', { name: '暂停 MIDI 预览' }).click()
await page.waitForTimeout(350)
const paused = await sampleAudio(page, 300, 100)
if (paused.maxPeak > 0.0015) throw new Error(`MIDI preview voices kept sounding while paused: ${paused.maxPeak}`)
const beforeResume = await audioStats(page)
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const modalResume = await sampleAudio(page, 1100, 100)
const afterResume = await audioStats(page)
console.log('modal resume:', { peak: +modalResume.maxPeak.toFixed(4), bufferSources: afterResume.bufferSources - beforeResume.bufferSources, oscillators: afterResume.oscillators })
if (!(modalResume.maxPeak > 0.004)) throw new Error('Sampled piano did not resume with sound')
if (afterResume.bufferSources - beforeResume.bufferSources < 1) throw new Error('Resume did not use sampled piano buffers')

// 3) Seeking into the middle of the 8+ minute file keeps sample playback and bounded look-ahead.
await page.getByRole('button', { name: '暂停 MIDI 预览' }).click()
const roll = await page.locator('.midi-preview-roll').boundingBox()
if (!roll) throw new Error('MIDI preview roll is not visible')
await page.mouse.click(roll.x + roll.width * 0.5, roll.y + roll.height * 0.5)
await page.waitForTimeout(200)
const seekTime = parseClock(await page.locator('.clip-time-readout').textContent())
if (!(seekTime > 200)) throw new Error(`Seeking to the middle failed: ${seekTime}`)
const beforeSeekPlay = await audioStats(page)
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const modalSeek = await sampleAudio(page, 1100, 100)
const afterSeekPlay = await audioStats(page)
console.log('modal seek:', { time: seekTime, peak: +modalSeek.maxPeak.toFixed(4), bufferSources: afterSeekPlay.bufferSources - beforeSeekPlay.bufferSources })
if (!(modalSeek.maxPeak > 0.004)) throw new Error('Sampled piano is silent after seeking')
if (afterSeekPlay.bufferSources - beforeSeekPlay.bufferSources > 800) throw new Error('Seek playback scheduled too many sample voices at once')

// 4) Skip DuET -> waterfall shares the already-decoded sample bank and keeps the bounded scheduler.
await page.getByRole('button', { name: '暂停 MIDI 预览' }).click()
await page.getByRole('switch', { name: '跳过 DuET' }).check({ force: true })
await page.getByRole('button', { name: '解析 MIDI 并进入瀑布流' }).click()
await page.locator('.waterfall-stage').waitFor({ state: 'visible', timeout: 30000 })
await page.waitForTimeout(400)
const afterModal = await audioStats(page)
if (afterModal.closedContexts < 1) throw new Error('MIDI preview AudioContext was not closed after leaving the modal')
// Pure-MIDI skip-DuET path must also produce split playback MIDI while keeping the raw input single-channel.
const midiHands = await page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => { const r = indexedDB.open('piano-bell-local', 1); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
  const all = await new Promise((resolve, reject) => { const r = db.transaction('projects', 'readonly').objectStore('projects').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
  db.close()
  const latest = all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
  const channels = (notes) => [...new Set((notes ?? []).map((note) => note.channel))].sort((a, b) => a - b)
  return latest ? {
    cleanupOptions: latest.cleanupOptions,
    rawChannels: channels(latest.performanceMidi?.notes),
    rawCount: latest.performanceMidi?.notes?.length ?? 0,
    playbackChannels: channels(latest.cleaned?.notes),
    playbackCount: latest.cleaned?.notes?.length ?? 0,
    removed: latest.cleaned ? latest.cleaned.report.inputNotes - latest.cleaned.report.outputNotes : null,
    handSplit: latest.cleaned?.handSplit ?? null,
  } : null
})
console.log('pure MIDI skip-DuET hand split:', midiHands)
if (!midiHands || midiHands.cleanupOptions?.splitHands !== true || midiHands.cleanupOptions?.enabled !== false) throw new Error(`Pure MIDI options were not defaulted: ${JSON.stringify(midiHands?.cleanupOptions)}`)
if (midiHands.cleanupOptions?.handSplit?.beamWidth !== 32 || midiHands.cleanupOptions?.handSplit?.maxFingers !== 5 || midiHands.cleanupOptions?.handSplit?.hardSpan !== 14) throw new Error(`Pure MIDI project lost default algorithm options: ${JSON.stringify(midiHands.cleanupOptions?.handSplit)}`)
if (midiHands.rawCount !== 3144 || JSON.stringify(midiHands.rawChannels) !== '[0]') throw new Error(`Pure MIDI raw performance was mutated: ${JSON.stringify(midiHands)}`)
if (midiHands.playbackCount !== 3144 || midiHands.removed !== 0) throw new Error('Default split-only playback should not remove pure MIDI notes')
if (midiHands.playbackChannels.length !== 2 || !midiHands.playbackChannels.includes(0) || !midiHands.playbackChannels.includes(2)) throw new Error(`Pure MIDI waterfall is missing hand channels: ${JSON.stringify(midiHands.playbackChannels)}`)
if (!midiHands.handSplit || midiHands.handSplit.left + midiHands.handSplit.right !== 3144) throw new Error(`Pure MIDI hand split stats mismatch: ${JSON.stringify(midiHands.handSplit)}`)
await page.evaluate(() => window.__pianoBellAudio.reset())
await page.waitForTimeout(200)
await revealWaterfallTransport(page)
await page.locator('.waterfall-transport button').first().click()
const waterfall = await sampleAudio(page, 1300, 100)
const waterfallStats = await audioStats(page)
const waterfallTime = parseClock(await page.locator('.waterfall-transport .time-label').first().textContent())
console.log('waterfall:', { peak: +waterfall.maxPeak.toFixed(4), rms: +waterfall.maxRms.toFixed(4), bufferSources: waterfallStats.bufferSources, oscillators: waterfallStats.oscillators, time: waterfallTime })
if (!(waterfall.maxPeak > 0.004) || !(waterfall.maxRms > 0.001)) throw new Error(`Waterfall sampled playback produced no measurable audio: ${JSON.stringify(waterfall)}`)
if (waterfallStats.bufferSources < 4) throw new Error(`Waterfall did not schedule sampled piano voices: ${waterfallStats.bufferSources}`)
if (waterfallStats.oscillators > 100) throw new Error(`Waterfall fell back to oscillators instead of using ready samples: ${waterfallStats.oscillators}`)
if (!(waterfallTime > 0.6)) throw new Error(`Waterfall clock did not advance: ${waterfallTime}`)
// Long 3144-note waterfall with particles enabled must stay smooth (no old per-particle shadow/filter bottleneck).
await page.getByRole('button', { name: '打开画面设置' }).click()
await page.locator('.waterfall-inspector.is-open').waitFor({ state: 'visible', timeout: 5000 })
const glowControl = page.locator('.waterfall-inspector .mantine-Accordion-control', { hasText: 'HDR 发光与粒子' })
if ((await glowControl.getAttribute('aria-expanded')) !== 'true') {
  await glowControl.click()
  await page.waitForTimeout(250)
}
const particlesSwitch = page.getByRole('switch', { name: '启用粒子 / 流线' })
if (!(await particlesSwitch.isChecked())) {
  await page.locator('.waterfall-inspector label', { hasText: '启用粒子 / 流线' }).click()
  for (let attempt = 0; attempt < 20 && !(await particlesSwitch.isChecked()); attempt += 1) await page.waitForTimeout(50)
}
if (!(await particlesSwitch.isChecked())) throw new Error('Particle switch did not enable before the performance run')
await page.getByRole('button', { name: '关闭画面设置' }).click()
await page.locator('.waterfall-inspector.is-open').waitFor({ state: 'hidden', timeout: 5000 })
await revealWaterfallTransport(page)
await page.locator('.waterfall-transport button[aria-label="回到开头"]').click()
await page.waitForTimeout(350)
const waterfallPerf = await page.evaluate(async () => {
  const intervals = []
  let longMs = 0
  const observer = new PerformanceObserver((list) => { for (const entry of list.getEntries()) longMs += entry.duration })
  try { observer.observe({ entryTypes: ['longtask'] }) } catch { /* unsupported */ }
  const start = performance.now()
  let last = start
  await new Promise((resolve) => {
    const tick = (now) => {
      intervals.push(now - last)
      last = now
      if (now - start < 2000) requestAnimationFrame(tick)
      else resolve()
    }
    requestAnimationFrame(tick)
  })
  observer.disconnect()
  const sorted = intervals.slice(1).sort((a, b) => a - b)
  const avg = sorted.reduce((sum, value) => sum + value, 0) / Math.max(1, sorted.length)
  return { frames: sorted.length, fps: +(1000 / avg).toFixed(1), avgMs: +avg.toFixed(2), p95Ms: +(sorted[Math.floor(sorted.length * 0.95)] ?? 0).toFixed(2), longMs: +longMs.toFixed(0) }
})
console.log('waterfall performance (particles on, 3144 notes):', waterfallPerf)
if (waterfallPerf.avgMs > 40 || waterfallPerf.longMs > 400) throw new Error(`Long MIDI waterfall regressed: ${JSON.stringify(waterfallPerf)}`)

await page.locator('.waterfall-transport input[type=range]').evaluate((element) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(element, '120')
  element.dispatchEvent(new Event('input', { bubbles: true }))
})
await page.waitForTimeout(250)
const waterfallSeekTime = parseClock(await page.locator('.waterfall-transport .time-label').first().textContent())
const beforeSeekStats = await audioStats(page)
const waterfallSeek = await sampleAudio(page, 900, 100)
const afterSeekStats = await audioStats(page)
console.log('waterfall live seek:', { time: waterfallSeekTime, peak: +waterfallSeek.maxPeak.toFixed(4), bufferSources: afterSeekStats.bufferSources - beforeSeekStats.bufferSources })
if (!(waterfallSeekTime > 119)) throw new Error(`Waterfall live seek did not move: ${waterfallSeekTime}`)
if (!(waterfallSeek.maxPeak > 0.004)) throw new Error('Waterfall is silent after seeking while playing')
if (afterSeekStats.bufferSources - beforeSeekStats.bufferSources > 800) throw new Error('Waterfall live seek scheduled too many sample voices')

await revealWaterfallTransport(page)
await page.locator('.waterfall-transport button').first().click()
await page.waitForTimeout(300)
const waterfallPaused = await sampleAudio(page, 300, 100)
if (waterfallPaused.maxPeak > 0.0015) throw new Error(`Waterfall voices kept sounding while paused: ${waterfallPaused.maxPeak}`)
await page.locator('.floating-mode-tabs button', { hasText: '输入' }).click()
await page.waitForTimeout(400)
const afterWaterfall = await audioStats(page)
if (afterWaterfall.closedContexts < 2) throw new Error('Waterfall AudioContext was not closed after leaving the stage')

// 5) CC64 sustain on the sampled piano: dry note vs pedal-held note, seek, and pedal-up release.
await openMidiPreview(page, dryProbeFile)
await waitForSampleStatus(page, '钢琴采样已就绪', 15000, '16 层')
const beforeDry = await audioStats(page)
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const dryTime = await waitForClock(page, '.clip-time-readout', 1.0)
const dryTail = await sampleAudio(page, 250, 50)
const afterDry = await audioStats(page)
console.log('sampled dry tail:', { time: dryTime, peak: +dryTail.maxPeak.toFixed(5), bufferSources: afterDry.bufferSources - beforeDry.bufferSources, oscillators: afterDry.oscillators })
if (!(dryTime >= 0.95)) throw new Error(`Dry probe clock did not advance: ${dryTime}`)
if (afterDry.oscillators > 0) throw new Error('Dry probe did not use the sampled piano')
if (afterDry.bufferSources - beforeDry.bufferSources < 1) throw new Error('Dry probe did not create sampled voices')
if (dryTail.maxPeak > 0.003) throw new Error(`Short note kept ringing loudly without sustain pedal: ${dryTail.maxPeak}`)
await closeMidiPreview(page)

await openMidiPreview(page, pedalProbeFile)
await waitForSampleStatus(page, '钢琴采样已就绪', 15000, '16 层')
const beforePedal = await audioStats(page)
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const pedalHeldTime = await waitForClock(page, '.clip-time-readout', 0.9)
const pedalHeld = await sampleAudio(page, 250, 50)
const afterPedal = await audioStats(page)
console.log('sampled pedal-held note:', { time: pedalHeldTime, peak: +pedalHeld.maxPeak.toFixed(5), bufferSources: afterPedal.bufferSources - beforePedal.bufferSources })
if (afterPedal.oscillators > 0) throw new Error('Sustain pedal probe did not use the sampled piano')
if (!(pedalHeld.maxPeak > 0.006)) throw new Error(`CC64 sustain pedal did not hold the released note: ${pedalHeld.maxPeak}`)
if (pedalHeld.maxPeak < dryTail.maxPeak * 2.5) throw new Error('CC64 pedal did not create a clearly audible sustain difference')

await page.getByRole('button', { name: '暂停 MIDI 预览' }).click()
const probeRoll = await page.locator('.midi-preview-roll').boundingBox()
if (!probeRoll) throw new Error('Pedal probe roll is not visible')
await page.mouse.click(probeRoll.x + probeRoll.width * 0.5, probeRoll.y + probeRoll.height * 0.5)
await page.waitForTimeout(150)
const probeSeekTime = parseClock(await page.locator('.clip-time-readout').textContent())
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const pedalSeek = await sampleAudio(page, 250, 50)
console.log('sampled pedal seek:', { time: probeSeekTime, peak: +pedalSeek.maxPeak.toFixed(5) })
if (!(probeSeekTime > 1.1 && probeSeekTime < 1.4)) throw new Error(`Pedal probe seek landed outside the sustained region: ${probeSeekTime}`)
if (!(pedalSeek.maxPeak > 0.003)) throw new Error('Pedal-sustained note is missing after seeking')

await waitForClock(page, '.clip-time-readout', 2.25)
const afterPedalUpTime = parseClock(await page.locator('.clip-time-readout').textContent())
const pedalReleased = await sampleAudio(page, 200, 50)
console.log('sampled after pedal-up:', { time: afterPedalUpTime, peak: +pedalReleased.maxPeak.toFixed(5) })
if (!(afterPedalUpTime >= 2.2 && afterPedalUpTime <= 2.5)) throw new Error(`Pedal probe clock missed the release window: ${afterPedalUpTime}`)
if (pedalReleased.maxPeak > 0.002) throw new Error(`Note kept ringing after CC64 pedal-up: ${pedalReleased.maxPeak}`)
await closeMidiPreview(page)

if (errors.length) throw new Error(errors.slice(0, 8).join('\n'))

// 6) If Salamander samples cannot be fetched, the MIDI preview must still play with the oscillator fallback.
const fallbackContext = await browser.newContext({ viewport: { width: 1500, height: 1000 } })
const fallbackPage = await fallbackContext.newPage()
const fallbackErrors = []
fallbackPage.on('pageerror', (error) => fallbackErrors.push(`pageerror: ${error.message}`))
await fallbackPage.addInitScript(installAudioProbe)
await fallbackPage.route('**/local-models/piano/**', (route) => route.abort())
await fallbackPage.route('**/hf-mirror.com/ioprlef/Piano-Bell-Salamander-Piano/**', (route) => route.abort())
await fallbackPage.goto(url, { waitUntil: 'networkidle', timeout: 60000 })
await prepareModels(fallbackPage, [])
await openMidiPreview(fallbackPage, dryProbeFile)
await waitForSampleStatus(fallbackPage, '钢琴采样加载失败', 15000)
await fallbackPage.getByRole('button', { name: '播放 MIDI 预览' }).click()
const fallbackAudio = await sampleAudio(fallbackPage, 700, 100)
const fallbackStats = await audioStats(fallbackPage)
console.log('sample failure fallback:', { peak: +fallbackAudio.maxPeak.toFixed(4), oscillators: fallbackStats.oscillators, bufferSources: fallbackStats.bufferSources })
if (!(fallbackAudio.maxPeak > 0.002)) throw new Error('Oscillator fallback was silent when samples failed')
if (fallbackStats.oscillators < 1) throw new Error('Oscillator fallback did not create oscillator voices')
if (fallbackStats.bufferSources !== 0) throw new Error('Sample buffers were created despite failed sample loading')
if (fallbackErrors.length) throw new Error(fallbackErrors.slice(0, 8).join('\n'))
await fallbackContext.close()

// 7) A stale cached v1 manifest (e.g. left in Cache Storage after an upgrade) must self-heal:
// the loader rejects an outdated schema and replaces the cached copy, so high quality still loads.
const staleContext = await browser.newContext({ viewport: { width: 1500, height: 1000 } })
const stalePage = await staleContext.newPage()
const staleErrors = []
stalePage.on('pageerror', (error) => staleErrors.push(`pageerror: ${error.message}`))
stalePage.on('console', (message) => {
  if (message.type() === 'error' && !message.text().includes('onnxruntime')) staleErrors.push(`console: ${message.text()}`)
})
await stalePage.addInitScript(installAudioProbe)
await stalePage.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
await prepareModels(stalePage, [])
await stalePage.evaluate(async () => {
  const cache = await caches.open('piano-bell-piano-samples-v3')
  const staleManifest = {
    format: 'piano-bell-salamander-v1',
    schemaVersion: 1,
    instrument: 'Salamander Grand Piano V3',
    velocity: { 1: { 60: { file: 'velocity/v1/C4.ogg', bytes: 1 } } },
    release: {}, pedals: {}, harmonics: {},
  }
  await cache.put(new URL('/local-models/piano/manifest.json', location.href).href, new Response(JSON.stringify(staleManifest), { headers: { 'Content-Type': 'application/json' } }))
})
await stalePage.reload({ waitUntil: 'networkidle', timeout: 60000 })
await openMidiPreview(stalePage, dryProbeFile)
await waitForSampleStatus(stalePage, '钢琴采样已就绪', 15000, '8 层')
const staleQuality = stalePage.locator('.mantine-Modal-content [role="radiogroup"][aria-label="钢琴音质"]')
await staleQuality.getByText('高质量 · 16 层', { exact: true }).click()
await waitForSampleStatus(stalePage, '钢琴采样已就绪', 15000, '16 层')
const cachedManifest = await stalePage.evaluate(async () => {
  const cache = await caches.open('piano-bell-piano-samples-v3')
  const res = await cache.match(new URL('/local-models/piano/manifest.json', location.href).href)
  return res ? await res.json() : null
})
const staleErrorCount = await stalePage.locator('[aria-label="钢琴采样加载失败"]').count()
console.log('stale manifest recovery:', { cachedFormat: cachedManifest?.format, errorCount: staleErrorCount })
if (cachedManifest?.format !== 'piano-bell-salamander-v3') throw new Error(`Stale cached manifest was not replaced: ${cachedManifest?.format}`)
if (staleErrorCount !== 0) throw new Error('Stale manifest unexpectedly surfaced a loading failure')
await stalePage.getByRole('button', { name: '播放 MIDI 预览' }).click()
const staleAudio = await sampleAudio(stalePage, 900, 100)
if (!(staleAudio.maxPeak > 0.002)) throw new Error(`High quality after stale manifest recovery produced no audio: ${staleAudio.maxPeak}`)
if (staleErrors.length) throw new Error(staleErrors.slice(0, 8).join('\n'))
await staleContext.close()

console.log('Salamander sampled piano + long MIDI + CC64 + fallback + stale manifest recovery: ok')
await browser.close()
