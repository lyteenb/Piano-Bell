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
  const addNote = (pitch, start, duration, velocity = 80) => {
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

async function sampleAudio(page, durationMs = 1500, stepMs = 100) {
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

async function waitForClock(page, selector, target, timeoutMs = 6000) {
  let value = 0
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    value = parseClock(await page.locator(selector).first().textContent())
    if (value >= target) return value
    await page.waitForTimeout(40)
  }
  return value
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
page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
page.on('console', (message) => {
  if (message.type() === 'error' && !message.text().includes('onnxruntime')) errors.push(`console: ${message.text()}`)
})

await page.addInitScript(() => {
  const OriginalAudioContext = window.AudioContext
  const originalConnect = AudioNode.prototype.connect
  const stat = { contexts: 0, closedContexts: 0, oscillators: 0, probe: null, context: null }
  window.__pianoBellAudio = {
    stat,
    reset() { stat.oscillators = 0 },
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
})

await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 })
await page.locator('input[type=file][accept*=".mid"]').first().setInputFiles(midiFile)
await page.locator('.midi-preview-roll').waitFor({ state: 'visible', timeout: 30000 })
await page.waitForTimeout(350)
const beforePlay = await audioStats(page)
if (beforePlay.contexts !== 0 || beforePlay.oscillators !== 0) throw new Error(`Audio should stay lazy before playback: ${JSON.stringify(beforePlay)}`)

// 1) MIDI preview modal: start from 0 and verify bounded scheduling + audible output.
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const modalStart = await sampleAudio(page, 1500, 100)
const modalStats = await audioStats(page)
const modalTime = parseClock(await page.locator('.clip-time-readout').textContent())
console.log('modal start:', { peak: +modalStart.maxPeak.toFixed(4), rms: +modalStart.maxRms.toFixed(4), oscillators: modalStats.oscillators, contexts: modalStats.contexts, time: modalTime })
if (!(modalStart.maxPeak > 0.002) || !(modalStart.maxRms > 0.0005)) throw new Error(`MIDI preview produced no measurable audio: ${JSON.stringify(modalStart)}`)
if (modalStats.oscillators < 4 || modalStats.oscillators > 400) throw new Error(`MIDI preview should schedule a small look-ahead window, got ${modalStats.oscillators} oscillators for 3144 notes`)
if (modalStart.last?.state !== 'running') throw new Error(`AudioContext did not run: ${modalStart.last?.state}`)
if (!(modalTime > 0.6)) throw new Error(`MIDI preview clock did not advance: ${modalTime}`)

// 2) Pause must silence voices; resuming must keep working.
await page.getByRole('button', { name: '暂停 MIDI 预览' }).click()
await page.waitForTimeout(250)
const paused = await sampleAudio(page, 300, 100)
if (paused.maxPeak > 0.001) throw new Error(`MIDI preview voices kept sounding while paused: ${paused.maxPeak}`)
const beforeResume = await audioStats(page)
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const modalResume = await sampleAudio(page, 1200, 100)
const afterResume = await audioStats(page)
console.log('modal resume:', { peak: +modalResume.maxPeak.toFixed(4), oscillators: afterResume.oscillators - beforeResume.oscillators })
if (!(modalResume.maxPeak > 0.002)) throw new Error('MIDI preview did not resume with sound')
if (afterResume.oscillators - beforeResume.oscillators > 400) throw new Error('Resume scheduled too many oscillators at once')

// 3) Seeking into the middle of the 6+ minute file must continue scheduling from there.
await page.getByRole('button', { name: '暂停 MIDI 预览' }).click()
const roll = await page.locator('.midi-preview-roll').boundingBox()
if (!roll) throw new Error('MIDI preview roll is not visible')
await page.mouse.click(roll.x + roll.width * 0.5, roll.y + roll.height * 0.5)
await page.waitForTimeout(150)
const seekTime = parseClock(await page.locator('.clip-time-readout').textContent())
if (!(seekTime > 200)) throw new Error(`Seeking to the middle failed: ${seekTime}`)
const beforeSeekPlay = await audioStats(page)
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const modalSeek = await sampleAudio(page, 1200, 100)
const afterSeekPlay = await audioStats(page)
console.log('modal seek:', { time: seekTime, peak: +modalSeek.maxPeak.toFixed(4), oscillators: afterSeekPlay.oscillators - beforeSeekPlay.oscillators })
if (!(modalSeek.maxPeak > 0.002)) throw new Error('MIDI preview is silent after seeking')
if (afterSeekPlay.oscillators - beforeSeekPlay.oscillators > 400) throw new Error('Seek playback scheduled too many oscillators at once')

// 4) Skip DuET -> waterfall must use the same bounded synth and not leak the modal AudioContext.
await page.getByRole('button', { name: '暂停 MIDI 预览' }).click()
await page.getByRole('switch', { name: '跳过 DuET' }).check({ force: true })
await page.getByRole('button', { name: '解析 MIDI 并进入瀑布流' }).click()
await page.locator('.waterfall-stage').waitFor({ state: 'visible', timeout: 30000 })
await page.waitForTimeout(400)
const afterModal = await audioStats(page)
if (afterModal.closedContexts < 1) throw new Error('MIDI preview AudioContext was not closed after leaving the modal')
await page.evaluate(() => window.__pianoBellAudio.reset())
await page.waitForTimeout(250)

await page.locator('.waterfall-transport button').first().click()
const waterfall = await sampleAudio(page, 1500, 100)
const waterfallStats = await audioStats(page)
const waterfallTime = parseClock(await page.locator('.waterfall-transport .time-label').first().textContent())
console.log('waterfall:', { peak: +waterfall.maxPeak.toFixed(4), rms: +waterfall.maxRms.toFixed(4), oscillators: waterfallStats.oscillators, contexts: waterfallStats.contexts, time: waterfallTime })
if (!(waterfall.maxPeak > 0.002) || !(waterfall.maxRms > 0.0005)) throw new Error(`Waterfall playback produced no measurable audio: ${JSON.stringify(waterfall)}`)
if (waterfallStats.oscillators < 4 || waterfallStats.oscillators > 400) throw new Error(`Waterfall should schedule a small look-ahead window, got ${waterfallStats.oscillators} oscillators`)
if (waterfallStats.contexts < 2) throw new Error('Waterfall did not create its own AudioContext')
if (!(waterfallTime > 0.6)) throw new Error(`Waterfall clock did not advance: ${waterfallTime}`)

// Live seek while playing must restart the look-ahead synth at the new position without silence.
await page.locator('.waterfall-transport input[type=range]').evaluate((element) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(element, '120')
  element.dispatchEvent(new Event('input', { bubbles: true }))
})
await page.waitForTimeout(250)
const waterfallSeekTime = parseClock(await page.locator('.waterfall-transport .time-label').first().textContent())
const waterfallSeek = await sampleAudio(page, 900, 100)
console.log('waterfall live seek:', { time: waterfallSeekTime, peak: +waterfallSeek.maxPeak.toFixed(4) })
if (!(waterfallSeekTime > 119)) throw new Error(`Waterfall live seek did not move: ${waterfallSeekTime}`)
if (!(waterfallSeek.maxPeak > 0.002)) throw new Error('Waterfall is silent after seeking while playing')

