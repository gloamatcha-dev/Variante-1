import {COST_CATEGORIES} from '../../lib/commercialCosts.ts';
import {createServer} from 'vite';
import {spawn} from 'node:child_process';
import {writeFileSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=process.cwd(), entry='/gloa-finance-acceptance.jsx';
const bridge=Number(process.argv[2]);
if(!Number.isInteger(bridge)||bridge<1||bridge>65535)throw Error('Provide the isolated fixture bridge port.');
const vite=await createServer({root,configFile:false,cacheDir:'../gloa-commercial-vite-cache',optimizeDeps:{include:['react','react-dom/client','react/jsx-dev-runtime']},server:{host:'127.0.0.1',port:39287,strictPort:true},plugins:[{name:'local-acceptance',configureServer(server){server.middlewares.use(async(req,res,next)=>{
if(req.url.startsWith('/api/admin/')){
  try{const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const response=await fetch('http://127.0.0.1:'+bridge+req.url,{method:'POST',headers:{'content-type':req.headers['content-type']},body:Buffer.concat(chunks)});
    res.writeHead(response.status,Object.fromEntries(response.headers));return res.end(Buffer.from(await response.arrayBuffer()));
  }catch(error){res.writeHead(500);return res.end(String(error));}
}
if(req.url!=='/finance')return next();
res.setHeader('content-type','text/html; charset=utf-8');res.end('<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body><div class="ops portal"><aside class="portal-sidebar"><div class="portal-brand">GLOA<span>ADMIN</span></div></aside><main id="root" class="portal-workspace"></main></div><script type="module" src="'+entry+'"></script></body></html>');
});},resolveId(id){if(id===entry)return root+'/'+entry.slice(1);},load(id){if(!id.endsWith(entry))return;return [
"import React from 'react'; import {createRoot} from 'react-dom/client';",
"import './app/globals.css'; import './app/admin-portal.css'; import {AdminPortalFinance} from './app/AdminPortalFinance.tsx';",
"function App(){const [tab,onTab]=React.useState('AUSGABEN');return React.createElement(AdminPortalFinance,{tab,onTab,isOwner:true,onSessionLost(){}});}createRoot(document.getElementById('root')).render(React.createElement(App));"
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
  const has=word=>wait('document.body?.innerText.toLowerCase().includes('+JSON.stringify(word.toLowerCase())+')');
  const viewport=(width,height)=>cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  const open=async page=>{await cdp('Page.navigate',{url:'http://127.0.0.1:39287/'+page});await sleep(450);};
  const capture=async name=>{const result=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    writeFileSync('../gloa-commercial-'+name+'.png',Buffer.from(result.data,'base64'));};
  const click=(label,row)=>run("(()=>{const root="+(row?"[...document.querySelectorAll('tr')].find(el=>el.innerText.includes("+JSON.stringify(row)+"))":"document")+";const b=[...root.querySelectorAll('button')].find(el=>el.textContent.trim()==="+JSON.stringify(label)+");if(!b)throw Error('Button missing');b.click();})()");
  const select=(title,value,root='document')=>run(`(()=>{const label=[...${root}.querySelectorAll('label')].find(el=>el.firstChild?.textContent?.trim()===${JSON.stringify(title)});
    const control=label?.querySelector('select');if(!control)throw Error('Missing select '+${JSON.stringify(title)});
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(control,${JSON.stringify(value)});
    control.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  const input=(title,value,root='document')=>run(`(()=>{const label=[...${root}.querySelectorAll('label')].find(el=>el.firstChild?.textContent?.trim()===${JSON.stringify(title)});
    const control=label?.querySelector('input');if(!control)throw Error('Missing input '+${JSON.stringify(title)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(control,${JSON.stringify(value)});
    control.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const form="document.querySelector('.ops-costs-form')";
  await viewport(1440,960);await open('finance');
  await has('Kosten erfassen');
  const areaFor={event_expenses:'event',catering_expenses:'catering',b2b_expenses:'b2b',b2c_expenses:'b2c',matcha_cogs:'purchasing',creator_fees:'creator'};
  for(const category of Object.keys(COST_CATEGORIES)){
    await wait("[...document.querySelectorAll('button')].some(button=>button.textContent.trim()==='Kosten erfassen'&&!button.disabled)");
    await click('Kosten erfassen');
    await wait("!!document.querySelector('.ops-costs-form')");
    await select('Geschäftsbereich',areaFor[category]??'internal',form);
    await select('Kostenkategorie',category,form);
    await input('Bruttobetrag in Euro','13,50',form);
    await input('Beschreibung','Browser-Kosten '+category,form);
    if(category==='event_expenses')await capture('kostenauswahl');
    await click('Kosten speichern');
    await wait("!document.querySelector('.ops-costs-form')");
    console.log('Browser category '+category+' PASS');
  }
  await input('Rechnung, Beschreibung oder Lieferant suchen','Browser-Kosten general');
  await has('Browser-Kosten general');
  await click('Ändern','Browser-Kosten general');
  await select('Geschäftsbereich','purchasing',form);
  await select('Kostenkategorie','customs',form);
  await click('Änderung speichern');
  await wait("!document.querySelector('.ops-costs-form')");
  await has('Zoll & Import');
  await select('Geschäftsbereich','purchasing',"document.querySelector('#finance-expense-list')");
  await wait("[...document.querySelectorAll('#finance-expense-list tr')].some(row=>row.innerText.includes('Browser-Kosten general')&&row.innerText.includes('Zoll & Import'))");
  await run("(()=>{const original=URL.createObjectURL;URL.createObjectURL=blob=>{blob.text().then(text=>window.fixtureCSV=text);return original.call(URL,blob);};const anchorClick=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(!this.download)anchorClick.call(this);};})()");
  await click('CSV exportieren');
  await wait("!!window.fixtureCSV");
  const costsCSV=await run('window.fixtureCSV');
  if(!costsCSV.includes('Zoll & Import')||!costsCSV.includes('Lager & Einkauf'))throw Error(costsCSV);
  await wait("window.fixtureCSV?.includes('Zoll & Import')&&window.fixtureCSV.includes('Lager & Einkauf')");
  await click('AUSWERTUNGEN');
  await has('Kaufmännische Auswertungen');
  const reports="document.querySelector('.commercial-report')";
  await select('Zeitraum','year',reports);
  await has('Monatliche Einnahmen und Ausgaben');
  for(const [width,height] of [[1920,1080],[1440,960],[1280,900]]){
    await viewport(width,height);
    await wait(`document.documentElement.scrollWidth<=${width}`);
    await wait("[...document.querySelectorAll('.commercial-chart-scroll')].every(chart=>chart.scrollWidth<=chart.clientWidth+1)");
    await capture('auswertungen-'+width);
  }
  await select('Vergleich','month',reports);
  await has('Zeitraumvergleich');
  await select('Kostenkategorie','customs',reports);
  await wait("document.querySelector('.commercial-ranking')?.textContent.includes('Zoll & Import')");
  await run("window.fixtureCSV=null");
  await click('CSV für Excel exportieren');
  await wait("window.fixtureCSV?.includes('Zoll & Import')&&window.fixtureCSV.includes('Geschäftsbereich')");
  console.log('Expense editing, filters, CSV, period comparison and three desktop widths PASS');
}finally{ws?.close();browser.kill();await Promise.race([vite.close(),sleep(1500)]);}
process.exit(0);
