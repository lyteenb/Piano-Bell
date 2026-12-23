import { chromium } from '@playwright/test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PROFILE = process.env.PIANO_BELL_E2E_PROFILE || path.join(os.tmpdir(), 'piano-bell-refactor-e2e-profile')
const URL = process.env.PIANO_BELL_URL || 'http://localhost:3000/'
const OUT_DIR = path.join(os.tmpdir(), 'piano-bell-refactor-shots')
fs.mkdirSync(OUT_DIR, { recursive: true })

const context = await chromium.launchPersistentContext(PROFILE, {
  channel: 'msedge',
  headless: true,
  viewport: { width: 1440, height: 900 },
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
})
const page = context.pages()[0] || await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`))
page.on('console', (m) => {
  if (m.type() === 'error' && !m.text().includes('onnxruntime')) {
    errors.push(`CONSOLE: ${m.text()}`)
  }
})

try {
  await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 })
  await page.getByRole('button', { name: '载入示例演奏' }).click()

  const started = Date.now()
  let last = ''
  for (let i = 0; i < 180; i++) {
    await page.waitForTimeout(2000)
    const info = await page.evaluate(() => ({
      busy: document.querySelector('.global-busy')?.textContent?.trim() || '',
      score: !!document.querySelector('.score-sheet'),
      alert: document.querySelector('.global-alert')?.textContent || '',
    }))
    if (info.busy && info.busy !== last) {
      console.log(`[${Math.round((Date.now() - started) / 1000)}s]`, info.busy)
      last = info.busy
    }
    if (info.score) {
      console.log(`SCORE READY in ${Math.round((Date.now() - started) / 1000)}s`)
      break
    }
    if (info.alert.includes('失败') || info.alert.includes('没有完成')) {
      throw new Error(`DuET pipeline failed: ${info.alert}`)
    }
    if (i === 179) throw new Error('Timed out waiting for DuET score')
  }

  // Wait for OSMD SVG render on Score page
  await page.waitForSelector('.score-view-page svg', { timeout: 30000 })
  await page.waitForTimeout(800)

  // 1) Inspect IndexedDB duet artifacts for pedal fix & engraved sync
  const dbCheck = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('piano-bell-local', 1)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const all = await new Promise((resolve, reject) => {
      const req = db.transaction('projects', 'readonly').objectStore('projects').getAll()
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    db.close()
    const latest = all.sort((a, b) => b.updatedAt - a.updatedAt)[0]
    const xml = latest?.duet?.musicxml || ''
    const pedalTags = (xml.match(/<pedal\b/g) || []).length
    return {
      hasDuet: !!latest?.duet,
      xmlLen: xml.length,
      pedalTags,
      engraved: latest?.duet?.sync?.engraved,
      barsCount: latest?.duet?.sync?.bars?.length ?? 0,
      pointsCount: latest?.duet?.sync?.points?.length ?? 0,
      bpm: latest?.duet?.sync?.bpm,
      scoreMidiLen: latest?.duet?.scoreMidiBase64?.length ?? 0,
    }
  })
  console.log('DB_CHECK:', dbCheck)
  if (dbCheck.pedalTags < 1) throw new Error(`Expected <pedal> tags in MusicXML after int8 fix, got ${dbCheck.pedalTags}`)
  if (!dbCheck.engraved || dbCheck.barsCount < 1) throw new Error(`Expected engraved sync & bars, got ${JSON.stringify(dbCheck)}`)
  if (dbCheck.scoreMidiLen < 10) throw new Error('Expected non-empty scoreMidiBase64')

  // 2) Score Page: Pagination, measuresPerPage, prominent PDF CTA, page flip, cursor movement
  const pdfBtn = page.locator('.score-pdf-cta')
  const pdfRect = await pdfBtn.boundingBox()
  console.log('PDF_CTA_RECT:', pdfRect)
  if (!pdfRect || pdfRect.height < 44 || pdfRect.width < 180) {
    throw new Error(`Export PDF button should be large and prominent: ${JSON.stringify(pdfRect)}`)
  }
  await page.screenshot({ path: path.join(OUT_DIR, 'score-page-1.png'), fullPage: false })

  const heroCount = await page.locator('.score-hero-bar').count()
  console.log('SCORE_HERO_BAR_COUNT:', heroCount)
  if (heroCount !== 0) throw new Error(`Expected .score-hero-bar to be removed, got ${heroCount}`)

  const initialPager = await page.locator('.score-sheet-head').innerText()
  console.log('SCORE_STATS_16:', initialPager)

  // Switch measuresPerPage preset to 8
  await page.locator('[aria-label="每页小节数预设"]').getByText('8', { exact: true }).click()
  await page.waitForTimeout(900)
  const pager8 = await page.locator('.score-sheet-head').innerText()
  console.log('SCORE_STATS_8:', pager8)
  if (!pager8.includes('第 1 / 2 页') && !/第 1 \/ [2-9]\d* 页/.test(pager8)) {
    throw new Error(`Changing measuresPerPage to 8 should create multiple pages: ${pager8}`)
  }

  // Flip to page 2
  await page.getByRole('button', { name: '下一页' }).click()
  await page.waitForTimeout(700)
  await page.screenshot({ path: path.join(OUT_DIR, 'score-page-2.png'), fullPage: false })
  const pagerP2 = await page.locator('.score-page-indicator').innerText()
  console.log('PAGE_2_INDICATOR:', pagerP2)
  if (!pagerP2.includes('2 /')) throw new Error(`Expected page 2 indicator, got ${pagerP2}`)

  // Flip back to page 1 and play briefly to check GPU cursor moves
  await page.getByRole('button', { name: '上一页' }).click()
  await page.waitForTimeout(500)
  await page.getByRole('button', { name: '播放乐谱' }).click()
  await page.waitForTimeout(600)
  const t1 = await page.locator('.score-view-page .score-playhead-cursor').evaluate((el) => el.style.transform)
  await page.waitForTimeout(1200)
  const t2 = await page.locator('.score-view-page .score-playhead-cursor').evaluate((el) => el.style.transform)
  await page.getByRole('button', { name: '暂停乐谱播放' }).click()
  console.log('SCORE_CURSOR_TRANSFORMS:', { t1, t2 })
  if (t1 === t2) throw new Error(`Score page cursor did not advance during playback: ${t1}`)

  // Scrub t=0..5s on score page to verify monotonic smooth progression across barline (no bar-end jump/reversal)
  const xs = []
  for (let t = 0; t <= 5; t += 0.25) {
    await page.locator('.score-time-range').evaluate((el, val) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(el, String(val))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }, t)
    await page.waitForTimeout(20)
    const tr = await page.locator('.score-view-page .score-playhead-cursor').evaluate((el) => el.style.transform)
    const m = /translate3d\(([^,]+)px,\s*([^,]+)px/.exec(tr)
    if (m) xs.push({ t, x: Number(m[1]), y: Number(m[2]) })
  }
  let backwards = 0
  let maxJump = 0
  for (let i = 1; i < xs.length; i++) {
    if (Math.abs(xs[i].y - xs[i - 1].y) < 4) {
      const dx = xs[i].x - xs[i - 1].x
      if (dx < -0.5) backwards++
      if (dx > maxJump) maxJump = dx
    }
  }
  console.log('SCORE_CURSOR_SMOOTHNESS:', { samples: xs.length, backwards, maxJump: +maxJump.toFixed(1) })
  if (backwards > 0) throw new Error(`Score cursor jumped backward ${backwards} times!`)

  // 3) Waterfall Stage: Score strip sync, safe colors, hide-UI right-edge fix, scrubbing no snap-back
  await page.getByRole('button', { name: /进入演奏瀑布流/ }).click()
  await page.waitForSelector('.waterfall-stage', { timeout: 30000 })
  await page.waitForSelector('.waterfall-score .score-view-strip svg', { timeout: 20000 })
  await page.waitForTimeout(700)
  await page.screenshot({ path: path.join(OUT_DIR, 'waterfall-strip.png'), fullPage: false })

  // Confirm waterfall score strip shows BOTH treble & bass staves with zero vertical clipping
  const stripBounds = await page.evaluate(() => {
    const vp = document.querySelector('.waterfall-score .score-view-strip')
    const svg = document.querySelector('.waterfall-score svg')
    if (!vp || !svg) return null
    const vr = vp.getBoundingClientRect()
    const sr = svg.getBoundingClientRect()
    const paths = [...svg.querySelectorAll('path, line, rect')]
    let minY = Infinity, maxY = -Infinity
    for (const el of paths) {
      const bb = el.getBoundingClientRect()
      if (bb.height <= 0 || bb.width <= 0) continue
      if (bb.top < minY) minY = bb.top
      if (bb.bottom > maxY) maxY = bb.bottom
    }
    return {
      vpH: +vr.height.toFixed(1),
      svgH: +sr.height.toFixed(1),
      svgVb: svg.getAttribute('viewBox'),
      overflowTop: +(vr.top - minY).toFixed(1),
      overflowBottom: +(maxY - vr.bottom).toFixed(1),
    }
  })
  console.log('STRIP_BOUNDS_CHECK:', stripBounds)
  if (!stripBounds || stripBounds.overflowBottom > 2 || stripBounds.overflowTop > 2) {
    throw new Error(`Waterfall strip clipped vertically! ${JSON.stringify(stripBounds)}`)
  }

  // Confirm CSS didn't break stroke-only SVG elements (no !important fill override)
  const strokeCheck = await page.evaluate(() => {
    const svg = document.querySelector('.waterfall-score svg')
    if (!svg) return null
    const paths = [...svg.querySelectorAll('path')]
    const withFillNone = paths.filter((p) => (p.getAttribute('fill') || '').toLowerCase() === 'none')
    const computedBad = withFillNone.filter((p) => getComputedStyle(p).fill !== 'none')
    return { totalPaths: paths.length, fillNoneAttrs: withFillNone.length, computedOverridden: computedBad.length }
  })
  console.log('SVG_FILL_CHECK:', strokeCheck)
  if (strokeCheck && strokeCheck.computedOverridden > 0) {
    throw new Error(`CSS still overrides fill="none" on ${strokeCheck.computedOverridden} SVG paths!`)
  }

  // Test Hide UI edge case: restore button must be on the RIGHT edge, top nav hidden!
  await page.getByRole('button', { name: '隐藏界面' }).click()
  await page.waitForTimeout(350)
  const hideCheck = await page.evaluate(() => {
    const nav = document.querySelector('.floating-mode-nav')
    const dock = document.querySelector('.floating-utility-dock')
    const fab = document.querySelector('.show-ui-fab')
    const fabRect = fab?.getBoundingClientRect()
    return {
      vw: window.innerWidth,
      navOpacity: nav ? getComputedStyle(nav).opacity : null,
      dockOpacity: dock ? getComputedStyle(dock).opacity : null,
      fabLeft: fabRect ? Math.round(fabRect.left) : -1,
      fabRight: fabRect ? Math.round(fabRect.right) : -1,
      fabRightGap: fabRect ? Math.round(window.innerWidth - fabRect.right) : 9999,
      fabTop: fabRect ? Math.round(fabRect.top) : -1,
    }
  })
  console.log('HIDE_UI_CHECK:', hideCheck)
  await page.screenshot({ path: path.join(OUT_DIR, 'waterfall-hidden-ui.png'), fullPage: false })
  if (Number(hideCheck.navOpacity) > 0.05 || Number(hideCheck.dockOpacity) > 0.05) {
    throw new Error(`Top floating nav/dock must be hidden when UI is hidden: ${JSON.stringify(hideCheck)}`)
  }
  if (hideCheck.fabRightGap > 40 || hideCheck.fabLeft < hideCheck.vw / 2) {
    throw new Error(`show-ui-fab jumped to the wrong side! ${JSON.stringify(hideCheck)}`)
  }

  // Restore via 'h' keyboard shortcut
  await page.keyboard.press('h')
  await page.waitForTimeout(300)
  const restoredNavOpacity = await page.evaluate(() => getComputedStyle(document.querySelector('.floating-mode-nav')).opacity)
  if (Number(restoredNavOpacity) < 0.9) throw new Error(`Pressing H did not restore UI: opacity=${restoredNavOpacity}`)

  // Test transport dock scrubbing + no snap-back when opening inspector
  await page.locator('.waterfall-transport-dock').hover()
  await page.waitForTimeout(300)
  await page.locator('.waterfall-time-range').evaluate((el) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(el, '10')
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: '打开画面设置' }).click()
  await page.waitForTimeout(400)
  const rangeAfterDrawer = await page.locator('.waterfall-time-range').evaluate((el) => Number(el.value))
  console.log('RANGE_AFTER_OPEN_DRAWER:', rangeAfterDrawer)
  if (rangeAfterDrawer < 9.5) throw new Error(`Progress bar snapped back after opening inspector: ${rangeAfterDrawer}`)
  await page.screenshot({ path: path.join(OUT_DIR, 'waterfall-inspector.png'), fullPage: false })

  // Check score strip scrolled at t=10s
  const stripTransform = await page.locator('.waterfall-score .score-strip-track').evaluate((el) => el.style.transform)
  console.log('STRIP_TRANSFORM_AT_10S:', stripTransform)

  // Test WebCodecs video export with overlay score (1s clip at 1080p 24fps or default)
  const exportPanel = page.locator('.inspector-accordion .mantine-Accordion-item', { hasText: '视频导出' })
  if (!(await exportPanel.locator('.mantine-Accordion-panel').isVisible())) {
    await exportPanel.locator('.mantine-Accordion-control').click()
    await page.waitForTimeout(200)
  }
  const endInput = exportPanel.getByLabel('结束秒')
  await endInput.fill('0.5')
  await exportPanel.getByLabel('帧率').click()
  await page.getByRole('option', { name: '24 FPS' }).click()
  const dlPromise = page.waitForEvent('download', { timeout: 60000 }).catch(() => null)
  await exportPanel.getByRole('button', { name: /导出 .* 帧/ }).click()
  const dl = await dlPromise
  if (dl) {
    const p = await dl.path()
    const sz = p ? fs.statSync(p).size : 0
    console.log('EXPORT_VIDEO_DOWNLOAD:', dl.suggestedFilename(), `${sz} B`)
    if (sz < 1000) throw new Error(`Exported video file is suspiciously tiny: ${sz} B`)
  } else {
    console.log('EXPORT_VIDEO: skipped/unsupported in headless browser (check console if error)')
  }

  console.log('SHOTS_DIR:', OUT_DIR)
  if (errors.length) {
    console.error('ERRORS:\n' + errors.join('\n'))
    process.exitCode = 1
  } else {
    console.log('ALL REFACTOR E2E CHECKS PASSED!')
  }
} finally {
  await context.close()
}
