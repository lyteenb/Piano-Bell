// Browser tests use the same entry points and cached files as a first-time visitor.
export async function openModelSettings(page) {
  const welcome = page.getByRole('button', { name: '打开模型设置', exact: true })
  const drawer = page.locator('.mantine-Drawer-content')
  const first = await page.evaluate(() => !localStorage.getItem('piano-bell.welcome.v1'))
  if (first) {
    await welcome.waitFor()
    await page.keyboard.press('Escape')
    await page.mouse.click(2, 2)
    await checkCapabilities(page.locator('.mantine-Modal-content'))
    await welcome.click()
  } else {
    await page.getByRole('button', { name: '模型源设置', exact: true }).click()
  }
  await drawer.waitFor()
  await welcome.waitFor({ state: 'hidden' })
  await checkCapabilities(drawer)
  return drawer
}

async function checkCapabilities(panel) {
  const toggle = panel.getByRole('button', { name: /浏览器功能支持/ })
  if (await toggle.getAttribute('aria-expanded') !== 'false') throw new Error('Capabilities should start collapsed')
  await toggle.click()
  await panel.getByText('可用存储空间', { exact: true }).waitFor()
  const content = await panel.innerText()
  for (const key of ['WASM SIMD', 'Web Audio', 'WebCodecs', '安全上下文', 'Cache Storage', 'IndexedDB', '可用存储空间']) {
    if (!content.includes(key)) throw new Error('Missing capability ' + key)
  }
  await toggle.click()
}

export async function prepareModels(page, required = []) {
  const drawer = await openModelSettings(page)
  for (const pack of required) {
    const card = drawer.locator('[data-pack="' + pack + '"]')
    const ready = card.getByText('已下载', { exact: true })
    if (!await ready.isVisible()) {
      await card.getByRole('button', { name: /下载模型|继续下载|完整下载/ }).click()
      await ready.waitFor({ timeout: 180000 })
    }
  }
  await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'hidden' })
}

// Exercise the regular MIDI importer with the existing test fixture.
export async function importScoreFixture(page) {
  const bytes = await page.evaluate(async () => {
    const { createDemoPerformance } = await import('/src/lib/demo.ts')
    const { writeMidi } = await import('/src/lib/midi.ts')
    const fixture = createDemoPerformance()
    return Array.from(writeMidi(fixture.notes, { pedal: fixture.pedal }))
  })
  await page.locator('input[type=file][accept*=".mid"]').first().setInputFiles({
    name: 'score-fixture.mid', mimeType: 'audio/midi', buffer: Buffer.from(bytes),
  })
  await page.getByRole('button', { name: '解析 MIDI 并生成乐谱' }).click()
}
