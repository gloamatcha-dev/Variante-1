import {readCommercialAnalysis} from '../../../../lib/commercialAnalysisRead.ts';
import {classifyExpenses} from '../../../../lib/commercialCostsRead.ts';
import {clampCommercialPeriod,commercialComparison,commercialEventMatches,commercialExpenseMatches,commercialMetrics} from '../../../../lib/commercialAnalysis.ts';
import { portalPeriod } from "../../../../lib/adminPortalFinance.ts";
import { readExpenseEvidence, readFinanceHistoryRange } from "../../../../lib/adminFinanceOverview.ts";
import { readFinanceSummary } from "../../../../lib/adminPortalFinanceRead.ts";
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";
import { requireAdminIdentity } from "../../../../lib/adminActionRoute.ts";
import { financeTreasuryRead, readAdminStripeTreasury } from '../../../../lib/adminStripeTreasury.ts';
import { readManualB2bReceivables } from "../../../../lib/adminManualB2bReceivables.ts";
import { financeReference, label, uuid } from "../../../../lib/adminPortalModel.ts";
import { readPortalPages } from "../../../../lib/adminPortalRead.ts";
import { historicalShopTestLabel, matchesFinanceDataScope } from "../../../../lib/historicalShopTests.ts";

type ErrorResponse = { error: string };

function json(body: unknown, status: number): Response {
  return Response.json(body, { status });
}

const PAGE_CAP = 10;

function journalAmounts(rows: Record<string, unknown>[], direction:string) {
  if(rows.some(row=>row.direction!=='inflow'&&row.direction!=='outflow'))return null;
  const totals=new Map<string,number>();
  for(const row of rows){
    if(row.direction!==direction)continue;
    const {currency,gross_cents:cents}=row;
    if(typeof currency!=='string'||!/^[A-Z]{3}$/i.test(currency)||typeof cents!=='number'||!Number.isSafeInteger(cents))return null;
    const key=currency.toUpperCase(), next=(totals.get(key)??0)+cents;
    if(!Number.isSafeInteger(next))return null;
    totals.set(key,next);
  }
  return [...totals].sort(([a],[b])=>a.localeCompare(b)).map(([currency,amount])=>({currency,amount}));
}

