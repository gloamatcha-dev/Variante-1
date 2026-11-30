import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as model from '../lib/adminPortalModel.ts';
import * as global from '../lib/globalFinanceSync.ts';
import { portalPeriod } from '../lib/adminPortalFinance.ts';

const require=createRequire(import.meta.url);
const React=require('react');
const {renderToStaticMarkup}=require('react-dom/server');

function load(name,imports) {
  const exports={};
  const source=readFileSync(new URL('../'+name,import.meta.url),'utf8');
  const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  vm.runInNewContext(compiled,{exports,require:key=>imports[key]??(key.endsWith('/commercialCostsRead.ts')?{classifyExpenses:async(_,rows)=>rows}:require(key.replace('../../../../lib/','../lib/'))),Request,Response,URL});
  return exports;
}

test('one financial presentation keeps equal incoming and refunded amounts distinct and guards profitability',()=>{
  const summary={
    incomeCents:84127,refundCents:84127,providerFeeCents:2794,generalCostCents:null,directCostCents:157,
    resultComplete:true,resultCents:99380,contributionComplete:true,contributionMarginCents:99380,
    sourceCoverage:{status:'checked',complete:true,missingPayments:0,missingRefunds:0,conflicts:0,historicalNoRefundIndication:3,localDataWarnings:3},
    stripeSync:{verified:true},
  };
  let verified=false;
  const {FinanceOverview}=load('app/FinanceOverview.tsx',{
    '../lib/adminPortalModel.ts':model,'../lib/globalFinanceSync.ts':global,
    './AdminFinanceSyncStatus':{AdminStripePeriodEvidence:()=>null},'./AdminStripeTreasury':{AdminStripeTreasury:()=>null},
    './AdminGlobalStripeSync':{useGlobalStripeSync:()=>({status:{verified}})},
    './AdminPortalShared':{ReadState:({children})=>children,BusinessTable:()=>null,
      usePortalRead:()=>({data:{summary}})},
  });
  let html=renderToStaticMarkup(React.createElement(FinanceOverview,{period:{period:'year'},reports:true}));
  assert.match(html,/Auswertungen/);
  assert.equal((html.match(/841,27/g)??[]).length,2);
  assert.doesNotMatch(html,/993,80/);
  assert.match(html,/Finanzprüfung/);
  assert.match(html,/3 historische Bestellungen/);
  assert.match(html,/Allgemeine Kosten<\/dt><dd>unbekannt/);
  assert.match(html,/Umsatzsteuer auf Erstattungen: unbekannt/);
  assert.doesNotMatch(html,/<form/);
  verified=true;
  html=renderToStaticMarkup(React.createElement(FinanceOverview,{period:{period:'year'},reports:true}));
  assert.match(html,/993,80/);
});

test('Stripe open balances are kept separate by currency and unknown is distinct from an empty verified list',()=>{
  const {formatOutstandingStripeInvoices}=load('app/AdminStripeTreasury.tsx',{
    './AdminStripeReference':{},'./AdminPortalShared':{},
  });
  assert.equal(formatOutstandingStripeInvoices(null),'Unbekannt');
  assert.match(formatOutstandingStripeInvoices([]),/Keine offenen/);
  assert.match(formatOutstandingStripeInvoices([
    {currency:'eur',amount:100},{currency:'eur',amount:250},{currency:'usd',amount:200},
  ]),/3,50\s+€.*2,00\s+\$/);
});

