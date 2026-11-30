import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import * as model from '../lib/adminPortalModel.ts';
import * as finance from '../lib/financeSummary.ts';

const require=createRequire(import.meta.url);
function load(name,imports,globals={}) {
  const exports={};
  const source=readFileSync(new URL('../'+name,import.meta.url),'utf8');
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  vm.runInNewContext(code,{exports,require:key=>imports[key]??(key.endsWith('/commercialCostsRead.ts')?{classifyExpenses:async(_,rows)=>rows}:require(key.replace('../../../../lib/','../lib/'))),Request,Response,URL,Buffer,File,...globals});
  return exports;
}
const bin = process.env.GLOA_LOCAL_PG_BIN ?? 'C:/Program Files/PostgreSQL/17/bin';
const sql = name => readFileSync(new URL('../supabase/migrations/'+name,import.meta.url),'utf8');
const actor='00000000-0000-4000-8000-000000000001';
const september='00000000-0000-4000-8000-000000000011';
const october='00000000-0000-4000-8000-000000000012';
const existing='00000000-0000-4000-8000-000000000021';

test('bulk payment status changes only selected status fields and preserves coverage atomically', {
  skip:!existsSync(path.join(bin,'initdb.exe')),
}, async () => {
  const parent=realpathSync(tmpdir());
  const dir=mkdtempSync(path.join(parent,'gloa-expenses-bulk-test-'));
  const data=path.join(dir,'data');
  const server=createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const {port}=server.address();
  await new Promise(resolve=>server.close(resolve));
  const env={SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:process.env.TEMP,TMP:process.env.TMP,PGCLIENTENCODING:'UTF8'};
  const args=['-X','-h','127.0.0.1','-p',String(port),'-U','gloa_fixture','-d','postgres','-v','ON_ERROR_STOP=1','-At'];
  const run=(cmd,opts,input)=>spawnSync(path.join(bin,cmd+'.exe'),opts,{input,env,encoding:'utf8',windowsHide:true,timeout:30000});
  const ok=result=>{ assert.equal(result.status,0,result.stderr||result.error?.message); return result.stdout.trim(); };
  const query=input=>run('psql',args,input);
  const exec=input=>ok(query(input));
  let postgres;
  try {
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
    assert.equal(realpathSync(exec("select current_setting('data_directory')")).toLowerCase(),realpathSync(data).toLowerCase());
    exec(`
      create role anon; create role authenticated; create role service_role;
      create table public.admin_users(user_id uuid,is_active boolean,role text);
      insert into public.admin_users values ('${actor}',true,'owner');
      create table public.business_expenses(id uuid primary key,occurred_on date,category text,order_id uuid,b2b_delivery_id uuid,
        description text,gross_cents int,vat_cents int,payment_status text,updated_at timestamptz);
      create table public.finance_sync_sources(expense_id uuid);
      create table public.b2b_deliveries(id uuid,order_id uuid);
      create table public.direct_cost_coverage(business_expense_id uuid,cost_class text,order_id uuid,b2b_delivery_id uuid);
      create table public.general_cost_period_coverage(period_start date);
      create table public.admin_activity_log(action text,entity_id text,metadata jsonb);
      create function public.record_admin_activity(uuid,text,text,text,text,text,uuid,jsonb) returns void
        language sql as $$insert into public.admin_activity_log values($3,$5,$8)$$;
      create table public.cancelled_test_entries(id uuid);
      create function public.accounting_is_cancelled_v1(text,uuid) returns boolean
        language sql as $$select exists(select 1 from public.cancelled_test_entries where id=$2)$$;
      insert into public.business_expenses values
        ('${september}','2026-09-30','general',null,null,'First expense',11900,1900,'open',null),
        ('${october}','2026-10-01','general',null,null,'Second expense',23800,null,'open',null),
        ('${existing}','2026-10-01','payment_fee',null,null,'Stripe fee',100,null,'open',null);
      insert into public.general_cost_period_coverage values ('2026-09-01'),('2026-10-01');
    `);
    exec(sql('20261128200000_expense_bulk_payment_status.sql'));
    exec('create trigger cost_coverage_expense_changed before insert or update or delete on public.business_expenses for each row execute function public.cost_coverage_expense_changed_v1()');
    const literal=value=>"'"+value.replaceAll("'","''")+"'";
    const snapshot=()=>JSON.parse(exec("select json_agg(to_jsonb(e)-array['updated_at','payment_status'] order by id) from public.business_expenses e"));
    const before=snapshot();
    let rpcCalls=0;
    const {POST}=load('app/api/admin/costs/route.ts',{
      '../../../../lib/adminActionRoute.ts':{requireAdminIdentity:async(_,capability)=>{
        assert.equal(capability,'write');
        return {ok:true,session:{userId:actor}};
      }},
      '../../../../lib/adminPortalRead.ts':{},
      '../../../../lib/supabaseAdmin':{getSupabaseAdmin:()=>({rpc:async(name,args)=>{
        assert.equal(name,'admin_set_expense_payment_status_v1');
        rpcCalls++;
        const result=query('set role service_role; select to_json(public.admin_set_expense_payment_status_v1('+
          literal(args.p_actor)+',array['+args.p_ids.map(literal).join(',')+']::uuid[],'+literal(args.p_status)+'))');
        if(result.status!==0){assert.match(result.stderr,/expense_payment_status_protected/);return {error:{code:'55000'}};}
        return {data:JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1))};
      }})},
      '../../../../lib/financeSummary':finance,
    });
    const request=(expenseIds,confirmed=true)=>POST(new Request('https://local.invalid/api/admin/costs',{
      method:'POST',headers:{origin:'https://local.invalid','content-type':'application/json'},
      body:JSON.stringify({action:'set_payment_status',paymentStatus:'paid',confirmed,expenseIds}),
    }));
    assert.equal((await request([],true)).status,400);
    assert.equal((await request([september],false)).status,400);
    assert.equal(rpcCalls,0);
    assert.equal((await request([september,existing])).status,409);
    assert.equal(exec("select count(*) from business_expenses where payment_status='paid'"),'0');
    assert.equal(exec('select count(*) from admin_activity_log'),'0');
    const response=await request([september,october]);
    assert.equal(response.status,200);
    assert.deepEqual((await response.json()).expenseIds,[september,october]);
    assert.deepEqual(snapshot(),before);
    assert.equal(exec("select count(*) from business_expenses where payment_status='paid'"),'2');
    assert.equal(exec('select count(*) from general_cost_period_coverage'),'2');
    assert.equal((await request([september,october])).status,200);
    assert.equal(exec("select count(*) from admin_activity_log where action='expense_payment_status_changed'"),'2');
    assert.equal(exec("select has_function_privilege('authenticated','public.admin_set_expense_payment_status_v1(uuid,uuid[],text)','execute')"),'f');
    exec("update business_expenses set gross_cents=12000 where id='"+september+"'");
    assert.equal(exec('select count(*) from general_cost_period_coverage'),'1');
  } finally {
    if(existsSync(path.join(data,'postmaster.pid'))) ok(run('pg_ctl',['-D',data,'-m','fast','-w','stop']));
    const resolved=realpathSync(dir);
    assert.equal(path.dirname(resolved),parent);
    assert.match(path.basename(resolved),/^gloa-expenses-bulk-test-/);
    rmSync(resolved,{recursive:true,force:true});
  }
});
