import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
import { uuid } from '../lib/adminPortalModel.ts';
import {sampleDocumentPdf} from './helpers/sampleDocumentPdf.mjs';
import {financeRouteHandlers,emptyDashboardQuery} from './helpers/dashboardFinanceRoutes.mjs';
import { summarizeExpenseEvidence } from '../lib/adminFinanceOverview.ts';
import { buildFinanceSummary } from '../lib/financeSummary.ts';
import { portalPeriod, summarizeLedger } from '../lib/adminPortalFinance.ts';

const bin = process.env.GLOA_LOCAL_PG_BIN ?? 'C:/Program Files/PostgreSQL/17/bin';
const sql = name => readFileSync(new URL('../supabase/migrations/'+name,import.meta.url),'utf8');
const actor='00000000-0000-4000-8000-000000000001';
const viewer='00000000-0000-4000-8000-000000000002';
const september='00000000-0000-4000-8000-000000000011';
const october='00000000-0000-4000-8000-000000000012';
const existing='00000000-0000-4000-8000-000000000021';

test('transaction links a saved receipt exactly once and exposes the expense through existing finance readers', {
  skip:!existsSync(path.join(bin,'initdb.exe')),
}, async () => {
  const parent=realpathSync(tmpdir());
  const dir=mkdtempSync(path.join(parent,'gloa-expense-test-'));
  const fixturePort=process.env.GLOA_DOCUMENT_TEST_POSTGRES_PORT;
  const data=path.join(dir,'data');
  const server=createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=fixturePort?Number(fixturePort):server.address().port;
  await new Promise(resolve=>server.close(resolve));
  const env={SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:process.env.TEMP,TMP:process.env.TMP,PGCLIENTENCODING:'UTF8'};
  const args=['-X','-h','127.0.0.1','-p',String(port),'-U',fixturePort?'postgres':'gloa_fixture','-d',fixturePort?'gloa_document_acceptance':'postgres','-v','ON_ERROR_STOP=1','-v','VERBOSITY=verbose','-At'];
  const run=(cmd,opts,input)=>spawnSync(path.join(bin,cmd+'.exe'),opts,{input,env,encoding:'utf8',windowsHide:true,timeout:30000});
  const ok=result=>{ assert.equal(result.status,0,result.stderr||result.error?.message); return result.stdout.trim(); };
  const query=input=>run('psql',args,input);
  const exec=input=>ok(query(input));
  let postgres;
  try {
    if(!fixturePort){
    ok(run('initdb',['-D',data,'-U','gloa_fixture','--auth=trust','--encoding=UTF8','--no-locale']));
    const log=path.join(dir,'postgres.log');
    const descriptor=openSync(log,'w');
    try {
      postgres=spawn(path.join(bin,'postgres.exe'),['-D',data,'-h','127.0.0.1','-p',String(port)],{
        env, windowsHide:true, stdio:['ignore',descriptor,descriptor],
      });
    } finally { closeSync(descriptor); }
    for(let attempt=0;attempt<60;attempt++){
      if(query('select 1').status===0) break;
      if(postgres.exitCode!==null||attempt===59) throw Error(readFileSync(log,'utf8'));
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    }
    const serverData=realpathSync(exec("select current_setting('data_directory')"));
    if(fixturePort){
      assert.match(path.basename(serverData),/^gloa-doc-save-test-/);
      assert.equal(exec("select count(*) from pg_tables where schemaname='public'"),'0');
    }else assert.equal(serverData.toLowerCase(),realpathSync(data).toLowerCase());
    exec(`
      ${['anon','authenticated','service_role'].filter(role=>!fixturePort||exec("select count(*) from pg_roles where rolname='"+role+"'")==='0').map(role=>'create role '+role+';').join(' ')}
      create table public.admin_users(user_id uuid, is_active boolean, role text);
      insert into public.admin_users values ('${actor}',true,'admin'),('${viewer}',true,'viewer');
      create table public.orders(id uuid primary key, customer_type text);
      create schema auth; create table auth.users(id uuid primary key);
      create table public.annual_plans(id uuid primary key);
      create table public.b2b_supply_agreements(id uuid primary key);
      create table public.creators(id uuid primary key);
      create table public.financial_events(id uuid primary key,kind text);
      insert into public.financial_events values(gen_random_uuid(),'order_payment'),(gen_random_uuid(),'payment_fee');
      create table public.documents(id uuid primary key,kind text,title text,issued_on date,issuer text,gross_cents int,
        tax_cents int,net_cents int,currency text,payment_status text,cleanup_operation_id uuid,storage_path text);
      create table public.business_expenses(id uuid primary key default gen_random_uuid(), occurred_on date, category text,order_id uuid,
        description text,gross_cents int,vat_cents int,channel text,payment_status text,vendor text,note text,created_by uuid);
      create table public.document_links(document_id uuid references public.documents on delete cascade,subject_type text,subject_id uuid, primary key(document_id,subject_type,subject_id));
      create table public.admin_activity_log(module text,action text,entity_type text,entity_id text,operation_id uuid,metadata jsonb,created_at timestamptz default now());
      create function public.record_admin_activity(uuid,text,text,text,text,text,uuid,jsonb) returns void
        language sql as $$insert into public.admin_activity_log values($2,$3,$4,$5,$7,$8)$$;
      insert into public.documents values
        ('${september}','expense_receipt','Synthetic receipt','2026-09-30','Supplier',5988,null,null,'EUR','paid',null,'original.pdf'),
        ('${october}','expense_receipt','Synthetic receipt','2026-10-01','Supplier',11900,1900,10000,'EUR',null,null,'oct.pdf');
      insert into public.business_expenses values
        ('${existing}','2026-10-01','general',null,'Existing expense',11900,1900,'internal','paid',null,null,'${actor}');
    `);
    // Load the actual production writer bodies against the isolated fixture schema.
    exec(sql('071_business_expenses.sql').match(/create or replace function public.admin_record_business_expense\([\s\S]*?\n\$\$;/)[0]);
    exec(sql('20261121222948_accounting_document_completion.sql').match(/create function public.admin_accounting_document_v1\([\s\S]*?\n\$\$;/)[0]);
    exec(sql('20261122011232_accounting_manual_cancellation.sql').match(/create function public.accounting_is_cancelled_v1\([\s\S]*?\n\$\$;/)[0]);
    exec(sql('20261128180000_expense_receipt_assignment.sql'));

    assert.equal(exec("select has_function_privilege('authenticated','public.admin_assign_expense_receipt_v1(uuid,uuid,uuid,text,uuid,jsonb)','execute')"),'f');
    const assign=(id,expense='null',who=actor,gross=id===september?5988:11900)=>
      "select public.admin_assign_expense_receipt_v1('"+who+"','"+id+"',"+expense+",'general',null,'"+
        JSON.stringify({gross,tax:id===september?null:1900,date:id===september?'2026-09-30':'2026-10-01'})+"')";
    assert.match(query(assign(september,'null',viewer)).stderr,/expense_receipt_forbidden/);
    assert.match(query(assign(september,'null',actor,1)).stderr,/expense_receipt_changed/);
    assert.match(query(assign(october)).stderr,/expense_receipt_matching_expense/);
    assert.equal(exec(assign(october,"'"+existing+"'")),existing);

    const parallel=statement=>new Promise((resolve,reject)=>{
      const child=spawn(path.join(bin,'psql.exe'),args,{env,windowsHide:true});
      let out='',err='';
      child.stdout.on('data',chunk=>out+=chunk);
      child.stderr.on('data',chunk=>err+=chunk);
      child.on('error',reject);
      child.on('close',code=>code===0?resolve(out.trim()):reject(Error(err)));
      child.stdin.end(statement);
    });
    const [first,second]=await Promise.all([parallel(assign(september)),parallel(assign(september))]);
    assert.equal(first,second);
    assert.equal(exec(assign(september)),first);
    assert.match(query(assign(september,"'"+existing+"'")).stderr,/already_accounted/);
    assert.match(query("insert into document_links select '"+september+"','financial_event',id from financial_events limit 1").stderr,/already_accounted/);
    assert.equal(exec("select count(*) from financial_events"),'2');
    assert.equal(exec("select count(*) from admin_activity_log where action='expense_recorded'"),'1');
    assert.equal(exec("select count(*) from admin_activity_log where action='document_linked'"),'2');
    assert.equal(exec("select payment_status||':'||storage_path from documents where id='"+september+"'"),'paid:original.pdf');

    for(const [kind,expected] of [['month',5988],['year',17888]]) {
      const {from,to}=portalPeriod({period:kind},new Date('2026-09-15T12:00:00Z'));
      const range="occurred_on>='"+from+"' and occurred_on<'"+to+"'";
      const expenses=JSON.parse(exec("select json_agg(e) from business_expenses e where "+range));
      const recorded=expenses.find(row=>row.id===first);
      assert.equal(recorded.payment_status,'open');
      assert.equal(recorded.vat_cents,null);
      const docs=JSON.parse(exec("select json_agg(d) from documents d where issued_on>='"+from+"' and issued_on<'"+to+"'"));
      const links=JSON.parse(exec("select json_agg(document_id) from document_links where subject_type='business_expense'"));
      const evidence=summarizeExpenseEvidence(docs,expenses,new Set(links));
      assert.equal(evidence.receipts.linked,kind==='month'?1:2);
      assert.equal(evidence.receipts.grossCents,expected);
      assert.equal(evidence.expenses.grossCents,expected);
      assert.equal(evidence.open.grossCents,5988);
      assert.equal(evidence.expenses.taxCents,null);
      const costView=buildFinanceSummary({period:{from,to:kind==='month'?'2026-09-30':'2026-12-31'},orders:[],
        expenses:expenses.map(row=>({id:row.id,occurredOn:row.occurred_on,category:row.category,orderId:row.order_id,
          grossCents:row.gross_cents,vatCents:row.vat_cents,channel:row.channel,paymentStatus:row.payment_status}))});
      assert.equal(costView.byChannel.internal.generalCents,expected);
      assert.equal(costView.openExpenses.cents,5988);
      const ledger=summarizeLedger([{kind:'order_payment',direction:'inflow',gross_cents:500,channel:'b2c'}],expenses);
      assert.equal(ledger.incomeCents,500);
      assert.equal(ledger.generalCostCents,expected);
    }

    exec(`
      update admin_users set role='owner' where user_id='${actor}';
      alter table documents add column external_reference text, add column note text,add column file_sha256 text,add column invoice_number text;
      alter table business_expenses add column b2b_delivery_id uuid,add column creator_commission_id uuid,add column ugc_assignment_id uuid;
      create table gloa_invoice_register(document_id uuid references documents);
      create table creator_payout_events(evidence_document_id uuid references documents);
      create table manual_b2b_deliveries(proof_id uuid references documents);
      create table b2b_deliveries(id uuid,order_id uuid);
      create table direct_cost_coverage(business_expense_id uuid references business_expenses,cost_class text,order_id uuid,b2b_delivery_id uuid);
      create table finance_sync_sources(expense_id uuid references business_expenses);
      create table finance_sync_periods(month date,status text);
      create table general_cost_period_coverage(period_start date);
      create schema storage;
      create table storage.buckets(id text,public boolean);
      create table storage.objects(bucket_id text,name text);
      insert into storage.buckets values ('gloa-finance-documents',false);
    `);
    exec(sql('20261121230235_accounting_document_cleanup.sql').split('create function public.admin_document_cleanup_v1')[0]
      .replace('begin;','').replace('alter table public.documents add column cleanup_operation_id uuid;',''));
    exec(sql('20261126003453_synthetic_expense_receipt_cleanup.sql').match(/create function public.guard_document_cleanup_reference\([\s\S]*?\n\$\$;/)[0]);
    for(const trigger of sql('20261126003453_synthetic_expense_receipt_cleanup.sql')
      .matchAll(/create trigger (?:invoice|creator_payout)_document_cleanup_guard[^;]+;/g)) exec(trigger[0]);
    const cleaned='00000000-0000-4000-8000-000000000030';
    const draft='00000000-0000-4000-8000-000000000031';
    const historical='00000000-0000-4000-8000-000000000032';
    const duplicate='00000000-0000-4000-8000-000000000033';
    const checksum='a'.repeat(64);
    const objectPath=id=>id+'/original.pdf';
    const reason='synthetic-original:'+checksum+' | This fixture is synthetic and needs no retention';
    const cleanup=(id,step='start',operation='null',who=actor,proof=reason)=>
      `select public.admin_document_cleanup_v1('${who}','${id}','${step}','${proof}',${operation})`;
    const expenseFrom=(id,gross,tax,date)=>
      `select public.admin_assign_expense_receipt_v1('${actor}','${id}',null,'general',null,'${JSON.stringify({gross,tax,date})}')`;
    exec(`
      insert into documents(id,kind,title,issued_on,gross_cents,currency,storage_path,file_sha256) values
        ('${cleaned}','expense_receipt','Mistaken receipt','2026-09-10',2000,'EUR','${objectPath(cleaned)}','${checksum}'),
        ('${draft}','other','Unlinked draft',null,null,null,'${objectPath(draft)}','${checksum}'),
        ('${historical}','expense_receipt','Historical receipt','2026-09-11',3300,'EUR','${objectPath(historical)}','${checksum}'),
        ('${duplicate}','expense_receipt','Duplicate receipt','2026-10-01',11900,'EUR','${objectPath(duplicate)}','${checksum}');
      update documents set file_sha256='${checksum}',storage_path=id::text||'/original.pdf' where id in ('${september}','${october}');
      update documents set issuer='Supplier',invoice_number='R-10',net_cents=10000,tax_cents=1900
        where id in ('${october}','${duplicate}');
      insert into storage.objects select 'gloa-finance-documents',storage_path from documents where file_sha256 is not null;
    `);
    const historicalExpense=exec(expenseFrom(historical,3300,null,'2026-09-11'));
    exec(`update business_expenses set payment_status='paid' where id='${historicalExpense}'`);
    exec(sql('20261129230000_document_cleanup_owned_expense.sql'));
    exec('alter table documents add column mime_type text, add column byte_size int');
    exec(sql('20261130000000_document_cleanup_confirmation.sql'));
    const confirm=(id,step='start',operation='null',who=actor)=>
      `select public.admin_document_cleanup_confirmed_v1('${who}','${id}','${step}',${operation})`;
    const empty='00000000-0000-4000-8000-000000000034';
    exec(`insert into documents(id,kind,title,storage_path) values ('${empty}','other','Empty registration','${objectPath(empty)}');
      select public.record_admin_activity('${actor}','documents','document_registered','document','${empty}','fixture',gen_random_uuid(),'{}');`);
    assert.match(query(confirm(empty,'start','null',viewer)).stderr,/cleanup_forbidden/);
    exec(`insert into storage.objects values ('gloa-finance-documents','${objectPath(empty)}')`);
    assert.match(query(confirm(empty)).stderr,/cleanup_review_required/);
    exec(`delete from storage.objects where name='${objectPath(empty)}'`);
    exec(`insert into document_links values ('${empty}','order','${existing}')`);
    assert.match(query(confirm(empty)).stderr,/cleanup_draft_linked/);
    exec(`delete from document_links where document_id='${empty}'`);
    assert.deepEqual(JSON.parse(exec(confirm(empty))),{completed:true,expense_removed:false});
    assert.equal(exec(`select count(*) from documents where id='${empty}'`),'0');
    assert.match(query(confirm(draft)).stderr,/cleanup_review_required/);
    const automatic=exec(expenseFrom(cleaned,2000,null,'2026-09-10'));
    assert.match(query(confirm(cleaned)).stderr,/cleanup_draft_linked/);
    assert.match(query(cleanup(cleaned,'start','null',viewer)).stderr,/cleanup_forbidden/);
    assert.match(query(cleanup(october)).stderr,/expense_origin_unknown/);
    assert.match(query(cleanup(september)).stderr,/payment_review_required/);
    exec("insert into general_cost_period_coverage values ('2026-09-01')");
    assert.match(query(cleanup(cleaned)).stderr,/period_protected/);
    exec('delete from general_cost_period_coverage');
    exec(`insert into document_links values ('${draft}','business_expense','${automatic}')`);
    assert.match(query(cleanup(cleaned)).stderr,/expense_shared/);
    exec(`delete from document_links where document_id='${draft}'`);
    const started=JSON.parse(exec(cleanup(cleaned)));
    assert.equal(started.object_present,true);
    const op="'"+started.operation+"'";
    assert.equal(JSON.parse(exec(cleanup(cleaned,'failed',op))).completed,false);
    assert.equal(JSON.parse(exec(cleanup(cleaned,'finish',op))).completed,false);
    assert.match(query(`update business_expenses set gross_cents=5 where id='${automatic}'`).stderr,/cleanup_pending/);
    assert.match(query(`insert into document_links values ('${draft}','business_expense','${automatic}')`).stderr,/cleanup_pending/);
    assert.match(query("insert into finance_sync_periods values ('2026-09-01','closed')").stderr,/cleanup_pending/);
    assert.equal(exec(`select count(*) from documents where id='${cleaned}'`),'1');
    exec(`delete from storage.objects where name='${objectPath(cleaned)}'`);
    assert.equal(JSON.parse(exec(cleanup(cleaned,'failed',op))).completed,false);
    exec(`insert into document_links values ('${draft}','order','${existing}')`);
    const blockedUpdate=(statement)=>assert.match(query(statement).stderr,/document_cleanup_pending/);
    blockedUpdate(`update document_links set document_id='${draft}',subject_type='order',subject_id='${existing}' where document_id='${cleaned}'`);
    blockedUpdate(`update document_links set document_id='${cleaned}' where document_id='${draft}'`);
    blockedUpdate(`update document_links set subject_type='business_expense',subject_id='${automatic}' where document_id='${draft}'`);
    assert.equal(exec(`select count(*) from document_links where document_id='${cleaned}' and subject_id='${automatic}'`),'1');
    exec(`delete from document_links where document_id='${draft}'`);
    const resumed=JSON.parse(exec(confirm(cleaned)));
    assert.equal(resumed.operation,started.operation);
    assert.equal(resumed.object_present,false);
    assert.deepEqual(JSON.parse(exec(confirm(cleaned,'finish',op))),{completed:true,expense_removed:true});
    assert.equal(exec(`select count(*) from document_links where document_id='${cleaned}' or subject_id='${automatic}'`),'0');
    assert.equal(exec(`select count(*) from documents where id='${cleaned}'`),'0');
    assert.equal(exec("select sum(gross_cents) from business_expenses"),'21188');
    assert.equal(exec("select count(*) from financial_events"),'2');
    assert.match(query(cleanup(historical)).stderr,/payment_review_required/);
    const attested='no-separate-payment | '+reason;
    exec(`insert into finance_sync_sources values ('${historicalExpense}')`);
    assert.match(query(cleanup(historical,'start','null',actor,attested)).stderr,/expense_protected/);
    exec(`delete from finance_sync_sources where expense_id='${historicalExpense}'`);
    const historicalOp=JSON.parse(exec(cleanup(historical,'start','null',actor,attested))).operation;
    exec(`delete from storage.objects where name='${objectPath(historical)}'`);
    assert.equal(JSON.parse(exec(cleanup(historical,'finish',"'"+historicalOp+"'"))).expense_removed,true);
    assert.equal(exec("select sum(gross_cents) from business_expenses"),'17888');
    const remaining=JSON.parse(exec('select json_agg(e) from business_expenses e'));
    const survivingReceipts=JSON.parse(exec("select json_agg(d) from documents d where kind='expense_receipt'"));
    const survivingLinks=JSON.parse(exec("select json_agg(document_id) from document_links where subject_type='business_expense'"));
    const refreshed=summarizeExpenseEvidence(survivingReceipts,remaining,new Set(survivingLinks));
    assert.equal(refreshed.expenses.grossCents,17888);
    assert.equal(refreshed.receipts.grossCents,29788);
    assert.equal(refreshed.expenses.count,2);
    assert.equal(summarizeLedger([],remaining).generalCostCents,17888);
    const draftOp=JSON.parse(exec(cleanup(draft))).operation;
    exec(`delete from storage.objects where name='${objectPath(draft)}'`);
    assert.deepEqual(JSON.parse(exec(cleanup(draft,'finish',"'"+draftOp+"'"))),{completed:true,expense_removed:false});
    const duplicateExpense=exec(expenseFrom(duplicate,11900,1900,'2026-10-01'));
    const duplicateReason='no-separate-payment | duplicate-original:'+checksum+':'+october+' | Verified duplicate without separate payment';
    exec(`update documents set payment_status='paid' where id='${duplicate}'`);
    assert.match(query(cleanup(duplicate,'start','null',actor,duplicateReason.replace(october,draft))).stderr,/duplicate_unverified/);
    assert.match(query(cleanup(duplicate,'start','null',actor,duplicateReason.replace('no-separate-payment | ',''))).stderr,/duplicate_unverified/);
    const documentReferences=[['gloa_invoice_register','document_id'],['creator_payout_events','evidence_document_id'],['manual_b2b_deliveries','proof_id']];
    const expenseReferences=[['direct_cost_coverage','business_expense_id'],['finance_sync_sources','expense_id']];
    const septemberExpense=exec(`select subject_id from document_links where document_id='${september}' and subject_type='business_expense'`);
    for(const [table] of documentReferences) exec(`insert into ${table} values ('${october}'),('${september}')`);
    for(const [table] of expenseReferences) exec(`insert into ${table} values ('${existing}'),('${septemberExpense}')`);
    const duplicateOp=JSON.parse(exec(cleanup(duplicate,'start','null',actor,duplicateReason))).operation;
    assert.match(query(cleanup(october)).stderr,/retained_original/);
    assert.match(query(`update business_expenses set gross_cents=1 where id='${existing}'`).stderr,/cleanup_pending/);
    exec(`delete from storage.objects where name='${objectPath(duplicate)}'`);
    for(const [references,retained,unrelated] of [[documentReferences,october,september],[expenseReferences,existing,septemberExpense]]) {
      for(const [table,column] of references) {
        blockedUpdate(`update ${table} set ${column}='${unrelated}' where ${column}='${retained}'`);
        blockedUpdate(`update ${table} set ${column}='${retained}' where ${column}='${unrelated}'`);
        assert.equal(exec(`select count(*) from ${table} where ${column}='${retained}'`),'1');
      }
    }
    blockedUpdate(`update document_links set document_id='${september}',subject_type='order' where document_id='${october}'`);
    assert.equal(JSON.parse(exec(cleanup(duplicate,'finish',"'"+duplicateOp+"'"))).expense_removed,true);
    assert.equal(exec(`select count(*) from business_expenses where id='${duplicateExpense}'`),'0');
    assert.equal(exec(`select count(*) from storage.objects where name='${objectPath(october)}'`),'1');
    assert.equal(exec("select sum(gross_cents) from business_expenses"),'17888');
    assert.equal(exec("select count(*) from admin_activity_log where action='document_cleanup_completed'"),'5');

    // Legacy storage rows may lack a recorded checksum. Keep the checksummed
    // copy and use the real route to compare both files before authorizing.
    const files=new Map();
    const fixtureId=n=>'00000000-0000-4000-8000-0000000000'+n;
    const quote=value=>value==null?'null':"'"+String(value).replaceAll("'","''")+"'";
    const createPdfPair=(kind,legacy,original,gross=null)=>{
      const bytes=Buffer.from('%PDF-1.4\n1 0 obj\n<</Type /Catalog>>\nendobj\n% '+legacy+'\n%%EOF\n');
      const hash=createHash('sha256').update(bytes).digest('hex');
      for(const [id,checksum] of [[legacy,null],[original,hash]]){
        files.set(objectPath(id),bytes);
        exec(`insert into documents(id,kind,title,storage_path,file_sha256,mime_type,byte_size,issued_on,currency,gross_cents,issuer,invoice_number)
          values ('${id}','${kind}','PDF fixture','${objectPath(id)}',${quote(checksum)},'application/pdf',${bytes.length},
            ${gross===null?'null':"'2026-10-04'"},${gross===null?'null':"'EUR'"},${quote(gross)},
            ${gross!==null&&checksum?"'Fixture supplier'":'null'},${gross!==null&&checksum?quote(original):'null'});
          insert into storage.objects values ('gloa-finance-documents','${objectPath(id)}');`);
      }
      return bytes;
    };
    const documentCopy=fixtureId(40),documentOriginal=fixtureId(41),expenseCopy=fixtureId(42),expenseOriginal=fixtureId(43);
    createPdfPair('other',documentCopy,documentOriginal);
    createPdfPair('expense_receipt',expenseCopy,expenseOriginal,2400);
    const expenseCopyId=exec(expenseFrom(expenseCopy,2400,null,'2026-10-04'));
    const retainedExpenseId=exec(expenseFrom(expenseOriginal,2400,null,'2026-10-04'));
    exec('create unique index test_document_checksum on documents(file_sha256) where id::text like \'%00000000004_%\'');
    exec(sql('20261122011232_accounting_manual_cancellation.sql').match(/create function public.admin_cancel_manual_position_v1\([\s\S]*?\n\$\$;/)[0]);
    exec(sql('20261130010000_document_archive_and_correction.sql'));
    exec(sql('20261130020000_owner_document_expense_correction.sql'));
    exec(sql('20261130030000_document_discard_and_expense_history.sql'));
    let browserListIds=[];
    let failUpload=false;
    let failRemovalPath;
    const api={
      from:()=>({select:()=>({eq:(column,value)=>({maybeSingle:async()=>{
        assert.ok(['id','file_sha256'].includes(column));
        const row=exec(`select to_jsonb(d) from documents d where ${column}=${quote(value)}`);
        return {data:row?JSON.parse(row):null,error:null};
      }})})}),
      storage:{from:()=>({
        download:async name=>({data:files.has(name)?new Blob([files.get(name)]):null,error:null}),
        upload:async(name,bytes)=>{
          if(failUpload)return {error:{message:'fixture storage failure'}};
          files.set(name,Buffer.from(bytes));
          exec(`insert into storage.objects values ('gloa-finance-documents',${quote(name)})`);
          return {error:null};
        },
        remove:async names=>{
          if(names.includes(failRemovalPath))return {error:{message:'fixture storage failure'}};
          for(const name of names){files.delete(name);exec(`delete from storage.objects where name=${quote(name)}`);}
          return {error:null};
        },
      })},
      rpc:async(name,args)=>{
        if(name==='admin_manual_cancellation_status_v1')
          return {data:args.ids.filter(id=>exec(`select public.accounting_is_cancelled_v1('business_expense',${quote(id)})`)==='t'),error:null};
        if(name==='admin_discardable_archived_documents_v1'){
          const result=exec(`select to_jsonb(public.admin_discardable_archived_documents_v1(array[${args.ids.map(quote).join(',')}]::uuid[]))`);
          return {data:JSON.parse(result),error:null};
        }
        if(['admin_accounting_document_v1','admin_assign_expense_receipt_v1'].includes(name)){
          const values=name==='admin_assign_expense_receipt_v1'
            ? [args.p_actor,args.p_document,args.p_expense,args.p_category,args.p_order,JSON.stringify(args.p_expected)]
            : [args.p_actor,args.p_action,JSON.stringify(args.p)];
          const result=query(`select public.${name}(${values.map(quote).join(',')})`);
          if(result.status===0&&args.p_action==='create'&&browserListIds.length)browserListIds.push(result.stdout.trim());
          return result.status===0?{data:result.stdout.trim(),error:null}:{error:{
            code:result.stderr.match(/ERROR:\s+([0-9A-Z]{5}):/)?.[1],message:result.stderr}};
        }
        assert.ok(['admin_remove_document_only_v1','admin_archive_document_v1','admin_correct_document_expense_v1'].includes(name));
        const params=name==='admin_correct_document_expense_v1'?[args.actor,args.target]
          :name==='admin_archive_document_v1'?[args.actor,args.target,args.verified_sha256]
          :[args.actor,args.target,args.step,args.operation,args.verified_sha256];
        const result=query(`select public.${name}(${params.map(quote).join(',')})`);
        if(result.status!==0)return {error:{code:'55000',message:result.stderr.match(/document_(?:cleanup|correction)_[a-z_]+/)?.[0]}};
        return {data:JSON.parse(result.stdout.trim()),error:null};
      },
    };
    const source=readFileSync(new URL('../app/api/admin/documents/route.ts',import.meta.url),'utf8');
    const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const exports={};
    const require=createRequire(import.meta.url);
    vm.runInNewContext(code,{exports,Response,Buffer,Error,URL,File,console,require(name){
      if(name.includes('adminActionRoute'))return {requireAdminIdentity:async()=>({ok:true,identity:{role:'owner'},session:{userId:actor}})};
      if(name.includes('supabaseAdmin'))return {getSupabaseAdmin:()=>api};
      if(name.includes('adminPortalModel'))return {uuid};
      if(name.includes('adminPortalRead'))return {readPortalPages:async(_,table,filter)=>{
        assert.ok(['documents','document_links','business_expenses','financial_events','orders'].includes(table));
        if(['business_expenses','financial_events','orders'].includes(table)){
          const ids=filter({in:(_column,values)=>values});
          return JSON.parse(exec(`select coalesce(json_agg(t),'[]') from ${table} t where id in (${ids.map(quote).join(',')})`));
        }
        const idField=table==='documents'?'id':'document_id';
        if(!browserListIds.length)return JSON.parse(exec(`select coalesce(json_agg(t),'[]') from ${table} t`));
        return JSON.parse(exec(`select coalesce(json_agg(t),'[]') from ${table} t where ${idField} in (${browserListIds.map(quote).join(',')})`));
      }};
      if(name.endsWith('/commercialCostsRead.ts'))return {classifyExpenses:async(_,rows)=>rows};
    return require(name.replace('../../../../lib/','../lib/'));
    }});
    const remove=(id,mode='document_only')=>exports.POST(new Request('http://local.invalid/api/admin/documents',{method:'POST',
      headers:{'content-type':'application/json',origin:'http://local.invalid'},
      body:JSON.stringify({action:'cleanup_document',id,confirmed:true,mode})}));
    assert.equal(exec("select has_function_privilege('authenticated','public.admin_archive_document_v1(uuid,uuid,text)','execute')"),'f');
    assert.match(query(`select public.admin_archive_document_v1('${viewer}','${documentCopy}',null)`).stderr,/cleanup_forbidden/);
    assert.deepEqual(await (await remove(documentCopy)).json(),{ok:true,expenseRemoved:false});
    assert.equal(files.has(objectPath(documentCopy)),false);
    assert.equal(exec(`select count(*) from documents where id='${documentCopy}'`),'0');
    assert.ok(files.has(objectPath(documentOriginal)));
    const expenseHash=createHash('sha256').update(files.get(objectPath(expenseCopy))).digest('hex');
    assert.match(query(`begin;
      select public.record_admin_activity('${actor}','finance','expense_payment_status_changed',
        'business_expense','${expenseCopyId}','fixture',gen_random_uuid(),'{"before":"paid","after":"open"}');
      select public.admin_document_cleanup_confirmed_v1('${actor}','${expenseCopy}','start',null,'${expenseHash}');`).stderr,
      /cleanup_payment_review_required/);
    assert.deepEqual(await (await remove(expenseCopy)).json(),{ok:true,archived:true,expenseCancelled:false});
    assert.ok(files.has(objectPath(expenseCopy)));
    assert.equal(exec(`select public.accounting_is_cancelled_v1('business_expense','${expenseCopyId}')`),'f');
    assert.deepEqual(await (await remove(expenseCopy,'correct_expense')).json(),{ok:true,archived:true,expenseCancelled:true});
    assert.ok(files.has(objectPath(expenseOriginal)));
    assert.equal(exec(`select count(*) from document_links where document_id='${expenseCopy}'`),'1');
    assert.equal(exec(`select count(*) from business_expenses where id='${retainedExpenseId}'`),'1');
    assert.equal(exec("select sum(gross_cents) from business_expenses where not public.accounting_is_cancelled_v1('business_expense',id)"),'20288');
    assert.equal(exec('select count(*) from financial_events'),'2');

    const correction=fixtureId(44),correctionOriginal=fixtureId(45);
    createPdfPair('expense_receipt',correction,correctionOriginal,2800);
    const corrected=exec(expenseFrom(correction,2800,null,'2026-10-04'));
    exec(expenseFrom(correctionOriginal,2800,null,'2026-10-04'));
    exec(`update documents set note='Original file plus unique internal note' where id='${correction}'`);
    exec(`update business_expenses set channel='event' where id='${corrected}'`);
    assert.deepEqual(await (await remove(correction,'correct_expense')).json(),{ok:true,archived:true,expenseCancelled:true});
    assert.ok(files.has(objectPath(correction)));
    assert.ok(files.has(objectPath(correctionOriginal)));
    assert.equal(exec(`select public.accounting_is_cancelled_v1('business_expense','${corrected}')`),'t');
    assert.equal(exec(`select count(*) from document_links where document_id='${correction}'`),'1');
    assert.match(query(`update documents set title='changed' where id='${correction}'`).stderr,/archived_read_only/);
    assert.match(query(`delete from document_links where document_id='${correction}'`).stderr,/archived_read_only/);
    assert.deepEqual(await (await remove(correction,'correct_expense')).json(),{ok:true,archived:true,expenseCancelled:true});
    assert.equal(exec(`select count(*) from admin_activity_log where action='document_archived' and entity_id='${correction}'`),'1');

    const paid=fixtureId(46),paidOriginal=fixtureId(47),edited=fixtureId(48),editedOriginal=fixtureId(49);
    createPdfPair('expense_receipt',paid,paidOriginal,2900);
    const paidExpense=exec(expenseFrom(paid,2900,null,'2026-10-04'));
    exec(expenseFrom(paidOriginal,2900,null,'2026-10-04'));
    exec(`update business_expenses set payment_status='paid' where id='${paidExpense}'`);
    createPdfPair('expense_receipt',edited,editedOriginal,3100);
    const editedExpense=exec(expenseFrom(edited,3100,null,'2026-10-04'));
    exec(expenseFrom(editedOriginal,3100,null,'2026-10-04'));
    exec(`update business_expenses set gross_cents=3200 where id='${editedExpense}'`);
    const payment=exec("select id from financial_events where kind='order_payment'");
    exec(`insert into document_links values ('${documentOriginal}','financial_event','${payment}')`);
    for(const id of [paid,edited,documentOriginal]){
      assert.deepEqual(await (await remove(id)).json(),{ok:true,archived:true,expenseCancelled:false});
      assert.equal(exec(`select count(*) from documents where id='${id}' and archived_at is not null`),'1');
    }
    assert.equal(exec(`select count(*) from document_links where document_id='${documentOriginal}' and subject_id='${payment}'`),'1');
    assert.equal(exec('select count(*) from financial_events'),'2');
    for(const id of [edited,documentOriginal])assert.equal((await remove(id,'correct_expense')).status,409);
    const effectiveExpenses=JSON.parse(exec("select json_agg(e) from business_expenses e where not public.accounting_is_cancelled_v1('business_expense',id)"));
    assert.equal(summarizeLedger([],effectiveExpenses).generalCostCents,35188);

    const vista=fixtureId(50),secondVista=fixtureId(51);
    exec(`insert into documents(id,kind,title,issued_on,invoice_number,gross_cents,net_cents,tax_cents,currency,payment_status,storage_path,file_sha256) values
      ('${vista}','expense_receipt','Vistaprint','2026-09-06','0238751401',7782,6539,1243,'EUR',null,'${objectPath(vista)}','${'b'.repeat(64)}'),
      ('${secondVista}','expense_receipt','Vistaprint zweite Rechnung','2026-09-08','0238805160',3494,2936,558,'EUR','paid','${objectPath(secondVista)}','${'c'.repeat(64)}');
      insert into storage.objects values ('gloa-finance-documents','${objectPath(vista)}'),('gloa-finance-documents','${objectPath(secondVista)}');`);
    const vistaBytes=sampleDocumentPdf('0238751401');
    files.set(objectPath(vista),vistaBytes);
    exec(`update documents set issuer='Vistaprint B.V.',payment_status='paid',file_sha256='${createHash('sha256').update(vistaBytes).digest('hex')}' where id='${vista}'`);
    const mistaken=exec(expenseFrom(vista,7782,1243,'2026-09-06'));
    const legitimate=exec(expenseFrom(secondVista,3494,558,'2026-09-08'));
    // The live receipt predates tracked ownership. Its creation and link share
    // an audit transaction, followed by an Event/paid classification change.
    exec(`delete from document_owned_expenses where document_id='${vista}';
      with previous as materialized (select channel,payment_status from business_expenses where id='${mistaken}'),
      changed as (update business_expenses set channel='event',payment_status='paid'
        where id='${mistaken}' returning channel,payment_status)
      select public.record_admin_activity('${actor}','finance','expense_updated','business_expense','${mistaken}',
        'Fixture: channel and payment status changed',gen_random_uuid(),jsonb_build_object(
          'before',jsonb_build_object('channel',previous.channel,'paymentStatus',previous.payment_status),
          'after',jsonb_build_object('channel',changed.channel,'paymentStatus',changed.payment_status)))
        from previous cross join changed;
      update business_expenses set channel='event',payment_status='paid' where id='${legitimate}';`);
    assert.equal(exec(`select channel||':'||payment_status from business_expenses where id='${mistaken}'`),'event:paid');
    exec(`insert into business_expenses(occurred_on,category,description,gross_cents,vat_cents,channel,payment_status,created_by)
      select case when n<=17 then '2026-09-15'::date else '2026-10-15'::date end,
        'general','Vistaprint-Abnahme weitere Ausgabe',case when n<17 then 2800 when n=17 then 3652 when n=22 then 4128 else 3800 end,
        case when n<=4 then null when n=22 then 684 else 500 end,'internal','paid','${actor}' from generate_series(1,22) n;`);
    const totals=()=>{
      const rows=JSON.parse(exec(`select json_agg(e) from business_expenses e
        where (id in ('${mistaken}','${legitimate}') or description='Vistaprint-Abnahme weitere Ausgabe')
          and not public.accounting_is_cancelled_v1('business_expense',id)`));
      const overview=summarizeExpenseEvidence([],rows,new Set());
      const monthly=month=>summarizeExpenseEvidence([],rows.filter(row=>row.occurred_on.startsWith(month)),new Set()).expenses.grossCents;
      return [overview.expenses.grossCents,overview.paid.grossCents,summarizeLedger([],rows).generalCostCents,
        rows.reduce((sum,row)=>sum+(row.vat_cents??0),0),monthly('2026-09'),monthly('2026-10'),overview.expenses.count,
        rows.filter(row=>row.occurred_on.startsWith('2026-09')).length,rows.filter(row=>row.occurred_on.startsWith('2026-10')).length,
        rows.filter(row=>row.vat_cents===null).length,overview.open.count];
    };
    assert.deepEqual(await (await remove(vista)).json(),{ok:true,archived:true,expenseCancelled:false});
    const before=[79056,79056,79056,10985,59728,19328,24,19,5,4,0];
    assert.deepEqual(totals(),before);
    assert.match(query(`select public.admin_correct_document_expense_v1('${viewer}','${vista}')`).stderr,/cleanup_forbidden/);
    assert.equal(exec("select has_function_privilege('authenticated','public.admin_correct_document_expense_v1(uuid,uuid)','execute')"),'f');
    exec("insert into finance_sync_periods values ('2026-09-01','closed')");
    assert.equal((await remove(vista,'correct_expense')).status,409);
    exec("delete from finance_sync_periods where month='2026-09-01'");
    exec(`insert into finance_sync_sources values ('${mistaken}')`);
    assert.equal((await remove(vista,'correct_expense')).status,409);
    exec(`delete from finance_sync_sources where expense_id='${mistaken}'`);
    exec(`create function fail_correction_audit() returns trigger language plpgsql as $$
      begin raise exception 'fixture audit failure'; end; $$;
      create trigger fail_correction_audit before insert on admin_activity_log for each row
      when (new.action='document_expense_corrected') execute function fail_correction_audit();`);
    assert.equal((await remove(vista,'correct_expense')).status,503);
    assert.deepEqual(totals(),before);
    exec('drop trigger fail_correction_audit on admin_activity_log');
    for(let attempt=0;attempt<2;attempt++)
      assert.deepEqual(await (await remove(vista,'correct_expense')).json(),{ok:true,archived:true,expenseCancelled:true});
    assert.deepEqual(totals(),[71274,71274,71274,9742,51946,19328,23,18,5,4,0]);
    assert.equal(exec(`select gross_cents||':'||channel||':'||payment_status from business_expenses where id='${legitimate}'`),'3494:event:paid');
    assert.equal(exec(`select public.accounting_is_cancelled_v1('business_expense','${legitimate}')`),'f');
    assert.equal(exec(`select count(*) from storage.objects where name='${objectPath(vista)}'`),'1');
    assert.equal(exec(`select count(*) from admin_activity_log where action='manual_position_cancelled' and entity_id='${mistaken}'`),'1');
    assert.equal(exec(`select metadata->>'previous_payment_status' from admin_activity_log where action='document_expense_corrected' and entity_id='${vista}'`),'paid');
    const financeRoutes=financeRouteHandlers({
      from:()=>emptyDashboardQuery(),
      rpc:async(name,args)=>{
        if(name!=='read_cost_finance_basis_v1')return {data:null,error:null};
        const effective=JSON.parse(exec(`select coalesce(json_agg(e),'[]') from business_expenses e
          where (id in ('${mistaken}','${legitimate}') or description='Vistaprint-Abnahme weitere Ausgabe')
            and occurred_on>=${quote(args.p_from)} and occurred_on<${quote(args.p_to)}
            and not public.accounting_is_cancelled_v1('business_expense',id)`));
        return {data:{expenses:effective,events:[],subjects:[],coverage:[],generalCoverage:[],months:[],providerEvidence:[],undatedEvents:0},error:null};
      },
    });
    for(const action of ['summary','export']){
      const response=await financeRoutes.finance(new Request('http://local.invalid/api/admin/finance',{method:'POST',
        body:JSON.stringify({action,period:'custom',from:'2026-09-01',to:'2026-11-30'})}));
      const data=await response.json();
      assert.equal(response.status,200,JSON.stringify(data));
      assert.equal(data.summary.generalCostCents,71274);
      if(action==='export'){
        assert.equal(data.expenses.length,23);
        assert.ok(data.expenses.some(row=>row.id===legitimate));
        assert.ok(!data.expenses.some(row=>row.id===mistaken));
      }
    }

    const uploaded=(n,extension,metadata='',uploadedAudit=true)=>{
      const id=fixtureId(n);
      const storagePath=id+'/original.'+extension;
      const bytes=extension==='pdf'?Buffer.from('%PDF-1.4\n1 0 obj\n<</Type /Catalog>>\nendobj\n% Fixture '+n+'\n%%EOF\n')
        : Buffer.from(extension==='png'?'89504e470d0a1a0a0000000049454e44ae426082':'ffd8ffdb00040000ffd9','hex');
      const hash=createHash('sha256').update(bytes).digest('hex');
      files.set(storagePath,bytes);
      exec(`insert into documents(id,kind,title,storage_path,file_sha256) values
        ('${id}','expense_receipt','Synthetischer Fehl-Upload','${storagePath}','${hash}');
        insert into storage.objects values ('gloa-finance-documents','${storagePath}');`);
      if(metadata)exec(`update documents set ${metadata} where id='${id}'`);
      if(uploadedAudit)exec(`select public.record_admin_activity('${actor}','documents','document_uploaded','document','${id}',
        'Fixture',gen_random_uuid(),'{}');`);
      return [id,storagePath];
    };
    for(const [n,ext,fields] of [[60,'pdf',''],[61,'pdf',"invoice_number='OCR-1',gross_cents=1000,currency='EUR'"],
      [62,'jpg',''],[63,'pdf',"issuer='Korrigierter Aussteller',tax_cents=190,gross_cents=1190,net_cents=1000,currency='EUR',payment_status='paid'"]]){
      const [id,storagePath]=uploaded(n,ext,fields);
      assert.deepEqual(await (await remove(id)).json(),{ok:true,expenseRemoved:false});
      assert.equal(files.has(storagePath),false);
      assert.equal(exec(`select count(*) from storage.objects where name='${storagePath}'`),'0');
      assert.equal(exec(`select count(*) from documents where id='${id}'`),'0');
      assert.equal((await remove(id)).status,404);
    }
    const [shared,pathShared]=uploaded(64,'png');
    const sharedSibling=fixtureId(65);
    exec(`insert into documents(id,kind,title,storage_path) values ('${sharedSibling}','other','Geteilte Datei','${pathShared}')`);
    assert.deepEqual(await (await remove(shared)).json(),{ok:true,archived:true,expenseCancelled:false});
    assert.ok(files.has(pathShared));
    assert.equal(exec(`select storage_path from documents where id='${sharedSibling}'`),pathShared);
    const [unclear,pathUnclear]=uploaded(66,'pdf','',false);
    assert.deepEqual(await (await remove(unclear)).json(),{ok:true,archived:true,expenseCancelled:false});
    assert.ok(files.has(pathUnclear));
    const [archived,pathArchived]=uploaded(67,'png');
    exec(`select public.admin_archive_document_v1('${actor}','${archived}',null)`);
    assert.equal(exec(`select '${archived}'::uuid=any(public.admin_discardable_archived_documents_v1(array['${archived}'::uuid]))`),'t');
    assert.deepEqual(await (await remove(archived)).json(),{ok:true,expenseRemoved:false});
    assert.equal(files.has(pathArchived),false);
    assert.equal(exec(`select count(*) from documents where id='${archived}'`),'0');
    const [retryId,retryPath]=uploaded(69,'pdf');
    failRemovalPath=retryPath;
    assert.equal((await remove(retryId)).status,503);
    assert.ok(files.has(retryPath));
    const operation=exec(`select cleanup_operation_id from documents where id='${retryId}'`);
    assert.match(operation,/^[a-f0-9-]{36}$/);
    assert.match(query(`insert into documents(id,kind,title,storage_path) values ('${fixtureId(70)}','other','Pending path claim','${retryPath}')`).stderr,/cleanup_pending/);
    failRemovalPath=undefined;
    assert.deepEqual(await (await remove(retryId)).json(),{ok:true,expenseRemoved:false});
    assert.equal(files.has(retryPath),false);

    const browserScript=process.env.GLOA_DOCUMENT_BROWSER_SCRIPT;
    if(browserScript){
      const [browserUpload,browserPath]=uploaded(68,'pdf');
      browserListIds=[browserUpload,vista,secondVista];
      const listResponse=await exports.POST(new Request('http://local.invalid/api/admin/documents',{method:'POST',
        headers:{'content-type':'application/json'},body:JSON.stringify({action:'list'})}));
      const list=await listResponse.json();
      assert.ok(list.cancelledExpenseIds?.includes(mistaken),JSON.stringify(list.cancelledExpenseIds??list.error));
      const bridge=createHttpServer(async(req,res)=>{
        try{
          const chunks=[];
          for await(const chunk of req)chunks.push(chunk);
          const host='http://127.0.0.1:'+bridge.address().port;
          if(req.url==='/api/admin/costs'){
            const period=JSON.parse(Buffer.concat(chunks).toString());
            const rows=JSON.parse(exec(`select json_agg(e) from business_expenses e
              where id in ('${mistaken}','${legitimate}') or description='Vistaprint-Abnahme weitere Ausgabe'`));
            const expenses=rows.map(row=>({id:row.id,occurredOn:row.occurred_on,category:row.category,channel:row.channel,
              paymentStatus:row.payment_status,grossCents:row.gross_cents,vatCents:row.vat_cents,currency:'EUR',
              description:row.id===mistaken?'Vistaprint 77,82 EUR':row.id===legitimate?'Vistaprint 34,94 EUR':row.description,
              cancelled:row.id===mistaken,cancelledAt:row.id===mistaken?'2026-11-30T12:00:00Z':null}));
            res.setHeader('content-type','application/json');
            res.end(JSON.stringify({ok:true,expenses,summary:buildFinanceSummary({period,orders:[],expenses:expenses.filter(row=>!row.cancelled)})}));
            return;
          }
          const reply=await exports.POST(new Request(host+'/api/admin/documents',{method:'POST',
            headers:{'content-type':'application/json',origin:host},body:Buffer.concat(chunks)}));
          res.writeHead(reply.status,Object.fromEntries(reply.headers));
          res.end(Buffer.from(await reply.arrayBuffer()));
        }catch(error){res.writeHead(500);res.end(String(error));}
      });
      await new Promise(resolve=>bridge.listen(0,'127.0.0.1',resolve));
      try{
        const child=spawn(process.execPath,[browserScript,String(bridge.address().port)],{env:process.env,stdio:'inherit',windowsHide:true});
        const result=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
        assert.equal(result,0);
        assert.equal(exec(`select count(*) from documents where id='${browserUpload}'`),'0');
        assert.equal(exec(`select count(*) from storage.objects where name='${browserPath}'`),'0');
        assert.equal(files.has(browserPath),false);
        assert.deepEqual(totals(),[71274,71274,71274,9742,51946,19328,23,18,5,4,0]);
      }finally{await new Promise(resolve=>bridge.close(resolve));}
    }
    browserListIds=[];
    {
    const sendDocument=(action,fields)=>exports.POST(new Request('http://local.invalid/api/admin/documents',{
      method:'POST',headers:{'content-type':'application/json',origin:'http://local.invalid'},body:JSON.stringify({action,...fields})}));
    const receipt=(number,title='Testbeleg')=>({
      title,kind:'expense_receipt',confirmed:'yes',direction:'expense',issuer:'Vistaprint B.V.',
      invoiceNumber:number,issuedOn:'2026-09-06',grossCents:'7782',netCents:'6539',taxCents:'1243',
      currency:'EUR',paymentStatus:'paid',
    });
    function uploadDocument(fields,bytes,mime='application/pdf'){
      const form=new FormData();
      form.set('action','confirm_document');
      for(const [key,value] of Object.entries(fields))form.set(key,value);
      form.set('file',new File([bytes],mime==='image/png'?'fixture.png':'fixture.pdf',{type:mime}));
      return exports.POST(new Request('http://local.invalid/api/admin/documents',{method:'POST',headers:{origin:'http://local.invalid'},body:form}));
    }
    const pdf=marker=>Buffer.from('%PDF-1.4\n% '+marker+'\n%%EOF\n');
    const beforeSave=files.size;
    const expenseKeys=()=>exec("select string_agg(id::text||':'||gross_cents::text||':'||accounting_is_cancelled_v1('business_expense',id)::text,',' order by id) from business_expenses");
    exec(`select public.admin_cancel_manual_position_v1('${actor}','business_expense','${legitimate}','Isolierter zweiter Storno');`);
    const financeBeforeSave=expenseKeys();
    assert.deepEqual(totals().slice(0,7),[67780,67780,67780,9184,48452,19328,22]);

    // The historical cleanup fixtures deliberately contain duplicate evidence.
    // Apply the same production uniqueness expressions to the new upload cohort.
    exec(`
      alter table documents add column created_by uuid,add column created_at timestamptz not null default now();
      alter table admin_activity_log add constraint admin_activity_log_metadata_check
        check(length(metadata::text)<=1024) not valid;
      create unique index document_save_checksums on documents(file_sha256)
        where id::text not like '00000000-0000-4000-8000-0000000000%';
      create unique index documents_invoice_identity
        on documents(lower(btrim(issuer)),lower(btrim(invoice_number)))
        where issuer is not null and invoice_number is not null and invoice_number<>'R-10';
    `);
    exec(sql('20261128190000_document_metadata_audit_limit.sql'));
    const large=receipt('AUDIT-1','Korrigierter Beleg '.repeat(8));
    large.note='Abgleich am Original dokumentiert. '.repeat(22);
    const rejected=await uploadDocument(large,pdf('large'));
    assert.equal(rejected.status,503,JSON.stringify(await rejected.clone().json()));
    assert.match((await rejected.json()).error,/Audit-Eintrag/);
    assert.equal(exec("select count(*) from documents where invoice_number='AUDIT-1'"),'0');
    assert.equal(files.size,beforeSave);
    console.log('Baseline create: PostgreSQL 23514 admin_activity_log_metadata_check, transaction rolled back');

    const archivedDuplicate=await uploadDocument(receipt('0238751401'),pdf('Vistaprint rescan'));
    assert.equal(archivedDuplicate.status,409);
    assert.match((await archivedDuplicate.json()).error,/bereits/);
    assert.equal(files.size,beforeSave);
    console.log('Baseline archived Vistaprint: PostgreSQL 23505 on normalized issuer and invoice number');

    exec(sql('20261130213401_document_save_audit_and_restore.sql'));
    assert.equal(exec("select has_function_privilege('authenticated','public.admin_restore_document_v1(uuid,uuid)','execute')"),'f');
    assert.match(query(`select public.admin_restore_document_v1('${viewer}','${vista}')`).stderr,/document_restore_forbidden/);
    assert.match(query(`update documents set archived_at=null where id='${vista}'`).stderr,/archived_read_only/);

    failUpload=true;
    const unavailable=await uploadDocument(large,pdf('large'));
    assert.equal(unavailable.status,503);
    assert.match((await unavailable.json()).error,/Original konnte nicht gespeichert/);
    assert.equal(files.size,beforeSave);
    failUpload=false;
    const saved=await uploadDocument(large,pdf('large'));
    assert.equal(saved.status,200,JSON.stringify(await saved.clone().json()));
    const {documentId}=await saved.json();
    assert.equal(exec(`select count(*) from documents where id='${documentId}' and archived_at is null and gross_cents=7782 and net_cents=6539 and tax_cents=1243`),'1');
    assert.equal(files.size,beforeSave+1);
    const imageBytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOS0AAAAASUVORK5CYII=','base64');
    const image=await uploadDocument({title:'Bild ohne OCR',kind:'other',confirmed:'yes',direction:'expense'},imageBytes,'image/png');
    assert.equal(image.status,200,JSON.stringify(await image.clone().json()));
    const {documentId:imageId}=await image.json();
    assert.equal(exec(`select count(*) from documents where id='${imageId}' and mime_type='image/png' and gross_cents is null`),'1');
    const edited=await sendDocument('update_document',{...large,id:documentId,title:'Beleg nach Prüfung'});
    assert.equal(edited.status,200,JSON.stringify(await edited.clone().json()));
    assert.equal(exec(`select title from documents where id='${documentId}'`),'Beleg nach Prüfung');
    const original=await sendDocument('download',{id:documentId});
    assert.equal(original.status,200);
    assert.deepEqual(Buffer.from(await original.arrayBuffer()),pdf('large'));
    const freshList=await sendDocument('list',{});
    assert.equal(freshList.status,200,JSON.stringify(await freshList.clone().json()));
    assert.ok((await freshList.json()).documents.some(document=>document.id===documentId&&document.title==='Beleg nach Prüfung'));
    const linked=await sendDocument('link_document',{id:documentId,documentId,entityType:'business_expense',entityId:existing});
    assert.equal(linked.status,200,JSON.stringify(await linked.clone().json()));
    assert.equal(exec(`select count(*) from document_links where document_id='${documentId}' and subject_id='${existing}'`),'1');
    assert.equal((await remove(imageId)).status,200);
    assert.equal(files.has(imageId+'/original.png'),false);
    assert.equal(exec(`select count(*) from documents where id='${imageId}'`),'0');

    assert.deepEqual(await (await remove(documentId)).json(),{ok:true,archived:true,expenseCancelled:false});
    assert.equal((await uploadDocument(large,pdf('large'))).status,409);
    assert.equal(exec(`select public.admin_restore_document_v1('${actor}','${documentId}')`),documentId);

    const repeat=await uploadDocument(large,pdf('large'));
    assert.equal(repeat.status,409);
    assert.equal(files.size,beforeSave+1);
    assert.equal((await uploadDocument(receipt('0238751401'),pdf('rescan after fix'))).status,409);
    assert.equal(exec(`select public.admin_restore_document_v1('${actor}','${vista}')`),vista);
    assert.equal(exec(`select archived_at is null from documents where id='${vista}'`),'t');
    const vistaOriginal=await sendDocument('download',{id:vista});
    assert.equal(vistaOriginal.status,200);
    assert.deepEqual(Buffer.from(await vistaOriginal.arrayBuffer()),vistaBytes);
    assert.equal(exec(`select count(*) from admin_activity_log where action='document_restored' and entity_id='${vista}'`),'1');
    assert.equal(exec(`select count(*) from document_links where document_id='${vista}' and subject_id='${mistaken}'`),'1');
    assert.match(query(expenseFrom(vista,7782,1243,'2026-09-06')).stderr,/already_accounted/);
    assert.equal((await uploadDocument(receipt('0238751401'),pdf('rescan with restored original'))).status,409);
    assert.equal(files.size,beforeSave+1);
    assert.equal(expenseKeys(),financeBeforeSave);
    assert.deepEqual(totals().slice(0,7),[67780,67780,67780,9184,48452,19328,22]);


    // Older synthetic cleanup scenarios intentionally share hashes and, in
    // one case, an invoice identity. Put those fixtures into the archive
    // before installing the production active-only indexes.
    exec(`
      drop index document_save_checksums;
      drop index test_document_checksum;
      update documents set archived_at=clock_timestamp() where id in (
        select id from (
          select id,row_number() over(partition by file_sha256 order by id) as occurrence
          from documents where archived_at is null and file_sha256 is not null
        ) duplicates where occurrence>1
      );
      update documents set archived_at=clock_timestamp() where id in (
        select id from (
          select id,row_number() over(partition by lower(btrim(issuer)),lower(btrim(invoice_number)) order by id) as occurrence
          from documents where archived_at is null and issuer is not null and invoice_number is not null
        ) duplicates where occurrence>1
      );
    `);
    exec(sql('20261130222308_document_reentry_after_removal.sql'));
    assert.equal(exec("select to_regprocedure('public.admin_restore_document_v1(uuid,uuid)') is null"),'t');
    assert.deepEqual(await (await remove(vista)).json(),{ok:true,archived:true,expenseCancelled:false});
    assert.equal(expenseKeys(),financeBeforeSave);
    const countActive=()=>Number(exec('select count(*) from documents where archived_at is null'));
    const effectiveGross=()=>Number(exec("select sum(gross_cents) from business_expenses where not accounting_is_cancelled_v1('business_expense',id)"));
    const baseActive=countActive(),baseGross=effectiveGross();
    const archivedIds=new Set([vista]);
    const createdExpenses=new Set();
    const assignExplicit=(id,expenseId=null)=>sendDocument('assign_expense_receipt',{
      id,expenseId,confirmed:true,category:'general',expected:{gross:7782,tax:1243,date:'2026-09-06'},
    });
    let previouslyLinkedId;
    for(let cycle=1;cycle<=3;cycle++){
      const beforeUpload=expenseKeys();
      const entry=receipt('0238751401','Vistaprint Zyklus '+cycle);
      const response=await uploadDocument(entry,vistaBytes);
      assert.equal(response.status,200,JSON.stringify(await response.clone().json()));
      const {documentId:nextId}=await response.json();
      assert.equal(archivedIds.has(nextId),false);
      assert.equal(countActive(),baseActive+1);
      assert.equal(expenseKeys(),beforeUpload);
      assert.equal(exec(`select count(*) from document_links where document_id='${nextId}'`),'0');
      const revision=await sendDocument('update_document',{...entry,id:nextId,title:entry.title+' geprüft'});
      assert.equal(revision.status,200,JSON.stringify(await revision.clone().json()));
      const object=await sendDocument('download',{id:nextId});
      assert.equal(object.status,200);
      assert.deepEqual(Buffer.from(await object.arrayBuffer()),vistaBytes);
      assert.equal((await uploadDocument({...entry,invoiceNumber:'DIFFERENT'},vistaBytes)).status,409);
      assert.equal((await uploadDocument(entry,pdf('same invoice with other scan'))).status,409);
      assert.equal((await assignExplicit(nextId,mistaken)).status,400);
      if(previouslyLinkedId){
        const blocked=await assignExplicit(nextId);
        assert.equal(blocked.status,409);
        assert.match((await blocked.json()).error,/noch eine aktive Ausgabe/);
        assert.deepEqual(await (await remove(previouslyLinkedId,'correct_expense')).json(),
          {ok:true,archived:true,expenseCancelled:true});
        assert.equal(effectiveGross(),baseGross);
      }
      const assigned=await assignExplicit(nextId);
      assert.equal(assigned.status,200,JSON.stringify(await assigned.clone().json()));
      const {id:expenseId}=await assigned.json();
      assert.equal(createdExpenses.has(expenseId)||expenseId===mistaken||expenseId===legitimate,false);
      createdExpenses.add(expenseId);
      assert.equal((await (await assignExplicit(nextId)).json()).id,expenseId);
      assert.equal(effectiveGross(),baseGross+7782);
      assert.equal(exec(`select count(*) from document_links where document_id='${nextId}' and subject_id='${expenseId}'`),'1');
      if(cycle===1){
        assert.deepEqual(await (await remove(nextId)).json(),{ok:true,archived:true,expenseCancelled:false});
        previouslyLinkedId=nextId;
        assert.equal(effectiveGross(),baseGross+7782);
      }else{
        assert.deepEqual(await (await remove(nextId,'correct_expense')).json(),
          {ok:true,archived:true,expenseCancelled:true});
        previouslyLinkedId=undefined;
        assert.equal(effectiveGross(),baseGross);
      }
      archivedIds.add(nextId);
      assert.equal(countActive(),baseActive);
      assert.ok(files.has(objectPath(nextId)));
      assert.equal(exec(`select count(*) from document_links where document_id='${nextId}' and subject_id='${expenseId}'`),'1');
      console.log('Vistaprint removal/re-entry cycle '+cycle+' PASS');
    }
    assert.equal(exec(`select count(*) from documents where archived_at is not null and invoice_number='0238751401'`),'4');
    assert.equal(exec(`select count(*) from business_expenses where id in (${[mistaken,legitimate,...createdExpenses].map(quote).join(',')})
      and accounting_is_cancelled_v1('business_expense',id)`),'5');
    assert.equal(exec(`select count(*) from document_links where document_id='${vista}' and subject_id='${mistaken}'`),'1');
    assert.equal(effectiveGross(),baseGross);
    const financeAfterReentry=expenseKeys();

    const saveBrowserScript=process.env.GLOA_DOCUMENT_SAVE_BROWSER_SCRIPT;
    if(saveBrowserScript){
      browserListIds=[documentId,vista,secondVista];
      const existingKinds=()=>exec('select json_object_agg(id,kind order by id) from documents where id in ('+
        [documentId,vista,secondVista].map(quote).join(',')+')');
      const kindsBeforeBrowserSave=existingKinds();
      const bridge=createHttpServer(async(req,res)=>{
        try{
          const chunks=[];
          for await(const chunk of req)chunks.push(chunk);
          const origin='http://127.0.0.1:'+bridge.address().port;
          const reply=await exports.POST(new Request(origin+'/api/admin/documents',{method:'POST',
            headers:{'content-type':req.headers['content-type'],origin},body:Buffer.concat(chunks)}));
          res.writeHead(reply.status,Object.fromEntries(reply.headers));
          res.end(Buffer.from(await reply.arrayBuffer()));
        }catch(error){res.writeHead(500);res.end(String(error));}
      });
      await new Promise(resolve=>bridge.listen(0,'127.0.0.1',resolve));
      try{
        const child=spawn(process.execPath,[saveBrowserScript,String(bridge.address().port)],{env:process.env,stdio:'inherit',windowsHide:true});
        const result=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
        assert.equal(result,0);
        assert.equal(expenseKeys(),financeAfterReentry);
        assert.equal(existingKinds(),kindsBeforeBrowserSave);
        assert.equal(exec("select count(*) from documents where kind='expense_receipt' and title in "+
          "('Speichertest aus PDF','Bildbeleg ohne OCR')"),'2');
      }finally{await new Promise(resolve=>bridge.close(resolve));}
    }
    }
  } finally {
    if(existsSync(path.join(data,'postmaster.pid'))) ok(run('pg_ctl',['-D',data,'-m','fast','-w','stop']));
    const resolved=realpathSync(dir);
    assert.equal(path.dirname(resolved),parent);
    assert.match(path.basename(resolved),/^gloa-expense-test-/);
    rmSync(resolved,{recursive:true,force:true});
  }
});
