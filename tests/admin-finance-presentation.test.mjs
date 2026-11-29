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
  vm.runInNewContext(compiled,{exports,require:key=>imports[key]??require(key),Request,Response,URL});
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
  assert.match(html,/Datenqualit.t und fehlende Nachweise/);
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
      calls.push(['summary',period.from,period.to]);return {basis:{events:[],expenses:[]},summary:{}};
    }},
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