await page.locator('.waterfall-transport button').first().click()
await page.waitForTimeout(250)
const waterfallPaused = await sampleAudio(page, 300, 100)
if (waterfallPaused.maxPeak > 0.001) throw new Error(`Waterfall voices kept sounding while paused: ${waterfallPaused.maxPeak}`)
await page.locator('.floating-mode-tabs button', { hasText: '输入' }).click()
await page.waitForTimeout(400)
const afterWaterfall = await audioStats(page)
if (afterWaterfall.closedContexts < 2) throw new Error('Waterfall AudioContext was not closed after leaving the stage')

// 5) CC64 sustain pedal: same short note must stay silent without pedal, ring while pedal is down,
//    still sound when seeking into the sustained region, and damp after pedal-up.
async function openMidiPreview(file) {
  await page.locator('input[type=file][accept*=".mid"]').first().setInputFiles(file)
  await page.locator('.midi-preview-roll').waitFor({ state: 'visible', timeout: 15000 })
  await page.waitForTimeout(250)
}
async function closeMidiPreview() {
  const modal = page.locator('.mantine-Modal-content')
  await modal.getByRole('button', { name: '取消' }).click()
  await modal.waitFor({ state: 'hidden', timeout: 5000 })
  await page.waitForTimeout(150)
}

