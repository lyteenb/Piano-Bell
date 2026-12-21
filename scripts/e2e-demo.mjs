import { chromium } from '@playwright/test'
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--enable-features=Vulkan'] })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
const page = await context.newPage()
const logs = []
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) logs.push(`[${m.type()}] ${m.text()}`); else if (m.text().includes('DuET') || m.text().includes('Transkun') || m.text().includes('Pyodide') || m.text().includes('GPU')) logs.push(`[${m.type()}] ${m.text()}`) })
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`))
page.on('requestfailed', (r) => logs.push(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`))
await page.goto('http://localhost:3000/', { waitUntil: 'networkidle', timeout: 60000 })
console.log('gpu:', await page.evaluate(async () => ({ gpu: !!navigator.gpu, adapter: !!(navigator.gpu && await navigator.gpu.requestAdapter()), isolated: crossOriginIsolated })))
await page.getByRole('button', { name: '载入示例演奏' }).click()
const started = Date.now()
let last = ''
for (let i = 0; i < 96; i++) {
  await page.waitForTimeout(5000)
  const info = await page.evaluate(() => {
    const text = document.body.innerText
    const busy = document.querySelector('.global-busy')?.textContent || ''
    const h1 = document.querySelector('h1')?.textContent || ''
    const alert = document.querySelector('.global-alert')?.textContent || document.querySelector('.mantine-Notification-root')?.textContent || ''
    return { busy, h1, text: text.slice(0, 2500), alert }
  })
  const summary = `${info.busy || info.h1}`
  if (summary !== last) { console.log(`[${Math.round((Date.now()-started)/1000)}s]`, summary); last = summary }
  if (info.busy && i % 3 === 0) console.log(`[${Math.round((Date.now()-started)/1000)}s] busy:`, info.busy)
  if (!info.busy && (info.h1.includes('乐谱') || info.text.includes('MusicXML') || info.alert.includes('失败'))) {
    console.log('DONE h1:', info.h1)
    console.log('ALERT:', info.alert)
    console.log('TEXT:', info.text.slice(0, 1200).replace(/\n+/g, ' | '))
    break
  }
}
console.log('LOGS:\n' + logs.slice(-40).join('\n'))
await page.screenshot({ path: '../smoke-demo.png', fullPage: true })
await browser.close()
