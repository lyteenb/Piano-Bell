import { chromium, expect } from '@playwright/test'
import { openModelSettings } from './model-setup.mjs'

// Only use disposable browser contexts and the local development model packs.
const browser = await chromium.launch({ channel: process.env.PIANO_BELL_CHANNEL || 'msedge' })
try {
  const page = await browser.newPage()
  const url = process.env.PIANO_BELL_URL || 'http://localhost:3000/'
  const requests = []
  page.on('request', req => {
    if (req.url().includes('/local-models/')) requests.push(req.url())
  })
  await page.goto(url)
  const drawer = await openModelSettings(page)
  const card = name => drawer.locator('[data-pack="' + name + 'Base"]')
  const button = name => page.getByRole('button', { name, exact: true })
  const ready = name => card(name).getByText('已下载', { exact: true })
  await drawer.getByText('自定义模型源', { exact: true }).click()
  for (const name of ['transkun', 'duet', 'piano']) {
    await expect(drawer.locator('#model-source-' + name)).toHaveValue(/^\/local-models\//)
  }
  await drawer.getByText('自定义模型源', { exact: true }).click()
  await expect(card('piano')).toContainText('按需加载')
  await card('transkun').getByText('下载模型', { exact: true }).click()
  await expect(ready('transkun')).toBeVisible({ timeout: 90000 })
  // Keep the last requests pending even when the development disk is very fast.
  let release
  const gate = new Promise(resolve => { release = resolve })
  const sent = []
  const pattern = /\/local-models\/.*duet-.*\.onnx$/
  await page.route(pattern, async route => {
    const req = route.request()
    sent.push([req.url(), req.headers().range])
    if (sent.length > 2) await gate
    await route.continue().catch(() => {})
  })
  await card('duet').getByText('下载模型', { exact: true }).click()
  await expect.poll(async () => requests.filter(x => x.includes('duet-') && x.endsWith('.onnx')).length, { timeout: 30000 }).toBeGreaterThan(2)
  // A request starting does not imply that a resumable chunk has been persisted.
  await page.waitForFunction(async () => {
    const { cacheName } = await import('/src/lib/modelAssets.ts')
    const cache = await caches.open(cacheName('duetBase'))
    return (await cache.keys()).some(k => k.url.includes('duet-') && k.url.includes('.onnx'))
  })
  await button('暂停').click()
  release()
  await page.unroute(pattern)
  await card('duet').getByText('继续下载', { exact: true }).click()
  await expect(ready('duet')).toBeVisible({ timeout: 180000 })
  await button('完整下载').click()
  await expect(ready('piano')).toBeVisible({ timeout: 180000 })
  requests.length = 0
  await page.reload()
  await expect(page.locator('input[type=file][accept^=".wav"]')).toBeEnabled()
  await expect(button('载入示例演奏')).toHaveCount(0)
  await expect(button('打开模型设置')).toHaveCount(0)
  await page.evaluate(async () => {
    const { readAsset, cacheName, cachedAssets } = await import('/src/lib/modelAssets.ts')
    const { getModelSources } = await import('/src/lib/modelSource.ts')
    const { getSmallFile } = await import('/src/lib/modelTransfer.ts')
    for (const [pack, base] of Object.entries(getModelSources())) {
      const assets = await cachedAssets(await caches.open(cacheName(pack)), pack, base)
      if (pack === 'pianoBase') {
        const file = assets[0]
        if (!(await getSmallFile(pack, base, file.file, file.bytes)).fromCache) throw new Error('Piano cache miss')
      } else {
        for (const file of assets) await readAsset(pack, base, file)
      }
    }
  })
  expect(requests).toHaveLength(0)
  await button('模型源设置').click()
  await card('transkun').getByText('删除', { exact: true }).click()
  await button('确认删除').click()
  await expect(card('transkun')).toContainText('未下载')
  await page.keyboard.press('Escape')
  await expect(page.locator('input[type=file][accept^=".wav"]')).toBeDisabled()
  await button('选择音频 / 视频').click()
  await expect(drawer).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expect(button('导入 MIDI')).toBeEnabled()
  await expect(button('载入示例演奏')).toHaveCount(0)
  console.log('Model installation, pause, resume, reuse and removal passed')
} finally {
  await browser.close()
}
