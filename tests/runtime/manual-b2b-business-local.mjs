import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {basename,dirname,join,resolve} from 'node:path';
import {closeSync,existsSync,mkdtempSync,openSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createServer as createSocket} from 'node:net';
import {createServer} from 'vite';
import {createClient} from '@supabase/supabase-js';
import ts from 'typescript';
import vm from 'node:vm';
import {sampleDocumentPdf} from '../helpers/sampleDocumentPdf.mjs';

const root=process.cwd();
const psql='C:/Program Files/PostgreSQL/17/bin/psql.exe';
const port=Number(process.env.GLOA_MANUAL_B2B_TEST_PORT??39497);
assert.ok(Number.isInteger(port)&&port>1024&&port<65536);
const fixtureEnv={SystemRoot:process.env.SystemRoot,windir:process.env.windir,USERPROFILE:process.env.USERPROFILE,
  LOCALAPPDATA:process.env.LOCALAPPDATA,PATH:dirname(psql)+';'+process.env.PATH,
  TEMP:process.env.TEMP,TMP:process.env.TMP,PGCLIENTENCODING:'UTF8'};
const database='gloa_b2b_test_'+randomUUID().replaceAll('-','');
const sql=(statement,target=database,timeout=15000)=>{
  const result=spawnSync(psql,['-X','-w','-h','127.0.0.1','-p',String(port),'-U','postgres','-d',target,'-At','-v','ON_ERROR_STOP=1'],
    {input:statement,encoding:'utf8',env:fixtureEnv,windowsHide:true,timeout});
  assert.equal(result.status,0,result.stderr||result.error?.message);
  return result.stdout.trim();
};
const q=value=>"'"+String(value).replaceAll("'","''")+"'";
const sqlJson=statement=>JSON.parse(sql(statement));
assert.match(basename(sql("select current_setting('data_directory');",'template1')),/^gloa-b2b-full-/);
sql('create database '+database+' template postgres;','template1',120000);
assert.equal(sql('select count(*) from orders where manual_b2b is not null;'),'0','fresh synthetic fixture required');
assert.equal(sql("select has_table_privilege('authenticated','public.admin_sales_order_status','select');"),'f');
assert.equal(sql("select has_table_privilege('anon','public.manual_b2b_stock_holds','select');"),'f');
const actor=sql("select user_id from admin_users where role='owner' and is_active limit 1;");
assert.match(actor,/^[a-f0-9-]{36}$/);
const customer=sql("select id from auth.users where email='acceptance@example.invalid';")||randomUUID();
const rawMovement=randomUUID(), packing=randomUUID(), competitor=randomUUID();
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin'}).format(new Date());
const sku='GLOA-MATCHA-B2B-500G';
sql(`
  update operations_config set int_value=1 where key in ('creator_b2b_release_writes_enabled','matcha_lot_release_writes_enabled');
  insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data)
    values('${customer}','acceptance@example.invalid',now(),
     '{"customer_type":"business","company_name":"Isolierte B2B GmbH","accept_terms":true,"confirm_company_auth":true}')
    on conflict(id) do nothing;
  insert into storage.buckets(id,name,public) values('gloa-finance-documents','gloa-finance-documents',false)
    on conflict(id) do nothing;
  with category as (insert into inventory_categories(name) values('Isolierte B2B-Prüfung ${packing}') returning id)
  insert into inventory_items(name,sku,category_id,unit)
    select data.name,data.sku,category.id,data.unit from category cross join (values
      ('Matcha Rohware','GLOA-MATCHA-RAW','g'),('Matcha B2B 500 g','${sku}','Stueck'),
      ('Matcha 30 g','GLOA-MATCHA-30G','Stueck'),('Matcha 50 g','GLOA-MATCHA-50G','Stueck'),
      ('Matcha 100 g','GLOA-MATCHA-100G','Stueck')) data(name,sku,unit)
    where not exists(select 1 from inventory_items i where i.sku=data.sku);
  update product_variants v set inventory_item_id=i.id from inventory_items i
    where v.sku=i.sku and v.sku in ('GLOA-MATCHA-30G','GLOA-MATCHA-50G','GLOA-MATCHA-100G');
`);
if(sql(`select current_quantity from inventory_items where sku='${sku}';`)==='0.000') sql(`
  select admin_record_inventory_movement('${actor}','${rawMovement}',
    (select id from inventory_items where sku='GLOA-MATCHA-RAW'),11000,'receipt','goods_receipt',
    p_supplier=>'Synthetische Ware',p_batch_number=>'TEST-RAW',p_best_before_date=>current_date+90);
  select admin_pack_traced_matcha_v1('${actor}','${packing}','${sku}',20,
    jsonb_build_object((select id from inventory_movements where operation_id='${rawMovement}'),10000));
`);
const item=sql(`select id from inventory_items where sku='${sku}';`);
const lot=sql(`select l.receipt_id from matcha_lots l join inventory_movements m on m.id=l.receipt_id
  where m.inventory_item_id='${item}' and l.lot_kind='packed';`);
