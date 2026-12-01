import {sampleDocumentPdf} from '../helpers/sampleDocumentPdf.mjs';
import {createServer} from 'vite';
import {spawn} from 'node:child_process';
import {writeFileSync,mkdtempSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=process.cwd(), entry='/gloa-finance-acceptance.jsx';
const bridge=Number(process.argv[2]);
if(!Number.isInteger(bridge)||bridge<1||bridge>65535)throw Error('Provide the isolated fixture bridge port.');
const publicMedia='/_next/static/media/';
const mediaDirectory=join(root,'.output/public',publicMedia);
const mediaFiles=readdirSync(mediaDirectory);
const workerAssetNames=new Map([
  ['pdf.worker.min.mjs',mediaFiles.find(name=>/^pdf\.worker\.min\..+\.mjs$/.test(name))],
  ['worker.min.js',mediaFiles.find(name=>/^worker\.min\..+\.js$/.test(name))],
  ['tesseract-core-lstm.wasm.js',mediaFiles.find(name=>/^tesseract-core-lstm\.wasm\..+\.js$/.test(name))],
]);
if([...workerAssetNames.values()].some(name=>!name))throw Error('Production worker assets are missing. Run the build first.');
const vite=await createServer({root,configFile:false,cacheDir:'../gloa-doc-save-vite-cache',optimizeDeps:{include:['react','react-dom/client','react/jsx-dev-runtime','pdfjs-dist','tesseract.js']},server:{host:'127.0.0.1',port:39287,strictPort:true},plugins:[{name:'local-acceptance',configureServer(server){server.middlewares.use(async(req,res,next)=>{
// Use the production worker files. Vite can serve raw worker JS for ?url imports through a Windows junction.
const workerName=req.url.split('?')[0].split('/').at(-1);
if(workerAssetNames.has(workerName)&&req.url.split('?')[1]?.split('&').includes('url')){
  res.setHeader('content-type','text/javascript');
  return res.end('export default '+JSON.stringify(publicMedia+workerAssetNames.get(workerName)));
}
if(req.url.startsWith(publicMedia)&&[...workerAssetNames.values()].includes(workerName)){
  res.setHeader('content-type','text/javascript');
  return res.end(readFileSync(join(mediaDirectory,workerName)));
}
if(req.url.startsWith('/api/admin/')){
  try{const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const response=await fetch('http://127.0.0.1:'+bridge+req.url,{method:'POST',headers:{'content-type':req.headers['content-type']},body:Buffer.concat(chunks)});
    res.writeHead(response.status,Object.fromEntries(response.headers));return res.end(Buffer.from(await response.arrayBuffer()));
  }catch(error){res.writeHead(500);return res.end(String(error));}
}
if(req.url!=='/docs')return next();
res.setHeader('content-type','text/html; charset=utf-8');res.end('<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body><div class="ops portal"><aside class="portal-sidebar"><div class="portal-brand">GLOA<span>ADMIN</span></div><nav><a href="/docs">Dokumente</a></nav></aside><main id="root" class="portal-workspace"></main></div><script type="module" src="'+entry+'"></script></body></html>');
});},resolveId(id){if(id===entry)return root+'/'+entry.slice(1);},load(id){if(!id.endsWith(entry))return;return [
"import React from 'react'; import {createRoot} from 'react-dom/client';",
"import './app/globals.css'; import './app/admin-portal.css'; import {AdminPortalDocuments} from './app/AdminPortalDocuments.tsx';",
"createRoot(document.getElementById('root')).render(React.createElement(AdminPortalDocuments));"
].join('\n');}}]});await vite.listen();
const browser=spawn(process.env.GLOA_TEST_CHROMIUM??join(process.env.LOCALAPPDATA,'ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe'),['--no-sandbox','--hide-scrollbars','--remote-debugging-port=39288','--user-data-dir='+mkdtempSync(join(tmpdir(),'gloa-finance-browser-')),'--disable-background-networking','--no-first-run','about:blank'],{windowsHide:true,stdio:'ignore'});
let ws;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
try{
  let pages;
  for(let i=0;i<65&&!pages;i++){try{pages=await fetch('http://127.0.0.1:39288/json/list').then(r=>r.json());}catch{await sleep(330);}}
  if(!pages)throw Error('Chromium CDP did not start');
  ws=new WebSocket(pages[0].webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
  let next=0;const pending=new Map();
  ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id);}};
  const cdp=(method,params={})=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,m=>m.error?reject(Error(JSON.stringify(m.error))):resolve(m.result));ws.send(JSON.stringify({id,method,params}));});
  const run=async expression=>{const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
  const wait=async expression=>{for(let i=0;i<100;i++){try{if(await run(expression))return;}catch{}await sleep(200);}throw Error('Missing browser state: '+await run('document.body?.innerText'));};
  const has=word=>wait('document.body?.innerText.includes('+JSON.stringify(word)+')');
  const viewport=(width,height)=>cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  const open=async page=>{await cdp('Page.navigate',{url:'http://127.0.0.1:39287/'+page});await sleep(450);};
  const capture=async name=>{const result=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    writeFileSync('../gloa-reentry-'+name+'.png',Buffer.from(result.data,'base64'));};
  const click=(label,row)=>run("(()=>{const root="+(row?"[...document.querySelectorAll('tr')].find(el=>el.innerText.includes("+JSON.stringify(row)+"))":"document")+";const b=[...root.querySelectorAll('button')].find(el=>el.textContent.trim()==="+JSON.stringify(label)+");if(!b)throw Error('Button missing');b.click();})()");
  const field=(name,value)=>run(`(()=>{const e=document.querySelector('[name="'+${JSON.stringify(name)}+'"]');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const confirm=()=>run("document.querySelector('[name=confirmed]').click()");
  await viewport(1440,960);await open('docs');
  await has('Geschäftsdokumente');
  await wait("!!document.querySelector('.finance-dashboard-facts dd')");
  const before=await run("Number(document.querySelector('.finance-dashboard-facts dd').textContent)");
  await click('Dokument erfassen');
  if(await run("!!document.querySelector('form [name=kind]')"))throw Error('Manual intake still exposes the document type');
  async function uploadPdf(invoiceNumber){
    const pdf=sampleDocumentPdf(invoiceNumber).toString('base64');
    await run(`(()=>{const control=document.querySelector('input[type=file]'); const data=new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob('${pdf}'),c=>c.charCodeAt(0))],'local-fixture.pdf',{type:'application/pdf'}));
      control.files=data.files;control.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  }
  await uploadPdf('WEB-9238751401');
  await wait("document.querySelector('[name=invoiceNumber]')?.value==='WEB-9238751401'");
  await field('title','Speichertest aus PDF');
  await field('direction','expense');
  await field('currency','EUR');
  await field('grossCents','77,82');
  await field('netCents','65,39');
  await field('taxCents','11,00');
  await confirm();
  await click('Dokument speichern');
  await has('Netto und Umsatzsteuer');
  if(await run("document.querySelector('[name=title]')?.value")!=='Speichertest aus PDF')throw Error('Form data was lost');
  await field('taxCents','12,43');
  await field('paymentStatus','paid');
  if(!await run("document.querySelector('[name=confirmed]').checked"))await confirm();
  await click('Dokument speichern');
  await has('Dokument gespeichert. Es ist im aktiven Bestand verfügbar.');
  await wait(`Number(document.querySelector('.finance-dashboard-facts dd')?.textContent)===${before+1}`);
  await has('Speichertest aus PDF');
  await capture('erfolgreich');
  await cdp('Page.reload');await has('Speichertest aus PDF');
  await wait(`Number(document.querySelector('.finance-dashboard-facts dd')?.textContent)===${before+1}`);
  await capture('dokumentenliste');
  await click('Öffnen','Speichertest aus PDF');
  await has('Belegdaten korrigieren');
  await click('Dokument erfassen');
  await run("(async()=>{const canvas=document.createElement('canvas');canvas.width=400;canvas.height=120;const ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,400,120);const file=await new Promise(resolve=>canvas.toBlob(resolve));const input=document.querySelector('input[type=file]');const transfer=new DataTransfer();transfer.items.add(new File([file],'blank.png',{type:'image/png'}));input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait("!!document.querySelector('input[type=file]')?.files.length && !document.querySelector('input[type=file]').disabled");
  await field('title','Bildbeleg ohne OCR');
  await field('direction','expense');
  await confirm();
  await click('Dokument speichern');
  await has('Dokument gespeichert. Es ist im aktiven Bestand verfügbar.');
  await wait(`Number(document.querySelector('.finance-dashboard-facts dd')?.textContent)===${before+2}`);
  console.log('Browser PDF, OCR, correction, retry, count, reload and image without recognized fields PASS');
  for(let cycle=1;cycle<=3;cycle++){
    const title='Vistaprint Browserzyklus '+cycle;
    await click('Dokument erfassen');
    await uploadPdf('0238751401');
    await wait("document.querySelector('[name=invoiceNumber]')?.value==='0238751401' && document.querySelector('[name=grossCents]')?.value==='77,82'");
    await field('title',title);
    await field('direction','expense');
    await confirm();
    await click('Dokument speichern');
    await has('Dokument gespeichert. Es ist im aktiven Bestand verfügbar.');
    await wait(`Number(document.querySelector('.finance-dashboard-facts dd')?.textContent)===${before+3}`);
    await cdp('Page.reload');await has(title);
    await wait(`Number(document.querySelector('.finance-dashboard-facts dd')?.textContent)===${before+3}`);
    await run(`[...document.querySelectorAll('tr')].find(row=>row.innerText.includes(${JSON.stringify(title)})).querySelector('td:last-child button:last-child').click()`);
    await wait("!!document.querySelector('dialog[open] button[value=document_only]')");
    await run("document.querySelector('dialog button[value=document_only]').click()");
    await has('Dokument wurde gelöscht.');
    await wait(`Number(document.querySelector('.finance-dashboard-facts dd')?.textContent)===${before+2}`);
    await wait(`![...document.querySelectorAll('tr')].some(row=>row.innerText.includes(${JSON.stringify(title)}))`);
    console.log('Browser Vistaprint/OCR cycle '+cycle+' PASS');
  }

}finally{ws?.close();browser.kill();await Promise.race([vite.close(),sleep(1500)]);}
process.exit(0);