export async function POST(request: Request): Promise<Response> {
  const gate = await requireAdminIdentity(request, "read_sensitive");
  if (!gate.ok) return gate.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Ungültige Anfrage." } as ErrorResponse, 400);
  }
  if (!body || typeof body !== "object") {
    return json({ error: "Ungültige Anfrage." } as ErrorResponse, 400);
  }

  const admin = getSupabaseAdmin();
  if (!admin) {
    return json({ error: "Nicht verfügbar." } as ErrorResponse, 503);
  }

  const raw = body as Record<string, unknown>;
  const { action } = raw;
  const journalExport=action==='export'&&raw.journal===true;
  const scope = raw.dataScope === 'business' || raw.dataScope === 'test' ? raw.dataScope : 'all';
  if(action==='cancel_manual_income'){
    const write=await requireAdminIdentity(request,'write');
    if(!write.ok)return write.response;
    if(request.headers.get('origin')!==new URL(request.url).origin)return json({error:'Ungültiger Anfrageursprung.'},403);
    const reason=typeof raw.reason==='string'?raw.reason.trim():'';
    if(!uuid(raw.id)||reason.length<3||reason.length>500)return json({error:'Buchung und Stornogrund prüfen.'},400);
    const result=await admin.rpc('admin_cancel_manual_position_v1',{
      actor:write.session.userId,subject:'financial_event',target:raw.id,reason,
    });
    if(result.error||result.data!==true)return json({error:'Diese Einnahme konnte nicht storniert werden.'},result.error?.code==='42501'?403:409);
    return json({ok:true},200);
  }
  let period: ReturnType<typeof portalPeriod>;
  try { period = portalPeriod(raw); } catch { return json({error:"Bitte einen gültigen Zeitraum wählen."},400); }
  try {
    const overview = raw.overview === true;
    if (raw.period === 'all' && (action === 'summary' || (action === 'export'&&!journalExport))) {
      period = await readFinanceHistoryRange(admin, period);
    }
    if (action === 'stripe_reference') {
      const ref = typeof raw.reference === 'string' ? raw.reference : '';
      if (!/^(pi|in)_[A-Za-z0-9]{1,100}$/.test(ref)) return json({error:'Ungültige Stripe-Referenz.'},400);
      const paymentIntent = ref.startsWith('pi_');
      const field = paymentIntent ? 'stripe_payment_intent_id' : 'stripe_invoice_id';
      const [orderEvidence, b2b, annual] = await Promise.all([
        paymentIntent
          ? admin.from('orders').select('id').eq('stripe_payment_intent_id', ref).limit(2)
          : admin.from('checkout_attempts').select('id').eq('stripe_invoice_id', ref).eq('status', 'paid').limit(2),
        admin.from('b2b_payment_schedule').select('supply_agreement_id').eq(field, ref).limit(2),
        paymentIntent
          ? admin.from('annual_plans').select('id').eq(field, ref).limit(2)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (orderEvidence.error || b2b.error || annual.error) throw new Error('Stripe reference lookup unavailable');
      let orderRows = orderEvidence.data ?? [];
      if (!paymentIntent) {
        if (orderRows.length > 1) {
          return Response.json({ok:true,state:'ambiguous',target:null},{headers:{'Cache-Control':'no-store'}});
        }
        const [attempt] = orderRows;
        orderRows = [];
        if (attempt) {
          const linked = await admin.from('orders').select('id').eq('checkout_attempt_id', attempt.id).limit(2);
          if (linked.error) throw new Error('Order reference lookup unavailable');
          orderRows = linked.data ?? [];
        }
      }
      const matches = [
        ...orderRows.map(row => ({kind:'order',id:row.id})),
        ...(b2b.data ?? []).map(row => ({kind:'b2b',id:row.supply_agreement_id})),
        ...(annual.data ?? []).map(row => ({kind:'annual',id:row.id})),
      ];
      return Response.json({ok:true,state:matches.length===1?'linked':matches.length?'ambiguous':'unresolved',
        target:matches.length===1?matches[0]:null},{headers:{'Cache-Control':'no-store'}});
    }
    if (action === 'stripe_treasury') {
      const [config, b2b, manualB2bReceivables] = await Promise.all([
        admin.from('finance_sync_config').select('account_id,known_payment_intent,known_amount_cents').eq('enabled', true).maybeSingle(),
        admin.from('b2b_payment_schedule').select('id', { count: 'exact', head: true })
          .in('status', ['payment_failed', 'action_required']),
        readManualB2bReceivables(admin),
      ]);
      const key = process.env.STRIPE_RECONCILIATION_READ_KEY;
      const treasury = config.error || config.data?.account_id !== 'acct_1U6B3ODI76FH9qsq' || !key?.startsWith('rk_live_')
        ? { payouts: null, available: null, invoices: null }
        : await readAdminStripeTreasury(financeTreasuryRead(key), {
          accountId: config.data.account_id,
          paymentIntentId: config.data.known_payment_intent,
          amountCents: config.data.known_amount_cents,
        }, overview && raw.period === 'all' ? null : period);
      return Response.json({ ok: true, treasury, balanceReadAt:treasury.available?new Date().toISOString():null, manualB2bReceivables, b2bPaymentIssues: b2b.error ? null : b2b.count }, {
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    if(action==='sync_details'){
      const result=await admin.rpc('finance_sync_details_v1');
      if(result.error||!result.data)return json({error:'Syncdetails vorübergehend nicht verfügbar.'},503);
      return json({ok:true,...result.data},200);
    }
    if(action==='commercial_analysis'||action==='commercial_export'){
      let comparison;
      try{comparison=action==='commercial_analysis'?commercialComparison(raw,period):null;}catch{return json({error:'Bitte einen gültigen Vergleichszeitraum wählen.'},400);}
      const currentPeriod=clampCommercialPeriod(period);
      const comparisonPeriod=comparison?clampCommercialPeriod(comparison):null;
      if([currentPeriod,comparisonPeriod].some(range=>range&&
          (Date.parse(range.to)-Date.parse(range.from))>3660*86400000))
        return json({error:'Bitte einen Zeitraum mit höchstens zehn Jahren wählen.'},400);
      const load=(range:typeof period)=>range.from<range.to?readCommercialAnalysis(admin,range,raw,scope):
        {period:range,metrics:commercialMetrics([],[]),months:[],categories:[],areas:[],segments:[],otherCurrencies:false,events:[],expenses:[]};
      const current=await load(currentPeriod);
      if(action==='commercial_export')return json({ok:true,period:current.period,events:current.events.map(row=>({...row,historical_shop_test:historicalShopTestLabel(row)})),expenses:current.expenses},200);
      const previous=comparisonPeriod?await load(comparisonPeriod):null;
      const {events:_events,expenses:_expenses,...report}=current;
      return json({ok:true,...report,comparison:previous?{period:previous.period,metrics:previous.metrics}:null},200);
    }
    if (action === "summary" || (action === "export"&&!journalExport) || action === "missing_costs") {
      const {basis,events,summary,historicalTestCoverage,missingFulfilments:missing,historicTestCostGaps}=await readFinanceSummary(admin,period,scope);
      const {expenses}=basis;
      if(action==='missing_costs'){
        return json({ok:true,orders:missing.filter((s:Record<string,unknown>)=>s.kind==='order').map((s:Record<string,unknown>)=>({order_id:s.id,orders:{order_number:s.reference}})),fulfilments:missing,period},200);
      }
      const expenseEvidence = action === 'summary' && overview
        ? await readExpenseEvidence(admin, period, expenses, raw.period === 'all').catch(() => null)
        : undefined;
      const obligations=await admin.from("creator_commissions").select("id",{count:"exact",head:true}).eq("kind","earned").in("payout_state",["pending","eligible","held"]);
      return json({ok:true,period,summary,historicalTestCoverage,expenseEvidence,costGaps:overview&&missing?{total:missing.length,historicalTests:historicTestCostGaps}:undefined,creatorObligations:obligations.error?null:obligations.count,undatedEvents:basis.undatedEvents,...(action==="export"?{events:events.map(row=>({...row,historical_shop_test:historicalShopTestLabel(row)})),expenses}:{})},200);
    }
    if(action === "list" || action === undefined || journalExport) {
      const page = typeof raw.page === "number" && Number.isSafeInteger(raw.page) ? Math.max(1,raw.page) : 1;
      const columns="*, orders(order_number,customer_snapshot)";
      const filter=(source:ReturnType<ReturnType<typeof admin.from>['select']>)=>{
        let query=raw.undated===true?source.is("occurred_on",null)
          :raw.period==='all'?source.not("occurred_on","is",null)
          :source.gte("occurred_on",period.from).lt("occurred_on",period.to);
        if(["order_payment","annual_prepayment","b2b_settlement","refund","payment_fee","manual_income","manual_b2b_payment"].includes(String(raw.kind)))query=query.eq("kind",raw.kind);
        if(["b2c","b2b","event","internal"].includes(String(raw.channel)))query=query.eq("channel",raw.channel);
        return query;
      };
      const search=typeof raw.search==='string'?raw.search.trim().slice(0,160).toLocaleLowerCase('de-DE'):'';
      const matching=(await readPortalPages(admin,'financial_events',filter,'id',columns))
        .filter(row=>matchesFinanceDataScope(row,scope)&&commercialEventMatches(row,raw)&&(!search||
          [financeReference(row),row.external_reference,row.id,row.note,label(row.kind),label(row.channel)]
            .some(value=>typeof value==='string'&&value.toLocaleLowerCase('de-DE').includes(search))))
        .sort((a,b)=>String(b.occurred_on??'').localeCompare(String(a.occurred_on??''))||String(a.id).localeCompare(String(b.id)));
      const count=matching.length;
      const manual=matching.filter(event=>event.kind==='manual_income');
      for(let start=0;start<manual.length;start+=100){
        const batch=manual.slice(start,start+100);
        const ids=batch.map(event=>event.id);
        const [replaced,cancelled]=await Promise.all([
          admin.rpc('admin_manual_income_replaced_v1',{ids}),
          admin.rpc('admin_manual_cancellation_status_v1',{subject:'financial_event',ids}),
        ]);
        if(replaced.error||!Array.isArray(replaced.data)||cancelled.error||!Array.isArray(cancelled.data))
          throw Error('Manual income correction status unavailable');
        const replacedIds=new Set(replaced.data);
        const cancelledIds=new Set(cancelled.data);
        for(const event of batch){
          event.superseded=replacedIds.has(event.id);
          event.cancelled=cancelledIds.has(event.id);
        }
      }
      const events=(journalExport?matching:matching.slice((page-1)*PAGE_CAP,page*PAGE_CAP))
        .map(row=>({...row,historical_shop_test:historicalShopTestLabel(row)} as Record<string,unknown>));
      let expenses:Awaited<ReturnType<typeof classifyExpenses>>=[];
      if(raw.includeExpenses===true&&raw.undated!==true){
        const allExpenses=await readPortalPages(admin,'business_expenses',q=>raw.period==='all'?q:
          q.gte('occurred_on',period.from).lt('occurred_on',period.to),'id');
        const classified=await classifyExpenses(admin,allExpenses);
        const matches=classified.filter(row=>commercialExpenseMatches(row,raw,scope)&&(!search||
          [row.description,row.vendor,row.id].some(value=>typeof value==='string'&&value.toLocaleLowerCase('de-DE').includes(search))));
        for(let start=0;start<matches.length;start+=100){
          const batch=matches.slice(start,start+100);
          const cancellation=await admin.rpc('admin_manual_cancellation_status_v1',{subject:'business_expense',ids:batch.map(row=>row.id)});
          if(cancellation.error||!Array.isArray(cancellation.data))throw Error('Expense cancellations unavailable');
          const cancelled=new Set(cancellation.data);
          for(const row of batch)expenses.push({...row,cancelled:cancelled.has(row.id)});
        }
        expenses.sort((a,b)=>String(b.occurred_on).localeCompare(String(a.occurred_on)));
      }
      if(journalExport)return json({ok:true,events,expenses,period},200);
      const expensePage=typeof raw.expensePage==='number'&&Number.isSafeInteger(raw.expensePage)
        ? Math.min(Math.max(1,raw.expensePage),Math.max(1,Math.ceil(expenses.length/PAGE_CAP))):1;
      const planIds=[...new Set(events.map(r=>r.annual_plan_id).filter((v):v is string=>typeof v==='string'))];
      if(planIds.length){
        const plans=await admin.from('annual_plans').select('id,variant_id').in('id',planIds);
        if(plans.error)throw new Error('Contract read failed');
        const variants=[...new Set((plans.data??[]).map(p=>p.variant_id).filter(Boolean))];
        if(variants.length){
          const sizes=await admin.from('product_variants').select('id,sku').in('id',variants);
          if(sizes.error)throw new Error('Variant read failed');
          for(const row of events){const plan=plans.data?.find(p=>p.id===row.annual_plan_id);const sku=sizes.data?.find(v=>v.id===plan?.variant_id)?.sku;row.annual_size_label=typeof sku==='string'?sku.match(/^MATCHA-(\d+)G$/)?.[1]??null:null;}
        }
      }
      const references=[...new Set(events.filter(r=>r.kind==='refund').map(r=>r.external_reference).filter((v):v is string=>typeof v==='string'&&!!v))];
      if(references.length){
        const cases=await admin.from('withdrawal_requests').select('resolved_order_id,resolved_annual_plan_id,refund_provider_reference,refund_executed_at').eq('refund_state','executed').in('refund_provider_reference',references);
        if(cases.error)throw new Error('Refund completion read failed');
        for(const row of events){
          if(row.kind!=='refund')continue;
          const matches=(cases.data??[]).filter(w=>w.refund_provider_reference===row.external_reference&&(row.annual_plan_id?w.resolved_annual_plan_id===row.annual_plan_id:row.order_id&&w.resolved_order_id===row.order_id));
          if(matches.length===1)row.workflow_completed_at=matches[0].refund_executed_at;
        }
      }
      const effective=matching.filter(row=>row.cancelled!==true&&row.superseded!==true);
      return json({ok:true,events,expenses:expenses.slice((expensePage-1)*PAGE_CAP,expensePage*PAGE_CAP),expensePage,expenseCount:expenses.length,total:count,page,pageSize:PAGE_CAP,period,
        incoming:journalAmounts(effective,'inflow'),outgoing:journalAmounts(effective,'outflow')},200);
    }
    return json({error:"Unbekannte Aktion."},400);
  }catch{return json({error:"Finanzdaten konnten nicht geladen werden."},503);}
}