test('all-time export and journal read use the selected scope rather than falling back to the current month',async()=>{
  const calls=[];
  const older={from:'2026-08-20',to:'2026-12-01'};
  const query={
    select(){return this;},
    not(...args){calls.push(['not',...args]);return this;},
    gte(...args){calls.push(['gte',...args]);return this;},
    lt(...args){calls.push(['lt',...args]);return this;},
    order(){return this;},
    range(){return {data:[],count:0,error:null};},
  };
  const {POST}=load('app/api/admin/finance/route.ts',{
    '../../../../lib/adminPortalFinance.ts':{portalPeriod},
    '../../../../lib/adminFinanceOverview.ts':{readFinanceHistoryRange:async()=>older},
    '../../../../lib/adminPortalFinanceRead.ts':{readFinanceSummary:async(_,period)=>{
      calls.push(['summary',period.from,period.to]);return {basis:{expenses:[]},events:[],summary:{}};
    }},
    '../../../../lib/adminPortalRead.ts':require('../lib/adminPortalRead.ts'),
    '../../../../lib/historicalShopTests.ts':require('../lib/historicalShopTests.ts'),
    '../../../../lib/supabaseAdmin':{getSupabaseAdmin:()=>({from:table=>table==='creator_commissions'
      ? {select(){return this;},eq(){return this;},in(){return {count:0};}} : query})},
    '../../../../lib/adminActionRoute.ts':{requireAdminIdentity:async()=>({ok:true})},
    '../../../../lib/adminPortalModel.ts':model,
    '../../../../lib/adminStripeTreasury.ts':{},
    '../../../../lib/adminManualB2bReceivables.ts':{},
  });
  const request=(action,extra={})=>POST(new Request('https://local.invalid/api/admin/finance',{
    method:'POST',body:JSON.stringify({action,period:'all',...extra}),
  }));
  assert.equal((await request('export')).status,200);
  assert.deepEqual(calls[0],['summary',older.from,older.to]);
  assert.equal((await request('list')).status,200);
  assert.deepEqual(calls[1],['not','occurred_on','is',null]);
});

test('journal applies scope before pagination and keeps LIVE test fees and original rows',async()=>{
  const date='2026-10-06';
  const testPayment={id:'c24cb5db-bd71-4521-9eef-54215dccdce5',kind:'order_payment',channel:'b2c',order_id:'5f550a71-d10a-4ca9-a092-c16b9e59eb74',occurred_on:date};
  Object.assign(testPayment,{direction:'inflow',gross_cents:900,currency:'EUR',note:'Filterzweck'});
  const fee={...testPayment,id:'fee',kind:'payment_fee',direction:'outflow',gross_cents:212};
  const future={...testPayment,id:'future',order_id:'future-order',gross_cents:100};
  const old={...future,id:'old',occurred_on:'2026-09-30'};
  const extra=Array.from({length:10},(_,i)=>({...future,id:'next-'+i,note:i<9?'Filterzweck':'Sonstiges'}));
  const cancelled={...future,id:'cancelled',kind:'manual_income',note:'Storno'};
  const rows=[testPayment,fee,future,old,...extra,cancelled];
  const {POST}=load('app/api/admin/finance/route.ts',{
    '../../../../lib/adminPortalFinance.ts':{portalPeriod},
    '../../../../lib/adminFinanceOverview.ts':{},
    '../../../../lib/adminPortalFinanceRead.ts':{},
    '../../../../lib/adminPortalRead.ts':require('../lib/adminPortalRead.ts'),
    '../../../../lib/historicalShopTests.ts':require('../lib/historicalShopTests.ts'),
    '../../../../lib/supabaseAdmin':{getSupabaseAdmin:()=>({rpc:async name=>({data:name.includes('cancellation')?['cancelled']:[]}),from:()=>({
      select(){return this;},
      gte(_,from){this.from=from;return this;},
      lt(_,to){this.to=to;return this;},
      order(){return this;},
      range(start,end){
        const data=rows.filter(r=>r.occurred_on>=this.from&&r.occurred_on<this.to);
        return {data:data.slice(start,end+1).map(row=>({...row})),count:data.length,error:null};
      },
    })})},
    '../../../../lib/adminActionRoute.ts':{requireAdminIdentity:async()=>({ok:true})},
    '../../../../lib/adminPortalModel.ts':model,
    '../../../../lib/adminStripeTreasury.ts':{},
    '../../../../lib/adminManualB2bReceivables.ts':{},
  });
  const read=async (dataScope, extra={})=>{
    const result=await POST(new Request('https://local.invalid/api/admin/finance',{method:'POST',
      body:JSON.stringify({action:'list',period:'custom',from:'2026-10-01',to:'2026-10-31',dataScope,...extra})}));
    assert.equal(result.status,200);
    return result.json();
  };
  const business=await read('business',{search:'Filterzweck'});
  assert.equal(business.total,11);
  assert.equal(business.events.length,10);
  assert.deepEqual(business.incoming,[{currency:'EUR',amount:1000}]);
  assert.deepEqual(business.outgoing,[{currency:'EUR',amount:212}]);
  const second=await read('business',{search:'Filterzweck',page:2});
  assert.equal(second.events.length,1);
  assert.deepEqual(second.incoming,business.incoming);
  const exported=await read('business',{search:'Filterzweck',action:'export',journal:true});
  assert.deepEqual(exported.events.map(row=>row.id),[...business.events,...second.events].map(row=>row.id));
  const test=await read('test');
  assert.equal(test.total,2);
  assert.match(test.events.find(row=>row.id===testPayment.id).historical_shop_test,/LIVE-Geldbewegung/);
  const all=await read('all');
  assert.equal(all.total,14);
  assert.equal(all.events.some(row=>row.id===old.id),false);
  const original=await read('business',{search:'Storno'});
  assert.equal(original.events[0].cancelled,true);
  assert.deepEqual(original.incoming,[]);
});

