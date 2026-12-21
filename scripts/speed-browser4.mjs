import { chromium } from '@playwright/test'
const browser = await chromium.launch({ channel: 'msedge', headless: true }); const page=await browser.newPage(); await page.goto('http://localhost:3000/',{waitUntil:'networkidle'});
for(const [name,url] of Object.entries({hfTranskun:'https://huggingface.co/TuesdayCrowd/transkun-onnx/resolve/main/transkun.onnx',jsdTranskun:'https://cdn.jsdelivr.net/gh/TuesdayCrowd/transkun-onnx@main/transkun.onnx'})){
 const r=await page.evaluate(async({url})=>{const c=new AbortController();let bytes=0;const t=performance.now();setTimeout(()=>c.abort(),8000);try{const r=await fetch(url,{signal:c.signal});if(!r.ok)return {status:r.status};const rd=r.body.getReader();while(1){const {done,value}=await rd.read();if(done)break;bytes+=value?.byteLength||0}}catch(e){return {bytes,sec:(performance.now()-t)/1000,err:String(e)}}return {bytes,sec:(performance.now()-t)/1000}},{url}); console.log(name,r,Math.round(r.bytes/1024/r.sec),'KB/s') }
await browser.close()