await openMidiPreview(dryProbeFile)
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const dryTime = await waitForClock(page, '.clip-time-readout', 1.0)
const dryTail = await sampleAudio(page, 250, 50)
console.log('dry short note tail:', { time: dryTime, peak: +dryTail.maxPeak.toFixed(5) })
if (!(dryTime >= 0.95)) throw new Error(`Dry probe clock did not advance: ${dryTime}`)
if (dryTail.maxPeak > 0.0008) throw new Error(`Short note kept ringing without sustain pedal: ${dryTail.maxPeak}`)
await closeMidiPreview()

await openMidiPreview(pedalProbeFile)
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const pedalHeldTime = await waitForClock(page, '.clip-time-readout', 0.9)
const pedalHeld = await sampleAudio(page, 250, 50)
console.log('pedal-held short note:', { time: pedalHeldTime, peak: +pedalHeld.maxPeak.toFixed(5) })
if (!(pedalHeld.maxPeak > 0.002)) throw new Error(`CC64 sustain pedal did not hold the released note: ${pedalHeld.maxPeak}`)

// Seeking to 50% of the pedal probe (1.25s) lands after note-off but while the pedal is still down.
await page.getByRole('button', { name: '暂停 MIDI 预览' }).click()
const probeRoll = await page.locator('.midi-preview-roll').boundingBox()
if (!probeRoll) throw new Error('Pedal probe roll is not visible')
await page.mouse.click(probeRoll.x + probeRoll.width * 0.5, probeRoll.y + probeRoll.height * 0.5)
await page.waitForTimeout(150)
const probeSeekTime = parseClock(await page.locator('.clip-time-readout').textContent())
await page.getByRole('button', { name: '播放 MIDI 预览' }).click()
const pedalSeek = await sampleAudio(page, 250, 50)
console.log('pedal seek:', { time: probeSeekTime, peak: +pedalSeek.maxPeak.toFixed(5) })
if (!(probeSeekTime > 1.1 && probeSeekTime < 1.4)) throw new Error(`Pedal probe seek landed outside the sustained region: ${probeSeekTime}`)
if (!(pedalSeek.maxPeak > 0.002)) throw new Error('Pedal-sustained note is missing after seeking')

await waitForClock(page, '.clip-time-readout', 2.25)
const afterPedalUpTime = parseClock(await page.locator('.clip-time-readout').textContent())
const pedalReleased = await sampleAudio(page, 200, 50)
console.log('after pedal-up:', { time: afterPedalUpTime, peak: +pedalReleased.maxPeak.toFixed(5) })
if (!(afterPedalUpTime >= 2.2 && afterPedalUpTime < 2.5)) throw new Error(`Pedal probe clock missed the release window: ${afterPedalUpTime}`)
if (pedalReleased.maxPeak > 0.0008) throw new Error(`Note kept ringing after CC64 pedal-up: ${pedalReleased.maxPeak}`)
await closeMidiPreview()

const finalStats = await audioStats(page)
if (finalStats.closedContexts < 4) throw new Error(`Expected every stage AudioContext to be closed, got ${finalStats.closedContexts}`)
if (errors.length) throw new Error(errors.slice(0, 8).join('\n'))
console.log('long MIDI + CC64 sustain pedal regression: ok')
await browser.close()