test('overview distinguishes no recorded open expenses from unknown data and refreshes both reads',()=>{
  const group={count:24,grossCents:79056};
  const evidence={expenses:group,paid:group,open:{count:0,grossCents:null},unknownPayment:0,categories:[],
    receipts:{count:24,linked:24,grossCents:79056,missing:[0,0,0]}};
  let value=evidence,rev=0,reads=0,request;
  const Treasury=()=>null;
  const {FinanceOverview}=load('app/FinanceOverview.tsx',{
    react:{useState:()=>[rev,callback=>{rev=callback(rev);}]},
    '../lib/adminPortalModel.ts':model,'../lib/globalFinanceSync.ts':global,
    './AdminFinanceSyncStatus':{AdminStripePeriodEvidence:()=>null},'./AdminStripeTreasury':{AdminStripeTreasury:Treasury},
    './AdminGlobalStripeSync':{useGlobalStripeSync:()=>null},
    './AdminPortalShared':{ReadState:({children})=>children,BusinessTable:()=>null,
      usePortalRead:(_,body)=>{request=body;return{data:{summary:{incomeCents:84127,refundCents:84127},expenseEvidence:value},
        refresh:()=>reads++};}},
  });
  const props={period:{period:'year'}};
  const render=()=>FinanceOverview(props);
  const find=(node,predicate)=>{
    if(Array.isArray(node))return node.map(child=>find(child,predicate)).find(Boolean);
    if(!node||typeof node!=='object')return;
    return predicate(node)?node:find(node.props?.children,predicate);
  };
  const treasuryKey=()=>find(render(),node=>node.type===Treasury).key;
  const old=treasuryKey();
  find(render(),node=>node.type==='button'&&node.props.children==='Aktualisieren').props.onClick();
  assert.equal(reads,1);
  assert.notEqual(treasuryKey(),old);
  assert.equal(request.period,'year');
  let html=renderToStaticMarkup(render());
  assert.match(html,/Offene erfasste Ausgaben<\/dt><dd>0,00/);
  assert.equal((html.match(/841,27/g)??[]).length,2);
  assert.equal((html.match(/Finanzprüfung/g)??[]).length,1);
  assert.match(html,/<details[^>]*><summary>Ausgaben und Belege im Detail/);
  for(const missing of [null,{...evidence,unknownPayment:1},{...evidence,expenses:{count:0}}]){
    value=missing;html=renderToStaticMarkup(render());
    assert.match(html,/Offene erfasste Ausgaben<\/dt><dd>unbekannt/);
  }
});

