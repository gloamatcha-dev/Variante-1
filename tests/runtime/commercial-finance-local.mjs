import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import {COST_CATEGORIES} from '../../lib/commercialCosts.ts';
import {sampleDocumentPdf} from '../helpers/sampleDocumentPdf.mjs';

const port=Number(process.env.GLOA_DOCUMENT_TEST_POSTGRES_PORT);
assert.ok(Number.isInteger(port)&&port>1024);
const pg=path.join(process.env.GLOA_LOCAL_PG_BIN??'C:/Program Files/PostgreSQL/17/bin','psql.exe');
const database='gloa_commercial_acceptance';
const actor='00000000-0000-4000-8000-000000000001';
const args=['-X','-w','-h','127.0.0.1','-p',String(port),'-U','postgres','-d',database,'-v','ON_ERROR_STOP=1','-v','VERBOSITY=verbose','-At'];
const query=input=>spawnSync(pg,args,{input,encoding:'utf8',windowsHide:true,timeout:30000});
const sql=input=>{const result=query(input);assert.equal(result.status,0,result.stderr);return result.stdout.trim();};
const quote=value=>value==null?'null':"'"+String(value).replaceAll("'","''")+"'";
const json=value=>quote(JSON.stringify(value));
assert.match(path.basename(realpathSync(sql("select current_setting('data_directory')"))),/^gloa-doc-save-test-/);
assert.equal(sql('select count(*) from expense_classifications'),'0');
const migrations=new URL('../../supabase/migrations/',import.meta.url);
const writer=readFileSync(new URL('071_business_expenses.sql',migrations),'utf8')
  .match(/create or replace function public.admin_update_business_expense\([\s\S]*?\n\$\$;/)[0];
sql(`
  alter table business_expenses add column currency text not null default 'EUR',
    add column created_at timestamptz not null default now(),add column updated_at timestamptz not null default now();
  ${writer}
  create table commercial_fixture_events (
    id uuid primary key default gen_random_uuid(), occurred_on date, kind text, direction text, channel text,
    currency text not null default 'EUR',gross_cents int,net_cents int,tax_cents int,order_id uuid,
    annual_plan_id uuid,external_reference text,occurred_on_basis text not null default 'event_date'
  );
  insert into commercial_fixture_events(occurred_on,kind,direction,channel,gross_cents,net_cents,tax_cents,order_id,external_reference)
  values ('2026-09-10','order_payment','inflow','b2c',249000,209244,39756,null,'Beispiel B2C September'),
    ('2026-10-10','manual_b2b_payment','inflow','b2b',452000,379832,72168,null,'Beispiel B2B Oktober'),
    ('2026-11-08','manual_income','inflow','event',284000,238655,45345,null,'Beispiel Events November'),
    ('2026-11-10','refund','outflow','b2c',25500,null,null,null,'Beispiel Erstattung November'),
    ('2026-11-11','order_payment','inflow','b2c',4030,null,null,'00096720-9d8a-44e8-a761-8eecf56c3456','Historische Testzahlung'),
    ('2026-11-11','payment_fee','outflow','b2c',321,null,null,'00096720-9d8a-44e8-a761-8eecf56c3456','Reale Gebühr der Testzahlung');
`);

const reads=new Set(['business_expenses','expense_classifications','documents','document_links','financial_events']);
function from(table){
  const conditions=[];
  let limit='',offset='';
  const narrow=(column,operator,value)=>{
    assert.match(column,/^[a-z_]+$/);
    conditions.push(column+' '+operator+' '+quote(value));
    return builder;
  };
  const load=()=> {
    if(!reads.has(table))return {data:[],count:0,error:null};
    const relation=table==='financial_events'?'commercial_fixture_events':table;
    try{
      const data=JSON.parse(sql("select coalesce(json_agg(r),'[]') from (select * from "+relation+
        (conditions.length?' where '+conditions.join(' and '):'')+limit+offset+") r"));
      return {data,count:null,error:null};
    }catch(error){return {data:null,count:null,error:{message:String(error)}};}
  };
  const builder={
    select(){return builder;},
    eq:(column,value)=>narrow(column,'=',value),
    neq:(column,value)=>narrow(column,'<>',value),
    gte:(column,value)=>narrow(column,'>=',value),
    lte:(column,value)=>narrow(column,'<=',value),
    lt:(column,value)=>narrow(column,'<',value),
    is(column,value){assert.equal(value,null);conditions.push(column+' is null');return builder;},
    not(column,operator,value){
      assert.equal(operator,'is');assert.equal(value,null);conditions.push(column+' is not null');return builder;
    },
    in(column,values){
      assert.match(column,/^[a-z_]+$/);
      conditions.push(values.length?column+' in ('+values.map(quote).join(',')+')':'false');
      return builder;
    },
    order(){return builder;},
    limit(count){limit=' limit '+Number(count);return builder;},
    range(start,end){limit=' limit '+(end-start+1);offset=' offset '+start;return builder;},
    then(resolve){return Promise.resolve(load()).then(resolve);},
    maybeSingle(){const result=load();return {...result,data:result.data?.[0]??null};},
    single(){return builder.maybeSingle();},
  };
  return builder;
}
const fileBytes=new Map();
const adapter={
  from,
  storage:{from:()=>({
    upload:async(name,bytes)=>{
      fileBytes.set(name,Buffer.from(bytes));
      sql('insert into storage.objects values ('+quote('gloa-finance-documents')+','+quote(name)+')');
      return {error:null};
    },
    remove:async names=>{
      for(const name of names){fileBytes.delete(name);sql('delete from storage.objects where name='+quote(name));}
      return {error:null};
    },
    download:async name=>({data:fileBytes.has(name)?new Blob([fileBytes.get(name)]):null,error:null}),
  })},
  async rpc(name,input={}){
    if(name==='read_cost_finance_basis_v1'){
      const between="occurred_on >= "+quote(input.p_from)+" and occurred_on < "+quote(input.p_to);
      const events=JSON.parse(sql("select coalesce(json_agg(e),'[]') from commercial_fixture_events e where "+between));
      const expenses=JSON.parse(sql("select coalesce(json_agg(e),'[]') from business_expenses e where "+between+
        " and not accounting_is_cancelled_v1('business_expense',e.id)"));
      return {data:{events,expenses,providerEvidence:[],subjects:[],coverage:[],months:[],generalCoverage:[],undatedEvents:0,undatedFulfilments:0},error:null};
    }
    if(name==='admin_manual_cancellation_status_v1'){
      const data=input.ids.filter(id=>sql('select accounting_is_cancelled_v1('+quote(input.subject)+','+quote(id)+')')==='t');
      return {data,error:null};
    }
    if(name==='admin_expense_cancellation_dates_v1')return {data:[],error:null};
    const values={
      admin_save_classified_expense_v1: [input.p_actor,JSON.stringify(input.p)],
      admin_accounting_document_v1: [input.p_actor,input.p_action,JSON.stringify(input.p)],
      admin_assign_classified_receipt_v1: [input.p_actor,input.p_document,input.p_category,input.p_order,JSON.stringify(input.p_expected),input.p_area,input.p_cost_category],
      admin_remove_document_only_v1: [input.actor,input.target,input.step,input.operation,input.verified_sha256],
      admin_archive_document_v1: [input.actor,input.target,input.verified_sha256],
      admin_discardable_archived_documents_v1: ['{'+(input.ids??[]).join(',')+'}'],
      admin_cancel_manual_position_v1:[input.actor,input.subject,input.target,input.reason],
    }[name];
    if(!values)return {data:null,error:null};
    const result=query('select to_jsonb(public.'+name+'('+values.map(quote).join(',')+'))');
    if(result.status!==0)return {data:null,error:{code:result.stderr.match(/ERROR:\s+([0-9A-Z]{5}):/)?.[1],
      message:result.stderr.match(/ERROR:\s+\w{5}:\s*([^\r\n]+)/)?.[1]??result.stderr}};
    return {data:result.stdout.trim()?JSON.parse(result.stdout):null,error:null};
  },
};
function handler(name){
  const file=new URL('../../app/api/admin/'+name+'/route.ts',import.meta.url);
  const localRequire=createRequire(file);
  const code=ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports={};
  vm.runInNewContext(code,{exports,URL,Request,Response,File,Buffer,Error,console,require(module){
    if(module.includes('adminActionRoute'))return {requireAdminIdentity:async()=>({ok:true,identity:{role:'owner'},session:{userId:actor}})};
    if(module.includes('supabaseAdmin'))return {getSupabaseAdmin:()=>adapter};
    return localRequire(module.startsWith('.')&&!path.extname(module)?module+'.ts':module);
  }});
  return exports.POST;
}
const handlers=Object.fromEntries(['finance','costs','documents'].map(name=>[name,handler(name)]));
async function request(name,body){
  const origin='http://local.invalid';
  const form=body instanceof FormData;
  return handlers[name](new Request(origin+'/api/admin/'+name,{method:'POST',
    headers:{origin,...(!form?{'content-type':'application/json'}:{})},body:form?body:JSON.stringify(body)}));
}
async function result(response,status=200){
  const data=await response.json();
  assert.equal(response.status,status,JSON.stringify(data));
  return data;
}

const commercial={period:'custom',from:'2026-11-01',to:'2026-11-30',action:'commercial_analysis',compare:'month'};
const report=await result(await request('finance',commercial));
assert.equal(report.metrics.income,288030);
assert.equal(report.metrics.fees,321);
assert.equal(report.comparison.metrics.income,452000);
assert.equal(report.metrics.result,null);
const business=await result(await request('finance',{...commercial,dataScope:'business'}));
const test=await result(await request('finance',{...commercial,dataScope:'test'}));
assert.equal(business.metrics.income,284000);
assert.equal(test.metrics.income,4030);
assert.equal(business.metrics.fees,321);
assert.equal(test.metrics.fees,321);
assert.equal((await result(await request('finance',{...commercial,period:'custom',from:'2026-11-01',to:'2027-03-31'}))).months.at(-1).month,[new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin'}).format(new Date()).slice(0,7),'2027-03'].sort()[0]);

const form=new FormData();
const original=sampleDocumentPdf('COMMERCIAL-1');
for(const [key,value] of Object.entries({action:'confirm_document',title:'Kaufmännischer Testbeleg',kind:'expense_receipt',
  issuer:'Testlieferant',invoiceNumber:'COMMERCIAL-1',currency:'EUR',grossCents:'7782',netCents:'6539',taxCents:'1243',
  issuedOn:'2026-09-06',direction:'expense',confirmed:'yes'}))form.set(key,value);
form.set('file',new File([original],'commercial.pdf',{type:'application/pdf'}));
const first=await result(await request('documents',form));
await result(await request('documents',{action:'cleanup_document',id:first.documentId,confirmed:true,mode:'document_only'}));
assert.equal(fileBytes.size,0);
const reentry=await result(await request('documents',form));
assert.notEqual(first.documentId,reentry.documentId);
const expense=await result(await request('documents',{action:'assign_expense_receipt',id:reentry.documentId,
  confirmed:true,category:'general',businessArea:'catering',costCategory:'ingredients',
  expected:{gross:7782,tax:1243,date:'2026-09-06'}}));
assert.equal(sql("select business_area||':'||cost_category from expense_classifications where expense_id="+quote(expense.id)),'catering:ingredients');
const associated=await result(await request('documents',{action:'list'}));
assert.equal(associated.linkedExpenses.find(row=>row.id===expense.id).cost_category,'ingredients');
await result(await request('documents',form),409);
assert.equal(fileBytes.size,1);
assert.deepEqual(Buffer.from(await (await request('documents',{action:'download',id:reentry.documentId})).arrayBuffer()),original);
assert.equal(createHash('sha256').update(original).digest('hex'),
  sql('select file_sha256 from documents where id='+quote(reentry.documentId)));
const journalQuery={period:'custom',from:'2026-09-01',to:'2026-09-30',includeExpenses:true};
const historicalJournal=await result(await request('finance',{...journalQuery,action:'export',journal:true}));
assert.ok(historicalJournal.expenses.some(row=>row.cancelled===true));
const classifiedJournal=await result(await request('finance',{...journalQuery,action:'export',journal:true,businessArea:'catering',costCategory:'ingredients'}));
assert.deepEqual(classifiedJournal.expenses.map(row=>row.id),[expense.id]);
assert.equal(classifiedJournal.events.length,0);
console.log('Finance comparison, test fees, journal filters and cancellations, receipt assignment, deletion and re-entry PASS');

const bridge=createServer(async(req,res)=>{
  try{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const origin='http://127.0.0.1:'+bridge.address().port;
    const target=handlers[req.url.split('/').at(-1)];
    if(!target){res.writeHead(404);res.end();return;}
    const reply=await target(new Request(origin+req.url,{method:'POST',
      headers:{'content-type':req.headers['content-type'],origin},body:Buffer.concat(chunks)}));
    res.writeHead(reply.status,Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  }catch(error){res.writeHead(500);res.end(String(error));}
});
await new Promise(resolve=>bridge.listen(0,'127.0.0.1',resolve));
try{
  const child=spawn(process.execPath,[fileURLToPath(new URL('./commercial-finance-browser.mjs',import.meta.url)),String(bridge.address().port)],
    {env:process.env,stdio:'inherit',windowsHide:true});
  assert.equal(await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);}),0);
  assert.equal(sql("select count(*) from expense_classifications c join business_expenses e on e.id=c.expense_id where e.description like 'Browser-Kosten %'"),String(Object.keys(COST_CATEGORIES).length));
  assert.equal(sql("select count(*) from expense_classifications c join business_expenses e on e.id=c.expense_id where e.description like 'Browser-Kosten %' and e.order_id is not null"),'0');
  assert.equal(sql("select sum(gross_cents) from business_expenses where description like 'Browser-Kosten %'"),'27000');
  assert.equal(sql("select count(distinct metadata->>'costCategory') from admin_activity_log a join business_expenses e on e.id::text=a.entity_id where a.action='expense_classified' and e.description like 'Browser-Kosten %'"),String(Object.keys(COST_CATEGORIES).length));
  console.log('Twenty categories, persisted classification and 270.00 EUR test expense sum PASS');
}finally{await new Promise(resolve=>bridge.close(resolve));}
