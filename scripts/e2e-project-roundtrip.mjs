import { chromium, expect } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'

// All fixtures and browser storage are disposable. No inference or model downloads.
const browser = await chromium.launch(process.env.PIANO_BELL_BROWSER
  ? { executablePath: process.env.PIANO_BELL_BROWSER }
  : { channel: process.env.PIANO_BELL_CHANNEL || 'msedge' })
try {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => localStorage.setItem('piano-bell.welcome.v1', '1'))
  await page.goto(process.env.PIANO_BELL_URL || 'http://localhost:3000/')
  const tabs = page.locator('.floating-mode-tabs button')
  const midi = page.locator('input[accept^=".mid"]').first()
  const submit = page.locator('[role="dialog"] .mantine-Button-root').last()
  const name = 'preview.mid'
  const mimeType = 'audio/midi'
  await midi.setInputFiles({ name, mimeType, buffer: Buffer.from('invalid') })
  await expect(submit).toBeDisabled()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(submit).toHaveCount(0)
  // One sustained note in a type-0 MIDI file.
  const buffer = Buffer.from('4d546864000000060000000101e04d54726b0000000d00903c60bc40803c0000ff2f00', 'hex')
  await midi.setInputFiles({ name, mimeType, buffer })
  await submit.click()
  await expect(tabs.last()).toHaveClass(/active/)
  await tabs.nth(3).click()
  await expect(page.locator('.score-transport')).toBeVisible()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /导出项目包（含源文件）/ }).click(),
  ])
  const archive = await readFile(await download.path())
  const files = unzipSync(archive)
  expect(Buffer.from(files['source.mid'])).toEqual(buffer)
  const manifest = JSON.parse(strFromU8(files['manifest.json']))
  expect(manifest.project.skipDuet).toBe(true)
  await tabs.first().click()
  const upload = bytes => page.locator('input[accept^=".zip"]').first()
    .setInputFiles({ name: 'project.zip', mimeType: 'application/zip', buffer: Buffer.from(bytes) })
  const recent = page.locator('.project-open')
  await expect(recent).toHaveCount(1)
  manifest.project.performanceMidi.notes[0].pitch = 155
  await upload(zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)) }))
  await expect(page.getByText('项目包导入失败', { exact: true })).toBeVisible()
  await expect(recent).toHaveCount(1)
  await upload(archive)
  await expect(page.getByText('项目包已导入', { exact: true })).toBeVisible()
  await expect(tabs.nth(3)).toHaveClass(/active/)
  await tabs.first().click()
  await expect(recent).toHaveCount(2)
  await recent.first().click()
  await expect(tabs.nth(3)).toHaveClass(/active/)
  await tabs.first().click()
  // A request success is not a transaction commit. Force an abort at that boundary.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args)
      if (this.name === 'media') {
        IDBObjectStore.prototype.put = put
        request.addEventListener('success', () => this.transaction.abort())
      }
      return request
    }
  })
  await upload(archive)
  await expect(page.getByText('本机保存失败', { exact: true })).toBeVisible()
  await expect(page.locator('.score-transport')).toBeVisible()
  await page.reload()
  await tabs.first().click()
  await expect(recent).toHaveCount(2)
  // Old project without key signatures and a long synthetic score of repeated notes.
  manifest.project.performanceMidi.notes[0].pitch = 60
  delete manifest.project.performanceMidi.keySignatures
  manifest.project.skipDuet = false
  manifest.project.duet = {
    review: [], records: [], frames: [], report: {},
    sync: { points: [], duration: 2400, scoreDurationQuarters: 4800, bpm: 120 },
  }
  const measures = Array.from({ length: 1200 }, (_, i) =>
    '<measure number="' + (i + 1) + '">' +
    (i ? '' : '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>') +
    '<note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure>').join('')
  const xml = '<score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">' + measures + '</part></score-partwise>'
  await upload(zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(manifest)), 'score.musicxml': strToU8(xml) }))
  await expect(page.locator('.score-view-page .vf-measure').first()).toBeVisible({ timeout: 20000 })
  const groups = page.locator('.score-view-page .vf-measure')
  await expect(page.locator('.score-page-indicator')).toContainText('第 1 /')
  console.log('Grouped measures', await groups.count(), await page.locator('.score-page-indicator').innerText())
  await expect(groups.last()).toBeHidden()
  await page.locator('.score-pager-row button.score-page-pill').last().click()
  await expect(groups.last()).toBeVisible()
  await expect(groups.first()).toBeHidden()
  expect(errors).toEqual([])
  console.log('Invalid MIDI, damaged project, ZIP round trip, reopen and aborted save passed')
} finally {
  await browser.close()
}