test('negative Stripe readings retain their sign and a failed payout has no actual arrival date',()=>{
  const {AdminStripeTreasury}=load('app/AdminStripeTreasury.tsx',{
    './AdminStripeReference':{stripeLiveDashboardUrl:()=>null},
    './AdminPortalShared':{
      ReadState:({children})=>children,
      BusinessTable:({rows})=>React.createElement('div',null,JSON.stringify(rows)),
      usePortalRead:()=>({data:{balanceReadAt:'2026-11-29T13:00:00Z',treasury:{
        available:[{amount:-2824,currency:'eur'}],invoices:[],
        payouts:[{id:'fixture',amount:-1787,currency:'eur',status:'failed',created:1791165683,arrival:1791244800}],
      }}}),
    },
  });
  const html=renderToStaticMarkup(React.createElement(AdminStripeTreasury,{period:{period:'all'},compact:true}));
  assert.match(html,/-28,24\s+€ \(negativer Saldo\)/);
  assert.match(html,/kein Auszahlungsbetrag/);
  assert.match(html,/Stripe-Saldo abgerufen am/);
  assert.match(html,/-17,87\s+€/);
  assert.match(html,/Fehlgeschlagen \(keine Auszahlung erfolgt\)/);
  assert.match(html,/arrival&quot;:&quot;—&quot;/);
  assert.match(html,/<details><summary>Stripe-Auszahlungen/);
});

test('new finance dashboard retains journal amounts and zeros and keeps technical evidence separate',()=>{
  const amount={count:24,grossCents:79056};
  const {FinanceDashboard}=load('app/FinanceDashboard.tsx',{
    '../lib/adminPortalModel.ts':model,'../lib/financeSummary':require('../lib/financeSummary.ts'),
    '../lib/globalFinanceSync.ts':global,'./AdminStripeReference':{stripeLiveDashboardUrl:()=>null},
    './AdminStripeTreasury':{amount:row=>model.money(row.amount),formatOutstandingStripeInvoices:()=> 'Unbekannt'},
    './AdminGlobalStripeSync':{useGlobalStripeSync:()=>({status:{verified:false,historical_retry_jobs:3}})},
    './AdminPortalShared':{Period:()=>null,BusinessTable:()=>null,usePortalRead:(_,q)=>({data:q.action==='summary'?{
      period:{from:'2026-08-20',to:'2026-12-01'},
      summary:{incomeCents:84127,refundCents:84127,providerFeeCents:2794,resultComplete:true,resultCents:77777},
      expenseEvidence:{expenses:amount,paid:amount,open:{count:0,grossCents:null},unknownPayment:0,
        receipts:{missing:[0,8,0]}},
    }:{treasury:{available:[{amount:-2824,currency:'eur'}]}}})},
  });
  const html=renderToStaticMarkup(React.createElement(FinanceDashboard,{period:{period:'all'},setPeriod(){}}));
  assert.equal((html.match(/841,27/g)??[]).length,2);
  assert.match(html,/790,56/);
  assert.match(html,/20\.08\.2026.*30\.11\.2026/);
  assert.match(html,/Offene erfasste Ausgaben<\/dt><dd>0,00/);
  assert.match(html,/Aktueller Stripe-Saldo<\/dt><dd><span class="finance-negative">-28,24/);
  assert.match(html,/Historische offene Jobs<\/dt><dd>3/);
  assert.doesNotMatch(html,/777,77/);
  assert.match(html,/Finanzprüfung/);
  assert.match(html,/Historische Testdaten/);
  assert.match(html,/<details><summary>Technische Abgleichdetails/);
  assert.equal((html.match(/<details/g)??[]).length,3);
  assert.doesNotMatch(html,/<details[^>]+ open/);
  assert.equal((html.match(/id="finance-detail-panel"/g)??[]).length,1);
});
