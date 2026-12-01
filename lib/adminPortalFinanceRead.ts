import type { SupabaseClient } from '@supabase/supabase-js';
import { summarizeLedger, type portalPeriod } from './adminPortalFinance.ts';
import { costCompleteness } from './directCostCoverage.ts';
import { readPortalPages } from './adminPortalRead.ts';
import { financeSourceCoverage } from './financeSourceCoverage.ts';
import {financeSyncCoverage} from './financeSyncMonitoring.ts';
import {readAdminFinanceSyncStatus} from './adminFinanceSyncStatus.ts';
import {financeRefundEvidence} from './financeRefundEvidence.ts';
import {readHistoricalRefundTaxEvidence,withHistoricalRefundTaxEvidence} from './historicalRefundTaxEvidence.ts';
import type {PortalRow} from './adminPortalModel.ts';
import {isHistoricalShopTest, matchesFinanceDataScope, type FinanceDataScope} from './historicalShopTests.ts';

/** Shared authoritative, read-only Finance basis for Finance and Dashboard. */
export async function readFinanceSummary(admin: SupabaseClient, period: ReturnType<typeof portalPeriod>, scope:FinanceDataScope='all') {
  const scanModesEnabled=process.env.FINANCE_SCAN_MODES_ENABLED==='true';
  const evidenceRead=readHistoricalRefundTaxEvidence(admin);
  const [baseRead,statusRead,periodRead,modesRead]=await Promise.allSettled([
    admin.rpc('read_cost_finance_basis_v1',{p_from:period.from,p_to:period.to}),
    admin.rpc('finance_sync_global_status_v1'),
    admin.rpc('finance_sync_period_v1',{p_from:period.from,p_to:period.to}),
    scanModesEnabled?admin.rpc('finance_sync_modes_status_v2'):null,
  ]);
  if(baseRead.status!=='fulfilled')throw new Error('Cost basis unavailable');
  const {data,error}=baseRead.value;
  let rawStatus=statusRead.status==='fulfilled'&&!statusRead.value.error?statusRead.value.data as Record<string,unknown>|null:null;
  if(scanModesEnabled){
    const modes=modesRead.status==='fulfilled'&&!modesRead.value?.error?modesRead.value?.data:null;
    rawStatus=rawStatus&&modes?.version===2?{...rawStatus,scan_modes:modes}:null;
  }
  const historicalEvidence=await evidenceRead;
  const syncStatus=await readAdminFinanceSyncStatus(admin,rawStatus,process.env.FINANCE_RECONCILIATION_ENABLED==='true',historicalEvidence)
    .catch(()=>null);
  const cash=periodRead.status==='fulfilled'&&!periodRead.value.error?periodRead.value.data as Record<string,unknown>|null:null;
  if (error || !data) throw new Error('Cost basis unavailable');
  const basis = data as NonNullable<Parameters<typeof summarizeLedger>[3]> & {
    events: Parameters<typeof summarizeLedger>[0];
    expenses: Parameters<typeof summarizeLedger>[1];
    providerEvidence: Parameters<typeof summarizeLedger>[2];
    manualOrders?: PortalRow[];
  };
  // Independent source reads catch legacy payments omitted from financial_events.
  // Failure must not turn an empty ledger into a certified zero month.
  let historicalTestCoverage: (ReturnType<typeof financeSourceCoverage>&{shopOrders:number;annualPlans:number})|null=null;
  try {
    const [orders, plans, attempts, ledger, sourceEvidence] = await Promise.all([
      readPortalPages(admin, 'orders', q => q.in('payment_status', ['paid','partially_refunded','refunded']), 'id', 'id,checkout_attempt_id,placed_at,payment_status,total_gross_cents,refunded_total_cents,refund_updated_at'),
      readPortalPages(admin, 'annual_plans', q => q.in('payment_status', ['paid','partially_refunded','refunded']), 'id', 'id,purchased_at,payment_status,total_gross_cents,refunded_total_cents,refund_updated_at'),
      readPortalPages(admin, 'checkout_attempts', q => q.not('annual_plan_id','is',null), 'id', 'id,annual_plan_id'),
      readPortalPages(admin, 'financial_events', q => q.in('kind',['order_payment','annual_prepayment','refund']), 'id', 'id,kind,order_id,annual_plan_id,gross_cents,occurred_on'),
      readPortalPages(admin, 'finance_sync_sources', q => q, 'source_key','account_id,source_key,payload,context'),
    ]);
    const deliveries = new Set(attempts.map(a => a.id));
    const reconciledIds=new Set(Array.isArray(cash?.bridges)?cash.bridges.map((r:Record<string,unknown>)=>r.event_id):[]);
    const refundFacts=financeRefundEvidence(sourceEvidence);
    const withRefundFacts=(row:PortalRow,kind:string):PortalRow=>{const fact=refundFacts.get(kind+':'+row.id);return {...row,source_kind:kind,
      ...(fact?{verified_refund_total_cents:fact.total,verified_refund_updated_at:fact.at}:{})};};
    const sources=[
      ...orders.filter(o => !deliveries.has(o.checkout_attempt_id)).map(o => withRefundFacts(o,'order')),
      ...plans.map(p => withRefundFacts(p,'annual')),
    ];
    const linkedLedger=ledger.map(e=>({...e,reconciled_source:reconciledIds.has(e.id)}));
    const testSources=sources.filter(row=>isHistoricalShopTest(row.source_kind,row.id));
    const berlinDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin'});
    const inPeriod=(timestamp:unknown)=>{
      if(typeof timestamp!=='string'||!Number.isFinite(Date.parse(timestamp)))return false;
      const day=berlinDay.format(new Date(timestamp));
      return day>=period.from&&day<period.to;
    };
    historicalTestCoverage={
      ...financeSourceCoverage(testSources,linkedLedger,period),
      shopOrders:orders.filter(row=>isHistoricalShopTest('order',row.id)&&inPeriod(row.placed_at)).length,
      annualPlans:plans.filter(row=>isHistoricalShopTest('annual',row.id)&&inPeriod(row.purchased_at)).length,
    };
    basis.sourceCoverage=scope==='test'?historicalTestCoverage:financeSourceCoverage(
      scope==='business'?sources.filter(row=>!isHistoricalShopTest(row.source_kind,row.id)):sources,linkedLedger,period);
  } catch {
    basis.sourceCoverage = {status:'unavailable',complete:false,missingPayments:0,missingRefunds:0,conflicts:0};
  }
  const filtered=basis.events.filter(row=>matchesFinanceDataScope(row,scope));
  const events=withHistoricalRefundTaxEvidence(filtered,historicalEvidence);
  const summary = summarizeLedger(events, basis.expenses, basis.providerEvidence, basis);
  if(basis.manualOrders?.length){
    summary.contributionComplete=false;
    summary.contributionMarginCents=null;
    summary.resultComplete=false;
    summary.resultCents=null;
    summary.costBlockers.push('Manuelle B2B-Aufträge werden in der separaten Nettoauswertung abgeglichen.');
  }
  if(scope==='test'||filtered.length!==basis.events.length){
    summary.contributionComplete=false;
    summary.contributionMarginCents=null;
    summary.resultComplete=false;
    summary.resultCents=null;
    summary.costBlockers.push('Ein Ergebnis ist für die getrennte Sicht ohne vollständige Kostenzuordnung nicht bestätigt.');
  }
  const sync=financeSyncCoverage(syncStatus,period);
  const cashCoverage=financeSyncCoverage(cash?{...sync.status,state:cash.unresolved===0?'complete':'attention',last_success_at:cash.last_scan_at,verified_from:cash.cash_from,verified_to:cash.cash_to,missing_payments:0,missing_refunds:0,missing_fees:0,persistent_failures:0,unbridged_events:0}:null,period);
  const cashVerified=sync.verified&&cashCoverage.verified&&Date.parse(String(cash?.cash_to))<=Date.parse(String(sync.asOf));
  const incompleteScopedRead=scope!=='all'&&(!basis.sourceCoverage?.complete||!sync.verified);
  const monitoredSummary={...summary,
    recordedIncomeCents:summary.incomeCents,recordedRefundCents:summary.refundCents,
    incomeCents:incompleteScopedRead&&!events.some(row=>row.direction==='inflow')?null:summary.incomeCents,
    refundCents:incompleteScopedRead&&!events.some(row=>row.kind==='refund')?null:summary.refundCents,
    ledgerPeriod:period,stripeSync:{...sync.status,verified:sync.verified,stale:sync.stale,asOf:sync.asOf,
    coveredFrom:sync.coveredFrom,coveredTo:sync.coveredTo,cashVerified,cashFrom:cashCoverage.coveredFrom,cashAsOf:cashCoverage.coveredTo,
    cashIncomeCents:cashVerified?cash?.income_cents:null,cashRefundCents:cashVerified?cash?.refund_cents:null,
    cashFeeCents:cashVerified?cash?.fee_cents:null,cashUsageCents:cashVerified?cash?.usage_cents:null,approvedCorrections:cash?.corrections??null,
    ledgerIncomeCents:summary.incomeCents,ledgerRefundCents:summary.refundCents}};
  if(!sync.verified){
    monitoredSummary.contributionComplete=false;monitoredSummary.contributionMarginCents=null;monitoredSummary.resultCents=null;monitoredSummary.resultComplete=false;
    monitoredSummary.costBlockers=[...summary.costBlockers,'Stripe-Abgleich fehlt, ist veraltet oder enthält offene Vorgänge.'];
    monitoredSummary.providerFeeCoverage={...summary.providerFeeCoverage,complete:false};
    monitoredSummary.providerFeeCoverageLabel='Providergebühren nur aus vorhandenen Belegen; Stripe-Abgleich nicht bestätigt';
    if(monitoredSummary.providerFeeCents===0&&!basis.events.some(e=>e.kind==='payment_fee'))monitoredSummary.providerFeeCents=null;
  }
  const missingFulfilments = basis.subjects.filter(subject =>
    !costCompleteness([subject], basis.coverage, [], []).directComplete);
  const historicTestCostGaps=missingFulfilments.filter(subject=>
    isHistoricalShopTest(subject.kind,subject.id)||isHistoricalShopTest('order',subject.order_id)).length;
  return { basis, events:filtered, effectiveEvents:events, historicalTestCoverage, summary:monitoredSummary, missingFulfilments, historicTestCostGaps };
}
