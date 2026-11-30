import type { PortalRow } from './adminPortalModel.ts';
import {costCompleteness,COST_LABELS} from './directCostCoverage.ts';
import type { FinanceSourceCoverage } from './financeSourceCoverage.ts';
/** Server read aggregation of stored events. No order-derived duplicate revenue. */
export function summarizeLedger(events: PortalRow[], expenses: PortalRow[], evidence: PortalRow[] = [], costBasis?: {subjects:PortalRow[];coverage:PortalRow[];months:string[];generalCoverage:PortalRow[];undatedEvents:number;undatedFulfilments:number;providerFeeEvents?:PortalRow[];sourceCoverage?:FinanceSourceCoverage}) {
  const safeNumber=(value:bigint):number|null => {
    const result=Number(value);
    return Number.isSafeInteger(result)?result:null;
  };
  const amount=(rows:PortalRow[],field:string):number|null => {
    let sum=BigInt(0);
    for(const row of rows){
      const cents=row[field];
      if(typeof cents!=='number'||!Number.isSafeInteger(cents))return null;
      sum+=BigInt(cents);
    }
    return safeNumber(sum);
  };
  const income=events.filter(r=>r.direction==='inflow');
  const refunds=events.filter(r=>r.kind==='refund');
  const fees=events.filter(r=>r.kind==='payment_fee');
  const coverage = { checkedPositive: 0, checkedZero: 0, notApplicable: 0, pending: 0, missing: 0, complete: false };
  for (const payment of income) {
    if(payment.kind==='manual_income'||payment.kind==='manual_b2b_payment'){coverage.notApplicable++;continue;}
    const matches = evidence.filter(r=>r.income_event_id===payment.id);
    const row = matches.length === 1 ? matches[0] : null;
    if (!row) coverage.missing++;
    else if (row.capture_status==='checked' && row.fee_cents===0) coverage.checkedZero++;
    else if (row.capture_status==='checked' && typeof row.fee_cents==='number' && row.fee_cents>0 && row.fee_event_id) coverage.checkedPositive++;
    else if (row.capture_status==='not_applicable') coverage.notApplicable++;
    else coverage.pending++;
  }
  coverage.complete = coverage.pending===0 && coverage.missing===0;
  const sourceComplete = costBasis?.sourceCoverage?.status === 'checked' && costBasis.sourceCoverage.complete;
  if (costBasis?.sourceCoverage && !sourceComplete) coverage.complete = false;
  const direct=expenses.filter(r=>r.category!=='general'&&r.category!=='payment_fee');
  const general=expenses.filter(r=>r.category==='general');
  const costs=costBasis?costCompleteness(costBasis.subjects,costBasis.coverage,costBasis.months,costBasis.generalCoverage):null;
  const manualPaymentFeeCount=expenses.filter(r=>r.category==='payment_fee').length;
  const incomeMoney=amount(income,'gross_cents');
  const refundMoney=amount(refunds,'gross_cents');
  const directMoney=amount(direct,'gross_cents');
  const generalMoney=amount(general,'gross_cents');
  const feeMoney=amount(fees,'gross_cents');
  const positiveEvidence=evidence.filter(r=>r.capture_status==='checked'&&typeof r.fee_cents==='number'&&r.fee_cents>0);
  const feeIntegrity=positiveEvidence.every(r=>(costBasis?.providerFeeEvents??fees).some(f=>f.id===r.fee_event_id&&f.gross_cents===r.fee_cents))&&fees.every(f=>positiveEvidence.some(r=>r.fee_event_id===f.id));
  const contributionCovered=!!costs&&sourceComplete&&costs.directComplete&&coverage.complete&&feeIntegrity&&manualPaymentFeeCount===0&&costBasis?.undatedEvents===0&&costBasis?.undatedFulfilments===0;
  const contributionMarginCents=contributionCovered&&incomeMoney!==null&&refundMoney!==null&&directMoney!==null&&feeMoney!==null
    ?safeNumber(BigInt(incomeMoney)-BigInt(refundMoney)-BigInt(directMoney)-BigInt(feeMoney)):null;
  const resultCents=contributionMarginCents!==null&&costs?.generalComplete&&generalMoney!==null
    ?safeNumber(BigInt(contributionMarginCents)-BigInt(generalMoney)):null;
  const costBlockers=costs?Object.entries(costs.missing).filter(([,n])=>n>0).map(([key,n])=>`${COST_LABELS[key]} bei ${n} Lieferungen`):['Kostenabdeckung nicht geprüft'];
  if (!sourceComplete) costBlockers.push(costBasis?.sourceCoverage?.status === 'checked'
    ? `Ledger-Abgleich unvollständig: ${costBasis.sourceCoverage.missingPayments} Zahlungen, ${costBasis.sourceCoverage.missingRefunds} Erstattungen fehlen oder weichen ab; ${costBasis.sourceCoverage.conflicts} Widersprüche in lokalen Buchungsbelegen. Angezeigte Einnahmen und Refunds sind nur erfasste Teilbeträge.`
    : 'Vollständigkeit der Zahlungen und Erstattungen nicht geprüft.');
  const localWarnings=(costBasis?.sourceCoverage?.localDataWarnings??0)-(costBasis?.sourceCoverage?.historicalNoRefundIndication??0);
  if(localWarnings>0)costBlockers.push(`Lokale Datenvollständigkeit: ${localWarnings} unvollständige oder abweichende Erstattungssnapshots mit möglicher Relevanz für diesen Bericht. Unbekannte Beträge bleiben unbekannt.`);
  if(coverage.pending+coverage.missing>0)costBlockers.push(`Providergebühr bei ${coverage.pending+coverage.missing} Zahlungen`);
  if(!feeIntegrity)costBlockers.push('Providergebühren-Ereignisse nicht vollständig zugeordnet');
  if(manualPaymentFeeCount)costBlockers.push('Manuelle Zahlungsgebühren müssen abgegrenzt werden.');
  if(costBasis&&(costBasis.undatedEvents||costBasis.undatedFulfilments))costBlockers.push('Ereignisse oder Lieferungen ohne gesichertes Datum');
  if(contributionCovered&&contributionMarginCents===null)costBlockers.push('Ein Betrag für den Deckungsbeitrag fehlt oder ist nicht als exakter Centbetrag darstellbar.');
  if(contributionMarginCents!==null&&costs?.generalComplete&&resultCents===null)costBlockers.push('Das Ergebnis ist wegen fehlender oder nicht exakt darstellbarer Centbeträge unbekannt.');
  const channels=[...new Set(events.map(r=>String(r.channel)))].map(channel=>({
    channel, incomeCents:amount(income.filter(r=>r.channel===channel),'gross_cents'),
    refundCents:amount(refunds.filter(r=>r.channel===channel),'gross_cents'),
    knownCostCents:expenses.some(r=>r.channel===channel)?amount(expenses.filter(r=>r.channel===channel),'gross_cents'):null,
  }));
  return {
    incomeCents:incomeMoney, refundCents:refundMoney,
    directCostCents:direct.length?directMoney:costs?.directComplete?0:null,
    generalCostCents:general.length?generalMoney:costs?.generalComplete?0:null,
    providerFeeCents:fees.length?feeMoney:coverage.complete && coverage.checkedPositive===0 ? 0 : null,
    providerFeeCoverage:coverage,
    providerFeeCoverageLabel:coverage.complete?'Providergebühren vollständig geprüft':coverage.checkedPositive+coverage.checkedZero+coverage.notApplicable>0?'Providergebühren teilweise erfasst':'Providergebühren noch unvollständig',
    storedIncomeNetCents:income.length?amount(income,'net_cents'):null,
    storedIncomeTaxCents:income.length?amount(income,'tax_cents'):null,
    storedRefundNetCents:refunds.length?amount(refunds,'net_cents'):null,
    storedRefundTaxCents:refunds.length?amount(refunds,'tax_cents'):null,
    storedInputTaxCents:expenses.length?amount(expenses,'vat_cents'):null,
    expensesWithUnknownTax: expenses.filter(expense => expense.vat_cents == null).length,
    recordedOpenExpenseCents: expenses.some(expense => !['open', 'paid'].includes(String(expense.payment_status)))
      ? null : amount(expenses.filter(expense => expense.payment_status === 'open'), 'gross_cents'),
    resultCents,contributionMarginCents,contributionComplete:contributionMarginCents!==null,resultComplete:resultCents!==null,
    manualPaymentFeeAmbiguity:manualPaymentFeeCount>0,manualPaymentFeeCount,costBlockers,openGeneralMonths:costs?.openMonths??[],
    sourceCoverage: costBasis?.sourceCoverage ?? null,
    completeness:sourceComplete?'Interner Ledger mit Zahlungsquellen abgeglichen; Ergebnis nur bei vollständigen Gebühren und Kosten.':'Einnahmen und Refunds zeigen ausschließlich erfasste Ledger-Beträge. Zahlungsabgleich unvollständig oder unbekannt; fehlende Buchungen werden nicht als null Euro bestätigt.',
    missingCostCategories:income.length?[
      ...[['matcha_cogs','Wareneinsatz'],['packaging','Verpackung'],['shipping','Carrier-Versand'],['other_direct','Sonstige direkte Kosten']].filter(([key])=>!direct.some(r=>r.category===key)).map(([,name])=>name),
      ...(!fees.length&&!direct.some(r=>r.category==='payment_fee')?['Zahlungsgebühren']:[]),
    ]:[],
    eventCount:events.length, expenseCount:expenses.length, channels,
  };
}
export function portalPeriod(raw:Record<string,unknown>,today=new Date()) {
  const berlin=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin'}).format(today);
  const year=Number(berlin.slice(0,4)),month=Number(berlin.slice(5,7))-1;
  const iso=(date:Date)=>date.toISOString().slice(0,10);
  if(raw.period==='quarter'){const start=Math.floor(month/3)*3;return {from:iso(new Date(Date.UTC(year,start,1))),to:iso(new Date(Date.UTC(year,start+3,1)))};}
  if(raw.period==='year')return {from:`${year}-01-01`,to:`${year+1}-01-01`};
  if(raw.period==='last_month')return {from:iso(new Date(Date.UTC(year,month-1,1))),to:iso(new Date(Date.UTC(year,month,1)))};
  if(raw.period==='custom' && typeof raw.from==='string' && typeof raw.to==='string'
    && /^\d{4}-\d{2}-\d{2}$/.test(raw.from) && /^\d{4}-\d{2}-\d{2}$/.test(raw.to)
    && !Number.isNaN(Date.parse(raw.from)) && !Number.isNaN(Date.parse(raw.to))
    && iso(new Date(raw.from))===raw.from && iso(new Date(raw.to))===raw.to && raw.from<=raw.to){
    const end=new Date(raw.to+'T12:00:00Z');end.setUTCDate(end.getUTCDate()+1);
    return {from:raw.from,to:iso(end)};
  }
  if(raw.period==='custom')throw new Error('Bitte einen gültigen Zeitraum mit Anfangs- und Enddatum wählen.');
  return {from:iso(new Date(Date.UTC(year,month,1))),to:iso(new Date(Date.UTC(year,month+1,1)))};
}
