import { chromium } from '@playwright/test'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage(); await page.goto('http://localhost:3000/', { waitUntil: 'networkidle' })
const r = await page.evaluate(async () => {
 const urls=['https://ghproxy.imciel.com/https://github.com/lyteenb/Piano-Bell/releases/download/duet-onnx-v1/manifest.json','https://ghproxy.imciel.com/https://github.com/lyteenb/Piano-Bell/releases/download/duet-onnx-v1/duet-encoder.onnx']; const out=[]; for(const u of urls){ try{const r=await fetch(u,{method:u.endsWith('.onnx')?'HEAD':'GET',mode:'cors'}); out.push({u,ok:r.ok,status:r.status,len:r.headers.get('content-length'),type:r.headers.get('content-type'),acao:r.headers.get('access-control-allow-origin')})}catch(e){out.push({u,error:String(e)})}} return out })
console.log(JSON.stringify(r,null,2)); await browser.close()