const observations=[];
function stock(label,expected){
  const values=sqlJson(`select json_build_array(physical,reserved,available) from read_matcha_checkout_stock_v1(array['${item}'::uuid]);`);
  assert.deepEqual(values,expected,label);
  observations.push([label,values]);
}
stock('Ausgangsbestand',[20,0,20]);

async function availablePort(){
  const socket=createSocket();
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  const {port}=socket.address();
  await new Promise(resolve=>socket.close(resolve));
  return port;
}
const [httpPort,restPort,cdpPort]=await Promise.all([availablePort(),availablePort(),availablePort()]);
const requestOrigin='http://127.0.0.1:'+httpPort;
const postgrestOrigin='http://127.0.0.1:'+restPort;
const temp=mkdtempSync(join(tmpdir(),'gloa-b2b-business-browser-'));
const config=join(temp,'postgrest.conf');
writeFileSync(config,`db-uri = "postgresql://postgres@127.0.0.1:${port}/${database}?sslmode=disable&gssencmode=disable"
db-anon-role = "service_role"
db-schemas = "public"
server-host = "127.0.0.1"
server-port = ${restPort}
db-pool = 3
`);
const pgrestBinary=process.env.GLOA_POSTGREST_BINARY??resolve('../postgrest-v14.18/postgrest.exe');
const restLog=join(temp,'postgrest.log');
const signal=process.env.GLOA_TEST_SUPERVISED_GATEWAY;
let rest;
if(signal)writeFileSync(signal,config);
else {
  const logFd=openSync(restLog,'w');
  rest=spawn(pgrestBinary,[config,'+RTS','-N1','-RTS'],{env:fixtureEnv,windowsHide:true,stdio:['ignore',logFd,logFd]});
  closeSync(logFd);
}
const waitMs=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let vite,browser,ws;
try {
  for(let i=0;;i++){
    try {if((await fetch(postgrestOrigin+'/orders?select=id&limit=1')).ok)break;}catch{}
    if(i===90||(rest&&rest.exitCode!==null))throw Error('Local PostgreSQL gateway unavailable: '+(rest?readFileSync(restLog,'utf8'):'supervisor'));
    await waitMs(200);
  }
  const client=createClient(postgrestOrigin,'isolated-fixture',{global:{async fetch(input,init){
    const url=new URL(String(input));
    assert.equal(url.origin,postgrestOrigin);
    const headers=new Headers(init?.headers);
    headers.delete('authorization');
    const response=await fetch(url.href.replace('/rest/v1/','/'),{...init,headers});
    if(!response.ok&&process.env.GLOA_TEST_TRACE==='1')
      console.log(url.pathname,response.status,await response.clone().text());
    return response;
  }},auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
  const fileStore=new Map();
  const storage={from(bucket){
    assert.equal(bucket,'gloa-finance-documents');
    return {
      async upload(path,bytes,options){
        if(fileStore.has(path))return {error:{message:'already exists'}};
        sql(`insert into storage.objects(bucket_id,name) values('${bucket}',${q(path)});`);
        fileStore.set(path,new Blob([bytes],{type:options.contentType}));return {error:null};
      },
      async remove(paths){
        for(const path of paths){
          sql(`delete from storage.objects where bucket_id='${bucket}' and name=${q(path)};`);fileStore.delete(path);
        }
        return {error:null};
      },
      async download(path){return {data:fileStore.get(path)??null,error:fileStore.has(path)?null:{message:'missing'}};},
    };
  }};
  const admin={from:client.from.bind(client),rpc:client.rpc.bind(client),storage};
  const identity={role:'owner',userId:actor};
  let activeRole='owner';
  const moduleCache=new Map();
  function load(filename){
    const existing=moduleCache.get(filename);
    if(existing)return existing.exports;
    const module={exports:{}};
    moduleCache.set(filename,module);
    const localRequire=createRequire(filename);
    const imports=specifier=>{
      if(specifier.includes('/supabaseAdmin'))return {getSupabaseAdmin:()=>admin};
      if(specifier.includes('/adminActionRoute')){
        const requireAdminIdentity=async()=>activeRole==='viewer'
          ?{ok:false,response:new Response(null,{status:403})}
          :{ok:true,identity:{...identity,role:activeRole},session:{userId:actor,email:'owner@example.invalid'}};
        return {requireAdminIdentity,openAdminAction:async request=>{
          const gate=await requireAdminIdentity();
          return gate.ok ? {...gate,context:{identity:gate.identity,session:gate.session,body:await request.json()}} : gate;
        }};
      }
      if(!specifier.startsWith('.'))return localRequire(specifier);
      const path=resolve(dirname(filename),specifier);
      const found=[path,path+'.ts',path+'.tsx'].find(p=>existsSync(p)&&/\.(ts|tsx)$/.test(p));
      if(!found)return localRequire(specifier);
      return load(found);
    };
    const source=ts.transpileModule(readFileSync(filename,'utf8'),{compilerOptions:{
      module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true,
    }}).outputText;
    vm.runInNewContext(source,{module,exports:module.exports,require:imports,Response,Request,File,Blob,FormData,Buffer,
      TextDecoder,TextEncoder,URL,console,process:{env:{}},Intl,Date,Map,Set},{filename});
    return module.exports;
  }
  const routes=new Map(Object.entries({
    '/api/admin/b2b/orders':'app/api/admin/b2b/orders/route.ts',
    '/api/admin/orders':'app/api/admin/orders/route.ts',
    '/api/admin/orders/detail':'app/api/admin/orders/detail/route.ts',
    '/api/admin/documents':'app/api/admin/documents/route.ts',
    '/api/admin/finance':'app/api/admin/finance/route.ts',
    '/api/admin/cost-coverage':'app/api/admin/cost-coverage/route.ts',
    '/api/admin/costs':'app/api/admin/costs/route.ts',
    '/api/admin/inventory/items':'app/api/admin/inventory/items/route.ts',
  }).map(([url,path])=>[url,load(join(root,path)).POST]));
  async function send(path,body,expected=200){
    const headers={origin:requestOrigin};
    if(!(body instanceof FormData))headers['content-type']='application/json';
    const response=await routes.get('/api/admin/'+path)(new Request(requestOrigin+'/api/admin/'+path,{
      method:'POST',headers,body:body instanceof FormData?body:JSON.stringify(body),
    }));
    assert.equal(response.status,expected,await response.clone().text());
    return response.headers.get('content-type')?.includes('json')?response.json():response;
  }
  const b2b=(action,body={},status=200)=>send('b2b/orders',{action,...body},status);
  const finance=(action,body={})=>send('finance',{action,period:'custom',from:day,to:day,...body});
  const receivables=async()=>(await finance('stripe_treasury')).manualB2bReceivables;
  const address={street:'Testweg 1',postalCode:'10115',city:'Berlin',country:'DE'};
  const orderData=reference=>({id:randomUUID(),customer,reference,contact:'Test Einkauf',email:'acceptance@example.invalid',
    orderedOn:day,source:'email',payment:'bank',delivery:'carrier',billing:address,shipping:address,shippingGross:0,
    lines:[{variant:item,quantity:5,unit:10700}]});
  const evidence=async(orderId,purpose,label)=>{
    const form=new FormData();
    for(const [key,value] of Object.entries({action:'manual_b2b_evidence',orderId,purpose,title:label,issuedOn:day,
      ...(purpose==='invoice'?{invoiceNumber:label,issuer:'CARAS 2 GmbH'}:{})}))form.set(key,value);
    form.set('file',new File([sampleDocumentPdf(label)],label+'.pdf',{type:'application/pdf'}));
    return (await send('documents',form)).documentId;
  };
  const payment=(id,document,amount,reference,operation=randomUUID())=>({
    id,operation,document,amount,reference,receivedOn:day,method:'bank',confirmed:true,
  });
  const delivery=(id,lineId,proof,amount,reference,operation=randomUUID(),selectedLot=lot)=>({
    id,operation,lineId,proof,amount,reference,lot:selectedLot,deliveredOn:day,recipient:'Isolierter Carrier',confirmed:true,
  });
  const rows=async id=>(await b2b('list')).orders.find(row=>row.id===id);
  const ledger=async id=>sqlJson(`select json_build_array(count(*),coalesce(sum(gross_cents) filter (where direction='inflow'),0),coalesce(sum(gross_cents) filter (where direction='outflow'),0))
    from financial_events where order_id='${id}';`);
  const order=orderData('PROZESS-A');
  await b2b('create',order);
  stock('Entwurf',[20,0,20]);
  assert.deepEqual(await ledger(order.id),[0,0,0]);
  assert.equal((await receivables()).remainingCents,0);
  const draft=await rows(order.id);
  assert.deepEqual([draft.total_net_cents,draft.tax_total_cents,draft.total_gross_cents],[50000,3500,53500]);

  // A true inventory shortage must preserve the draft and the physical balance.
  const large=orderData('ZU-WENIG');large.lines[0].quantity=21;
  await b2b('create',large);await b2b('confirm',{id:large.id},409);
  assert.equal((await rows(large.id)).status,'pending');
  await b2b('cancel',{id:large.id});
  await b2b('confirm',{id:order.id});await b2b('confirm',{id:order.id});
  stock('Bestätigung und Replay',[20,5,15]);
  assert.equal((await receivables()).remainingCents,53500);
  const invoice=await evidence(order.id,'invoice','CARAS-TEST-A');
  assert.equal(sql(`select kind from documents where id='${invoice}';`),'gloa_invoice');
  assert.equal(sql(`select count(*) from document_links where document_id='${invoice}' and subject_type='order' and subject_id='${order.id}';`),'1');
  assert.deepEqual(await ledger(order.id),[0,0,0]);
  const rejectedPayment=payment(order.id,invoice,20000,'NO-INVOICE-AS-PROOF');
  await b2b('record_payment',rejectedPayment,409);
  const proof1=await evidence(order.id,'payment','Bank-Test-A1');
  const first=payment(order.id,proof1,20000,'Bank-Test-A1');
  await b2b('record_payment',first);await b2b('record_payment',first);
  stock('Teilzahlung',[20,5,15]);
  assert.deepEqual(await ledger(order.id),[1,20000,0]);
  assert.equal((await receivables()).remainingCents,33500);
  assert.equal((await rows(order.id)).manualState.received_cents,20000);
  assert.equal((await send('orders/detail',{id:order.id})).order.manualState.received_cents,20000);
  const proof2=await evidence(order.id,'payment','Bank-Test-A2');
  await b2b('record_payment',payment(order.id,proof2,33500,'Bank-Test-A2'));
  stock('Vollzahlung',[20,5,15]);
  assert.deepEqual(await ledger(order.id),[2,53500,0]);
  assert.equal((await receivables()).remainingCents,0);
  assert.equal((await finance('summary')).summary.recordedIncomeCents,53500);
  const line=sql(`select id from order_items where order_id='${order.id}';`);
  const shipment=await evidence(order.id,'delivery','Carrier-Test-A1');
  await b2b('record_delivery',delivery(order.id,line,shipment,2,'Ungeeignet-1',randomUUID(),competitor),409);
  stock('Ungeeignete Charge',[20,5,15]);
  const firstDelivery=delivery(order.id,line,shipment,2,'Carrier-A1');
  await b2b('record_delivery',firstDelivery);await b2b('record_delivery',firstDelivery);
  stock('Teillieferung und Replay',[18,3,15]);
  const shipment2=await evidence(order.id,'delivery','Carrier-Test-A2');
  const secondDelivery=delivery(order.id,line,shipment2,3,'Carrier-A2');
  await b2b('record_delivery',secondDelivery);
  stock('Vollständige Lieferung',[15,0,15]);
  assert.equal(sql(`select sum(units) from manual_b2b_deliveries where order_id='${order.id}' and receipt_id='${lot}';`),'5');
  assert.equal(sql(`select sum(quantity) from matcha_lot_allocations where order_id='${order.id}' and receipt_id='${lot}';`),'5.000');
  const downloaded=await send('documents',{action:'download',id:invoice});
  assert.ok(Buffer.from(await downloaded.arrayBuffer()).subarray(0,5).equals(Buffer.from('%PDF-')));
  assert.equal((await b2b('delivery_pdf',{id:order.id,deliveryId:firstDelivery.operation})).headers.get('content-type'),'application/pdf');
  assert.equal((await rows(order.id)).manualState.delivered_units,5);
  assert.equal((await send('orders/detail',{id:order.id})).order.manualState.delivered_units,5);
  console.log('A/B/D core via real API and PostgreSQL',JSON.stringify({order:order.id,stock:observations,ledger:await ledger(order.id)}));
  // Browser and cost assertions continue below.
  const coverage=(body={},expected=200)=>send('cost-coverage',{period:'custom',from:day,to:day,...body},expected);
  const report=()=>finance('commercial_analysis',{businessArea:'b2b',dataScope:'business'});
  const before=await report();
  assert.equal(before.manualB2b.margin,null);
  let pendingCostProof;
  for(const [costCategory,net,vat] of [['matcha_cogs',25000,1750],['packaging',1000,190],['shipping',1500,285]]){
    const recorded=await send('costs',{action:'record_expense',orderId:order.id,occurredOn:day,
      paymentStatus:'paid',grossCents:net+vat,vatCents:vat,description:'Isoliert '+costCategory,
      businessArea:'b2b',costCategory,operationId:randomUUID()});
    const expenseId=recorded.expenseId;
    assert.ok(expenseId);
    const form=new FormData();
    for (const [key,value] of Object.entries({action:'create_document',kind:'expense_receipt',title:'Kostennachweis '+costCategory,
      currency:'EUR',grossCents:net+vat,netCents:net,taxCents:vat,invoiceNumber:'COST-'+costCategory,issuer:'Isoliert',issuedOn:day}))
      form.set(key,String(value));
    form.set('file',new File([sampleDocumentPdf('COST-'+costCategory)],costCategory+'.pdf',{type:'application/pdf'}));
    const costProof=(await send('documents',form)).documentId;
    const association={action:'link_document',documentId:costProof,entityType:'business_expense',entityId:expenseId};
    if(costCategory==='shipping')pendingCostProof=association;
    else await send('documents',association);
    await coverage({action:'link_manual_b2b_expense',deliveryId:firstDelivery.operation,expenseId,operationId:randomUUID()});
    await coverage({action:'link_manual_b2b_expense',deliveryId:secondDelivery.operation,expenseId,operationId:randomUUID()},409);
    await coverage({action:'set_direct',subjectKind:'manual_b2b_delivery',subjectId:firstDelivery.operation,
      costClass:costCategory,status:'captured',expenseId,reason:'Isolierter Nachweis',operationId:randomUUID()});
    await coverage({action:'set_direct',subjectKind:'manual_b2b_delivery',subjectId:secondDelivery.operation,
      costClass:costCategory,status:'confirmed_zero',reason:'Keine weiteren Kosten im isolierten Test',operationId:randomUUID()});
  }
  assert.equal((await report()).manualB2b.margin,null);
  await send('documents',pendingCostProof);
  const numbers=(await report()).manualB2b;
  assert.deepEqual(numbers,{orderNet:50000,orderTax:3500,orderGross:53500,directNet:27500,margin:22500,confirmedCount:1});
  assert.equal((await finance('list',{businessArea:'b2b',kind:'manual_b2b_payment'})).total,2);
  const paidSales=await send('orders',{search:order.id,channel:'b2b',payment:'paid',fulfillment:'shipped'});
  assert.equal(paidSales.rows[0].id,order.id);
  console.log('C net costs and margin via real API and PostgreSQL',JSON.stringify(numbers));

  const entry='/gloa-manual-b2b-business.jsx';
  const clientSource=[
    "import React from 'react'; import {createRoot} from 'react-dom/client';",
    "import './app/globals.css'; import './app/admin-portal.css'; import './app/admin-workspace.css';",
    "import {AdminManualB2bOrders} from './app/AdminManualB2bOrders.tsx'; import {AdminOrders} from './app/AdminOrders.tsx';",
    "import {CommercialFinanceReports} from './app/CommercialFinanceReports.tsx';",
    "import {AdminInventory} from './app/AdminInventory.tsx';",
    "const query=new URLSearchParams(location.search); const section=query.get('area'); const date=query.get('date');",
    "function App(){const [range,setRange]=React.useState({period:'custom',from:date,to:date,dataScope:'business'});"+
      "return <section className='ops-panel'>{section==='sales'?<AdminOrders initialSearch={query.get('order')??''} onSessionLost={()=>{}}/>:"+
      "section==='finance'?<CommercialFinanceReports period={range} onPeriod={setRange} scopeControl={null} exportControl={()=>null} footer={null}/>:"+
      "section==='inventory'?<AdminInventory onSessionLost={()=>{}} isOwner showHeading/>:"+
      "<AdminManualB2bOrders/>}</section>};createRoot(document.querySelector('#root')).render(<App/>);",
  ].join('\n');
  vite=await createServer({root,configFile:false,cacheDir:join(temp,'vite'),
    optimizeDeps:{include:['react','react-dom/client','react/jsx-dev-runtime']},
    server:{host:'127.0.0.1',port:httpPort,strictPort:true},plugins:[{
      name:'manual-b2b-real-api',
      configureServer(server){server.middlewares.use(async(req,res,next)=>{
        if(req.url.startsWith('/api/')){
          const handler=routes.get(req.url);
          if(!handler){res.writeHead(404);return res.end();}
          try{
            const chunks=[];for await(const chunk of req)chunks.push(chunk);
            const response=await handler(new Request(requestOrigin+req.url,{method:'POST',
              headers:{origin:req.headers.origin??requestOrigin,'content-type':req.headers['content-type']},
              body:Buffer.concat(chunks)}));
            res.writeHead(response.status,Object.fromEntries(response.headers));
            return res.end(Buffer.from(await response.arrayBuffer()));
          }catch(error){res.writeHead(500);return res.end(String(error));}
        }
        if(!req.url.startsWith('/business'))return next();
        res.setHeader('content-type','text/html; charset=utf-8');
        res.end('<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'+
          '<style>body{--font-sans:Inter,Arial,sans-serif}</style><body><div class="ops portal admin-workspace">'+
          '<aside class="portal-sidebar"><div class="portal-brand">GLOA<span>OPERATIONS</span></div></aside>'+
          '<main class="portal-workspace"><div id="root" class="portal-content admin-module-body"></div></main></div>'+
          '<script type="module" src="'+entry+'"></script></body></html>');
      })},
      resolveId(path){if(path===entry)return join(root,entry.slice(1));},
      load(path){if(path.endsWith(entry))return clientSource;},
    }]});
  await vite.listen();
  const chromium=process.env.GLOA_TEST_CHROMIUM??join(process.env.LOCALAPPDATA,
    'ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-win64/chrome-headless-shell.exe');
  browser=spawn(chromium,['--no-sandbox','--hide-scrollbars','--remote-debugging-port='+cdpPort,
    '--disable-background-networking','--no-first-run','--user-data-dir='+temp,'about:blank'],
    {windowsHide:true,stdio:'ignore'});
  let pages;
  for(let i=0;i<60&&!pages;i++){
    try{pages=await fetch('http://127.0.0.1:'+cdpPort+'/json/list').then(r=>r.json());}catch{await waitMs(250);}
  }
  assert.ok(pages,'Chromium CDP');
  ws=new WebSocket(pages[0].webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
  let sequence=0;
  const pending=new Map();
  ws.onmessage=event=>{const message=JSON.parse(event.data),resolve=pending.get(message.id);
    if(resolve){pending.delete(message.id);resolve(message);}};
  const cdp=async(method,params={})=>{
    const id=++sequence;
    const message=await new Promise(resolve=>{pending.set(id,resolve);ws.send(JSON.stringify({id,method,params}));});
    if(message.error)throw Error(JSON.stringify(message.error));
    return message.result;
  };
  const page=async expression=>{
    const response=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(response.exceptionDetails)throw Error(JSON.stringify(response.exceptionDetails));
    return response.result.value;
  };
  const until=async expression=>{
    for(let i=0;i<100;i++){if(await page(expression))return;await waitMs(150);}
    throw Error('Browser state missing: '+expression+'\n'+await page('document.body?.innerText'));
  };
  const has=text=>until('document.body?.innerText.includes('+JSON.stringify(text)+')');
  const view=(area,orderId='')=>cdp('Page.navigate',{url:requestOrigin+'/business?'+new URLSearchParams({area,date:day,order:orderId})});
  const capture=async name=>{
    const shot=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    writeFileSync(resolve('../gloa-manual-b2b-process-'+name+'.png'),Buffer.from(shot.data,'base64'));
  };
  const click=(label,scope='document')=>page(`(()=>{const b=[...${scope}.querySelectorAll('button')].find(el=>el.textContent.trim()===${JSON.stringify(label)});
    if(!b)throw Error('Missing button');b.click()})()`);
  const field=(name,value,scope='document')=>page(`(()=>{const el=${scope}.querySelector('[name="'+${JSON.stringify(name)}+'"]');
    if(el.type==='checkbox'){el.click();return}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));})()`);
  const uploadFile=async label=>{
    const bytes=sampleDocumentPdf(label).toString('base64');
    await page(`(()=>{const el=document.querySelector('[name=file]');const transfer=new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob('${bytes}'),c=>c.charCodeAt(0))],${JSON.stringify(label+'.pdf')},{type:'application/pdf'}));
      el.files=transfer.files;el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  };
  await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await view('sales',order.id);
  await has(draft.order_number);await has('Isolierte B2B GmbH');await has('Vollständig an den Versand übergeben');await capture('verkauf');
  await view('finance');await has('225,00');await has('275,00');await capture('kosten-und-finanzen');
  await view('inventory');await has('Matcha B2B 500 g');await capture('lager-nach-lieferung');
  await view('b2b');await has('Vollständig an den Versand übergeben');
  await capture('b2b-abgeschlossen');

  await click('+ Manuelle Bestellung erstellen');
  for(const [name,value] of Object.entries({customer,contact:'Test Einkauf',email:'acceptance@example.invalid',
    orderedOn:day,reference:'PROZESS-BROWSER',delivery:'pickup',billingStreet:'Testweg 1',billingZip:'10115',
    billingCity:'Berlin',shippingStreet:'Testweg 1',shippingZip:'10115',shippingCity:'Berlin',
    variant0:item,quantity0:'5',unit0:'107,00'}))await field(name,value);
  await click('Entwurf speichern');await has('PROZESS-BROWSER');
  const browserOrder=(await b2b('list')).orders.find(row=>row.manual_b2b.reference==='PROZESS-BROWSER');
  const scope=`[...document.querySelectorAll('li')].find(el=>el.firstElementChild?.textContent.includes('PROZESS-BROWSER'))`;
  stock('Browserentwurf',[15,0,15]);
  await click('Bestellung bestätigen',scope);await until(scope+'.innerText.includes("Bestand reserviert")');
  stock('Browserbestätigung',[15,5,10]);
  await click('Externe Rechnung und Nachweise',scope);
  await field('invoiceNumber','CARAS-TEST-BROWSER');await field('issuedOn',day);
  await uploadFile('CARAS-TEST-BROWSER');await click('Original hinterlegen',scope);await has('Original gespeichert und dem Auftrag zugeordnet.');
  await until(scope+'.innerText.includes("CARAS-TEST-BROWSER")');
  await capture('rechnungsnachweis');
  await page(`HTMLAnchorElement.prototype.click=function(){
    window.fixtureDownload=fetch(this.href).then(async response=>({
      name:this.download, text:await response.text(),
    }));
  }`);
  await page(`(()=>{const button=[...${scope}.querySelectorAll('button')].find(el=>el.textContent.includes('CARAS-TEST-BROWSER'));button.click()})()`);
  await until('!!window.fixtureDownload');
  const browserDownload=await page('window.fixtureDownload');
  assert.equal(browserDownload.name,'B2B-Original.pdf');
  assert.equal(browserDownload.text,sampleDocumentPdf('CARAS-TEST-BROWSER').toString('utf8'));
  assert.deepEqual(await ledger(browserOrder.id),[0,0,0]);

  const uploadPurpose=async(purpose,label)=>{
    await page(`(()=>{const el=[...document.querySelectorAll('select')].find(el=>[...el.options].some(o=>o.value==='invoice'));
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,${JSON.stringify(purpose)});
      el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await uploadFile(label);
    await click('Original hinterlegen',scope);
    await until(`document.querySelector('[name=file]')?.files.length===0`);
    return (await rows(browserOrder.id)).evidence.find(e=>e.documents.title===label+'.pdf').document_id;
  };
  const paidProof=await uploadPurpose('payment','Bank-UI');
  await click('Bestätigten Zahlungseingang erfassen',scope);
  await field('document',paidProof);await field('reference','Bank-UI','document.querySelector("[name=document]").form');
  await field('receivedOn',day);await field('amount','535,00');await field('confirmed','');
  await click('Zahlungseingang buchen',scope);await until(scope+'.innerText.includes("Vollständig bezahlt")');
  const handover=await uploadPurpose('delivery','Abholung-UI');
  await click('Lieferungen und Lieferscheine',scope);
  await has('Verwendete Fertigwarencharge');
  const browserLine=sql(`select id from order_items where order_id='${browserOrder.id}';`);
  await field('lineId',browserLine);
  await until("document.querySelector('[name=lot]')?.options.length>1");
  for(const [name,value] of Object.entries({lot,proof:handover,deliveredOn:day,recipient:'Isolierte Abholung',
    reference:'Abholung-UI',amount:'2',confirmed:''}))await field(name,value,'document.querySelector("[name=lineId]").form');
  await click('Übergabe und Chargenbewegung buchen',scope);
  await until(scope+'.innerText.includes("Teilweise abgeholt")');
  stock('Browser-Teillieferung',[13,3,10]);
  await capture('teillieferung');
  await cdp('Page.reload');await has('Teilweise abgeholt');
  assert.equal((await rows(browserOrder.id)).manualState.reserved_units,3);
  const refundProof=await evidence(browserOrder.id,'refund','Bank-UI-Rückzahlung');
  const closure={id:browserOrder.id,operation:randomUUID(),reason:'Restauftrag im isolierten Test beendet',
    retained:21400,refund:32100,document:refundProof,reference:'Rückzahlung-UI',refundedOn:day,confirmed:true};
  await b2b('cancel',{id:browserOrder.id},409);
  await b2b('close_paid_order',closure);await b2b('close_paid_order',closure);
  stock('Restauftrag beendet',[13,0,13]);
  assert.deepEqual(await ledger(browserOrder.id),[2,53500,32100]);
  assert.equal((await rows(browserOrder.id)).manualState.delivered_units,2);
  await view('b2b');await has('Restauftrag beendet');await capture('restauftrag-beendet');
  const cancel=orderData('STORNO-VOR-LIEFERUNG');
  await b2b('create',cancel);await b2b('confirm',{id:cancel.id});
  stock('Vorlieferungsstorno reserviert',[13,5,8]);
  await b2b('cancel',{id:cancel.id});stock('Vorlieferungsstorno freigegeben',[13,0,13]);
  const legacy=orderData('ALT-BESTAETIGT');
  await b2b('create',legacy);
  sql(`begin;
    alter table orders disable trigger sync_manual_b2b_stock_hold;
    update orders set status='confirmed' where id='${legacy.id}';
    alter table orders enable trigger sync_manual_b2b_stock_hold;
    commit;`);
  assert.equal((await rows(legacy.id)).manualState.reserved_units,0);
  await b2b('confirm',{id:legacy.id});await b2b('confirm',{id:legacy.id});
  stock('Altauftrag nachreserviert',[13,5,8]);
  await b2b('cancel',{id:legacy.id});stock('Altauftragsreservierung freigegeben',[13,0,13]);

  const contractAttempt=randomUUID(), agreement=randomUUID(), contractDelivery=randomUUID();
  sql(`
    begin;
    insert into checkout_attempts(id,request_id,expected_total_gross_cents,items_snapshot)
      values('${contractAttempt}',gen_random_uuid(),44940,'[]');
    insert into b2b_supply_agreements(id,user_id,status,business_snapshot,customer_snapshot,shipping_address_snapshot,
      billing_address_snapshot,plan_type,pricing_rules_version,checkout_attempt_id,pack_grams,pack_net_cents,
      quantity_packs,discount_percent,base_monthly_product_net_cents,billing_interval_unit,billing_interval_count,
      delivery_interval_unit,delivery_interval_count,started_at,stripe_subscription_id,pricing_snapshot)
    values('${agreement}','${customer}','active','{}','{}','{}','{}','monthly','b2b-2026.1','${contractAttempt}',500,5250,
      8,0,42000,'month',1,'month',1,now(),'sub_isolated_reservation',
      '{"rulesVersion":"b2b-2026.1","currency":"EUR","packs":8,"kilograms":4,"packNetCents":5250,"calculationVersion":"de-net-2026.1","priceOrigin":"net","monthlyProductNetCents":42000}');
    insert into b2b_supply_items(supply_agreement_id,item_role,sku,product_name,grams,quantity,base_unit_price_net_cents)
      values('${agreement}','canonical_matcha','${sku}','Isolierte 500 g',500,8,5250);
    insert into b2b_deliveries(id,supply_agreement_id,delivery_number,scheduled_for,quantity_packs,
      delivery_address_snapshot,berlin_eligibility_snapshot,shipping_class,shipping_snapshot,resolved_at,stripe_invoice_id)
    values('${contractDelivery}','${agreement}',1,now()-interval '1 day',8,
      '{"name":null,"company":"Isoliert","line1":"Testweg 1","line2":null,"city":"Berlin","postalCode":"10115","state":null,"country":"DE"}',
      '{"eligible":true,"reason":"eligible","normalizedCountry":"DE","normalizedPostcode":"10115","rulesVersion":"berlin-2026.1"}',
      'berlin_local','{"rulesVersion":"dhl-de-2026.1","berlinEligibilityVersion":"berlin-2026.1","packs":8,"mode":"berlin_local","chargeStatus":"free_local_delivery","carrierRetailGrossCents":0,
        "berlin":{"eligible":true,"reason":"eligible","normalizedCountry":"DE","normalizedPostcode":"10115","rulesVersion":"berlin-2026.1"}}',
      now(),'in_isolated_reservation');
    insert into financial_events(occurred_on,occurred_on_basis,kind,direction,b2b_agreement_id,external_reference,gross_cents,channel,operation_id)
      values(current_date,'event_date','b2b_settlement','inflow','${agreement}','in_isolated_reservation',44940,'b2b',gen_random_uuid());
    commit;
  `);
  const competing=orderData('KONKURRENZ-VERTRAG');competing.lines[0].quantity=6;
  await b2b('create',competing);
  const [manualHold,contractHold]=await Promise.all([
    client.rpc('admin_manual_b2b_order_v1',{actor,target:competing.id,action:'confirm',payload:{}}),
    client.rpc('admin_matcha_b2b_delivery_v1',{actor,target:contractDelivery,action:'reserve'}),
  ]);
  assert.notEqual(Boolean(manualHold.error),Boolean(contractHold.error),'only one concurrent request can reserve stock');
  const competingUnits=manualHold.error?8:6;
  stock('Konkurrenz manueller und Vertragsreservierung',[13,competingUnits,13-competingUnits]);
  await b2b('cancel',{id:competing.id});
  sql(`update b2b_deliveries set status='cancelled',cancelled_at=now() where id='${contractDelivery}';`);
  stock('Konkurrierende Reservierungen freigegeben',[13,0,13]);

  const rawLot=sql("select receipt_id from matcha_lots where lot_code='TEST-RAW';");
  for(const grams of [30,50,100]){
    const retailSku='GLOA-MATCHA-'+grams+'G';
    const variant=sql(`select id from product_variants where sku='${retailSku}';`);
    sql(`select admin_pack_traced_matcha_v1('${actor}',gen_random_uuid(),'${retailSku}',2,
      jsonb_build_object('${rawLot}',${grams*2}));`);
    const retail=orderData('KONKURRENZ-'+grams);retail.lines=[{variant,quantity:1,unit:10700}];
    await b2b('create',retail);await b2b('confirm',{id:retail.id});
    const attempt=randomUUID();
    sql(`insert into checkout_attempts(id,request_id,expected_total_gross_cents,items_snapshot)
      values('${attempt}',gen_random_uuid(),21400,'[{"variantId":"${variant}","sku":"${retailSku}","quantity":2}]');`);
    assert.equal(sql(`select reserve_matcha_checkout_v1('${attempt}');`),'f');
    await b2b('cancel',{id:retail.id});
    assert.equal(sql(`select reserve_matcha_checkout_v1('${attempt}');`),'t');
    assert.deepEqual(sqlJson(`select json_build_array(physical,reserved,available) from read_matcha_checkout_stock_v1(
      array[(select id from inventory_items where sku='${retailSku}')]);`),[2,2,0]);
    const retailOrder=randomUUID(), retailNumber='SYNTHETIC-RETAIL-'+grams;
    sql(`insert into orders(id,checkout_attempt_id,order_number,user_id,customer_type,status,payment_status,
      customer_snapshot,shipping_address_snapshot,billing_address_snapshot)
      values('${retailOrder}','${attempt}','${retailNumber}','${customer}','private','confirmed','paid',
        '{"email":"acceptance@example.invalid"}','{}','{}');
      insert into order_items(order_id,sku,product_name,quantity,unit_price_net_cents,unit_price_gross_cents,
        line_total_net_cents,line_total_gross_cents,line_total_tax_cents)
      values('${retailOrder}','${retailSku}','Isolierter Shopartikel',2,10000,10700,20000,21400,1400);
      select admin_set_matcha_lot_pick_v1('${actor}','${retailNumber}','${retailSku}',
        jsonb_build_object((select l.receipt_id from matcha_lots l join inventory_movements m on m.id=l.receipt_id
           join inventory_items i on i.id=m.inventory_item_id where i.sku='${retailSku}' and l.lot_kind='packed'),2));
      select mark_order_shipped('${retailNumber}');`);
    assert.deepEqual(sqlJson(`select json_build_array(physical,reserved,available) from read_matcha_checkout_stock_v1(
      array[(select id from inventory_items where sku='${retailSku}')]);`),[0,0,0]);
  }
  console.log('Concurrent 500 g manual/contract and 30/50/100 g checkout competition and dispatch PASS');
  console.log('Browser, sales, evidence, replay, closure',JSON.stringify({order:browserOrder.id,stock:observations,ledger:await ledger(browserOrder.id)}));
}finally{
  ws?.close();
  browser?.kill();
  if(vite)await Promise.race([vite.close(),waitMs(1500)]);
  rest?.kill();
  sql('drop database '+database+' with (force);','template1',120000);
}
