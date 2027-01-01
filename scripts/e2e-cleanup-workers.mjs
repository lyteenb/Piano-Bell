import { chromium, expect } from '@playwright/test'
import { writeMidi } from '../src/lib/midi.ts'

const browser = await chromium.launch(process.env.PIANO_BELL_BROWSER
  ? { executablePath: process.env.PIANO_BELL_BROWSER } : { channel: 'msedge' })
try {
  const page = await browser.newPage()
  const errors = []
  const workers = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('worker', worker => workers.push(worker.url()))
  await page.addInitScript(() => localStorage.setItem('piano-bell.welcome.v1', '1'))
  await page.goto(process.env.PIANO_BELL_URL || 'http://localhost:3000/')
  const notes = Array.from({ length: 1200 }, (_, i) => ({
    id: String(i), track: 0, channel: 0, pitch: [48, 60, 64, 67][i % 4],
    start: Math.floor(i / 4) * 0.25, end: Math.floor(i / 4) * 0.25 + 0.2, velocity: 80,
  }))
  const tabs = page.locator('.floating-mode-tabs button')
  await page.locator('input[accept^=".mid"]').first().setInputFiles({
    name: 'worker.mid', mimeType: 'audio/midi', buffer: Buffer.from(writeMidi(notes)),
  })
  await page.locator('[role="dialog"] .mantine-Button-root').last().click()
  await expect(tabs.last()).toHaveClass(/active/)
  await expect(page.locator('.waterfall-layout')).toBeVisible()
  await expect(page.getByText('同屏音符时长', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '打开画面设置' }).click()
  await expect(page.locator('.waterfall-inspector.is-open .inspector-card').first()).toBeVisible()
  await page.keyboard.press('Escape')
  await tabs.nth(2).click()
  const split = page.getByLabel('启用手部分配')
  if (!await split.isChecked()) await split.click({ force: true })
  const fold = page.locator('.review-fold summary')
  const advanced = page.locator('.pmc-advanced-shell')
  await expect(advanced).toHaveCount(0)
  await fold.click()
  await expect(advanced).toBeVisible()
  await fold.click()
  await expect(advanced).toBeHidden()
  await expect(advanced).toHaveCount(1)
  await page.getByText('3 手', { exact: true }).click()
  await page.getByText('4 手', { exact: true }).click()
  await expect(tabs.last()).toBeEnabled()
  await expect(page.locator('.pmc-hand-controls input[value="4"]')).toBeChecked()
  await page.getByText('和弦进行', { exact: true }).click()
  await expect(page.getByText(/共识别 .*段和弦/)).toBeVisible({ timeout: 15000 })
  const count = workers.filter(url => url.includes('chords.worker')).length
  await page.getByText('质量诊断', { exact: true }).click()
  await expect(page.locator('.pmc-risk-total')).toBeVisible()
  const issue = page.locator('.pmc-quality-trigger').first()
  if (await issue.count()) {
    await issue.click()
    await expect(page.locator('.pmc-repair-box').first()).toBeVisible()
  }
  expect(workers.some(url => url.includes('quality.worker'))).toBeTruthy()
  await page.getByText('和弦进行', { exact: true }).click()
  await expect(page.getByText(/共识别 .*段和弦/)).toBeVisible()
  expect(workers.filter(url => url.includes('chords.worker')).length).toBe(count)
  expect(workers.some(url => url.includes('cleanup.worker'))).toBeTruthy()
  expect(workers.some(url => url.includes('chords.worker'))).toBeTruthy()
  expect(errors).toEqual([])
  console.log('Rapid cleanup changes and shared chord analysis cache passed')
} finally {
  await browser.close()
}
