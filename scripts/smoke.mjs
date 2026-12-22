import { chromium } from '@playwright/test'
import os from 'node:os'
import path from 'node:path'

const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
const logs = []
page.on('console', (m) => { if (m.type() === 'error') logs.push(`[console:error] ${m.text()}`) })
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`))
await page.goto(process.env.PIANO_BELL_URL || 'http://localhost:3000/', { waitUntil: 'networkidle', timeout: 60000 })
await page.waitForTimeout(800)
console.log('title:', await page.title())
const homeHeading = await page.locator('h1').first().textContent()
const headingAudit = await page.evaluate(() => ({ h1: document.querySelectorAll('h1').length, stageHeaders: document.querySelectorAll('.stage-header').length }))
console.log('home heading:', homeHeading)
if (homeHeading !== '把一段演奏，铺成能看、能听、能改的谱。') throw new Error('The input home page hero title should remain intact')
if (headingAudit.h1 !== 1 || headingAudit.stageHeaders) throw new Error(`Only the home hero should keep a page-level heading: ${JSON.stringify(headingAudit)}`)
console.log('home actions:', await page.locator('.hero-copy .mantine-Button-root').allTextContents())
console.log('webgpu:', await page.evaluate(async () => ({ hasGpu: !!navigator.gpu, adapter: !!(navigator.gpu && await navigator.gpu.requestAdapter()), isolated: crossOriginIsolated })))
const shell = await page.evaluate(() => {
  const nav = document.querySelector('.floating-mode-nav')
  const dock = document.querySelector('.floating-utility-dock')
  const navRect = nav?.getBoundingClientRect()
  const dockRect = dock?.getBoundingClientRect()
  return {
    topbar: !!document.querySelector('.app-topbar'),
    sidebar: !!document.querySelector('.workflow-rail'),
    navPosition: nav ? getComputedStyle(nav).position : null,
    dockPosition: dock ? getComputedStyle(dock).position : null,
    navRight: navRect ? Math.round(navRect.right) : 0,
    dockLeft: dockRect ? Math.round(dockRect.left) : 0,
    dockRightGap: dockRect ? Math.round(window.innerWidth - dockRect.right) : 999,
    modes: [...document.querySelectorAll('.floating-mode-tabs button')].map((button) => button.textContent?.trim()),
    tools: [...document.querySelectorAll('.floating-nav-tool')].map((button) => button.textContent?.trim()),
    capabilityStrip: !!document.querySelector('.capability-strip'),
  }
})
console.log('shell:', shell)
if (shell.topbar || shell.sidebar) throw new Error('Legacy topbar or workflow sidebar is still rendered')
if (shell.navPosition !== 'fixed' || shell.modes.join(',') !== '输入,转写,整理,乐谱,演奏') throw new Error('Floating stage navigation is incomplete')
if (shell.tools.join(',') !== '模型源设置,使用说明') throw new Error('Global tools are missing from the top-right dock')
if (shell.dockPosition !== 'fixed' || shell.dockRightGap > 24 || shell.dockLeft <= shell.navRight) throw new Error('Global tools should sit at the top-right without overlapping the stage nav')
if (shell.capabilityStrip) throw new Error('Legacy capability strip should be removed')
const shot = path.join(os.tmpdir(), 'piano-bell-smoke-home.png')
await page.screenshot({ path: shot, fullPage: true })
console.log('screenshot:', shot)
const homeTipCount = await page.locator('.info-tip-trigger:visible').count()
if (homeTipCount !== 1) throw new Error(`Expected one long-help icon on the home page, found ${homeTipCount}`)
if ((await page.locator('body').innerText()).includes('一条工作台完成')) throw new Error('Hero explanation should stay hidden inside the help popover')
await page.getByRole('button', { name: '模型源设置' }).click()
await page.locator('.mantine-Drawer-content').waitFor({ state: 'visible', timeout: 5000 })
const drawerTipCount = await page.locator('.mantine-Drawer-content .info-tip-trigger:visible').count()
if (drawerTipCount !== 5) throw new Error(`Expected five long-help icons in settings, found ${drawerTipCount}`)
const pianoSourceInput = await page.locator('#model-source-piano').inputValue()
if (!pianoSourceInput.includes('/local-models/piano')) throw new Error(`Expected local piano sample source in dev, found ${pianoSourceInput}`)
await page.getByRole('button', { name: '查看 Transkun 模型源说明' }).click()
await page.locator('.info-tip-panel').waitFor({ state: 'visible', timeout: 5000 })
await page.keyboard.press('Escape')
await page.locator('.info-tip-panel').waitFor({ state: 'detached', timeout: 5000 })
await page.keyboard.press('Escape')
await page.locator('.mantine-Drawer-content').waitFor({ state: 'hidden', timeout: 5000 })
await page.getByRole('button', { name: '使用说明' }).click()
await page.locator('.mantine-Modal-content').waitFor({ state: 'visible', timeout: 5000 })
const helpTipCount = await page.locator('.mantine-Modal-content .info-tip-trigger:visible').count()
if (helpTipCount !== 6) throw new Error(`Expected six help topics in the guide, found ${helpTipCount}`)
await page.getByRole('button', { name: '查看 DuET FP32 说明' }).click()
await page.locator('.info-tip-panel').waitFor({ state: 'visible', timeout: 5000 })
console.log('long-help popovers and dialogs: ok')

if (logs.length) { console.error(logs.join('\n')); process.exitCode = 1 }
await browser.close()
