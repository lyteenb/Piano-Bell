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
await page.locator('input[type=file][accept*=".wav"]').first().setInputFiles(wav)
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
  if (info.score) { console.log('AUDIO_PIPELINE_READY', Math.round((Date.now() - started) / 1000), 's'); break }
  if (info.alert.includes('失败') || info.alert.includes('没有完成')) throw new Error(`Audio pipeline failed: ${info.alert}`)
  if (i === 179) throw new Error('Timed out waiting for audio pipeline')
}
console.log('score badges:', await page.locator('.score-sheet-meta .mantine-Badge-label').allTextContents())
const shot = path.join(os.tmpdir(), 'piano-bell-e2e-audio.png'); await page.screenshot({ path: shot, fullPage: true }); console.log('screenshot:', shot)
if (errors.length) { console.error(errors.slice(0, 12).join('\n')); process.exitCode = 1 }
await context.close()
