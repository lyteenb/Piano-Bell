import { chromium } from '@playwright/test'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage(); await page.goto('http://localhost:3000/', { waitUntil: 'networkidle' })
const urls={proxy:'https://ghproxy.imciel.com/https://github.com/lyteenb/Piano-Bell/releases/download/duet-onnx-v1/duet-encoder.onnx', direct:'https://github.com/lyteenb/Piano-Bell/releases/download/duet-onnx-v1/duet-encoder.onnx'}
for (const [name,url] of Object.entries(urls)) {
 const r=await page.evaluate(async ({url})=>{const c=new AbortController();let bytes=0,chunks=0;const t0=performance.now();setTimeout(()=>c.abort(),12000);try{const r=await fetch(url,{signal:c.signal});const rd=r.body.getReader();while(true){const {done,value}=await rd.read();if(done)break;bytes+=value?.byteLength||0;chunks++}}catch(e){return {bytes,chunks,sec:(performance.now()-t0)/1000,err:String(e)}}return {bytes,chunks,sec:(performance.now()-t0)/1000}},{url})
 console.log(name,r,'KB/s',Math.round(r.bytes/1024/r.sec))
}
await browser.close()
