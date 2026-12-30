import { chromium, expect } from '@playwright/test'

// Production preview only. All caches live in a disposable browser context.
const browser = await chromium.launch(process.env.PIANO_BELL_BROWSER
  ? { executablePath: process.env.PIANO_BELL_BROWSER } : { channel: 'msedge' })
try {
  const context = await browser.newContext()
  const page = await context.newPage()
  const home = process.env.PIANO_BELL_URL || 'http://localhost:3001/'
  await page.goto(new URL('/icon.svg', home).href)
  const names = ['piano-bell-models-v2', 'piano-bell-piano-samples-v3', 'piano-bell-shell-v1']
  await page.evaluate(async names => {
    for (const name of names) await (await caches.open(name)).put('/marker', new Response('safe'))
  }, names)
  const urls = []
  page.on('request', req => urls.push(req.url()))
  await page.goto(home)
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  await expect(page.getByRole('button', { name: '打开模型设置', exact: true })).toBeVisible()
  const retained = await page.evaluate(async names => Promise.all(names.map(async name =>
    !!await caches.match('/marker', { cacheName: name }))), names)
  expect(retained).toEqual([true, true, false])
  await page.waitForTimeout(1800)
  expect(urls.filter(url => /ReviewStage-|WaterfallStage-|ScoreView-|opensheetmusicdisplay/.test(url))).toEqual([])
  await context.setOffline(true)
  await page.goto(home)
  await page.getByRole('button', { name: '打开模型设置', exact: true }).click()
  await expect(page.locator('.mantine-Drawer-content')).toBeVisible()
  console.log('First offline reload, no idle stage downloads, previous model and sample caches preserved')
} finally {
  await browser.close()
}
