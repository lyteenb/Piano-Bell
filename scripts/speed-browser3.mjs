import { chromium } from '@playwright/test'
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage(); await page.goto('http://localhost:3000/', { waitUntil: 'networkidle' })
const urls={
 jsdelivr:'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.jsep.wasm',
 raw:'https://raw.githubusercontent.com/onnx/onnx/main/docs/Operators.md'
}
for (const [name,url] of Object.entries(urls)) {
 const r=await page.evaluate(async ({url})=>{const c=new AbortController();let bytes=0,chunks=0;const t0=performance.now();setTimeout(()=>c.abort(),8000);try{const r=await fetch(url,{signal:c.signal});const rd=r.body.getReader();while(true){const {done,value}=await rd.read();if(done)break;bytes+=value?.byteLength||0;chunks++}}catch(e){return {bytes,chunks,sec:(performance.now()-t0)/1000,err:String(e)}}return {bytes,chunks,sec:(performance.now()-t0)/1000}},{url})
 console.log(name,r,'KB/s',Math.round(r.bytes/1024/r.sec))
}
await browser.close()
