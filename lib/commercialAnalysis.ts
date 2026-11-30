import {businessArea,costCategory,isBusinessArea,isCostCategory} from './commercialCosts.ts';
import {isHistoricalShopTest} from './historicalShopTests.ts';
import {portalPeriod} from './adminPortalFinance.ts';
import type {PortalRow} from './adminPortalModel.ts';
import type {FinanceDataScope} from './historicalShopTests.ts';

export type AnalysisPeriod={from:string;to:string};
export type Metrics=ReturnType<typeof commercialMetrics>;
const iso=(value:Date)=>value.toISOString().slice(0,10);
const monthStart=(year:number,month:number)=>iso(new Date(Date.UTC(year,month,1)));
export function commercialComparison(raw:PortalRow,current:AnalysisPeriod):AnalysisPeriod|null {
  if(raw.compare==='custom')return portalPeriod({period:'custom',from:raw.compareFrom,to:raw.compareTo});
  const year=Number(current.from.slice(0,4)),month=Number(current.from.slice(5,7))-1;
  if(raw.compare==='month')return {from:monthStart(year,month-1),to:monthStart(year,month)};
  if(raw.compare==='quarter'){
    const start=Math.floor(month/3)*3;
    return {from:monthStart(year,start-3),to:monthStart(year,start)};
  }
  if(raw.compare==='year')return {from:monthStart(year-1,0),to:monthStart(year,0)};
  return null;
}
export function clampCommercialPeriod(period:AnalysisPeriod,now=new Date()):AnalysisPeriod {
  const local=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin'}).format(now);
  const end=new Date(local+'T12:00:00Z');end.setUTCDate(end.getUTCDate()+1);
  return {...period,to:period.to<iso(end)?period.to:iso(end)};
}
export function expenseInScope(row:PortalRow,scope:FinanceDataScope) {
  const test=isHistoricalShopTest('order',row.order_id);
  return scope==='all'||test===(scope==='test');
}
export function commercialExpenseMatches(row:PortalRow,query:PortalRow,scope:FinanceDataScope){
  return expenseInScope(row,scope)&&
    (!isBusinessArea(query.businessArea)||businessArea(row.business_area,row.channel)===query.businessArea)&&
    (!isCostCategory(query.costCategory)||costCategory(row.cost_category,row.category)===query.costCategory);
}
export function commercialEventMatches(row:PortalRow,query:PortalRow) {
  return (!isBusinessArea(query.businessArea)||businessArea(null,row.channel)===query.businessArea)&&
    (!isCostCategory(query.costCategory)||(query.costCategory==='payment_fee'&&row.kind==='payment_fee'));
}
const amount=(rows:PortalRow[],key:string)=>rows.length&&rows.every(row=>Number.isSafeInteger(row[key]))
  ? rows.reduce((sum,row)=>sum+Number(row[key]),0) : null;
export function commercialMetrics(events:PortalRow[],expenses:PortalRow[],summary?:PortalRow) {
  const operating=expenses.filter(row=>row.category!=='payment_fee');
  const incoming=events.filter(row=>row.direction==='inflow');
  const refunds=events.filter(row=>row.kind==='refund');
  const fees=events.filter(row=>row.kind==='payment_fee');
  const taxes=operating.filter(row=>Number.isSafeInteger(row.vat_cents));
  const incomeTaxes=incoming.filter(row=>Number.isSafeInteger(row.tax_cents));
  const refundTaxes=refunds.filter(row=>Number.isSafeInteger(row.tax_cents));
  return {
    income:amount(incoming,'gross_cents')??(summary?.incomeCents===0?0:null),
    refunds:amount(refunds,'gross_cents')??(summary?.refundCents===0?0:null),
    expenses:amount(operating,'gross_cents')??(summary?.directCostCents===0&&summary.generalCostCents===0?0:null),
    fees:amount(fees,'gross_cents')??(summary?.providerFeeCents===0?0:null),
    direct:amount(operating.filter(row=>row.category!=='general'),'gross_cents')??(summary?.directCostCents===0?0:null),
    overhead:amount(operating.filter(row=>row.category==='general'),'gross_cents')??(summary?.generalCostCents===0?0:null),
    result:typeof summary?.resultCents==='number'?summary.resultCents:null,
    margin:typeof summary?.contributionMarginCents==='number'?summary.contributionMarginCents:null,
    expenseTax:amount(taxes,'vat_cents'),missingTax:operating.length-taxes.length,expenseCount:operating.length,
    incomeTax:amount(incomeTaxes,'tax_cents'),refundTax:amount(refundTaxes,'tax_cents'),
    missingIncomeTax:incoming.length-incomeTaxes.length,incomeCount:incoming.length,
    missingRefundTax:refunds.length-refundTaxes.length,refundCount:refunds.length,
    legacyFees:amount(expenses.filter(row=>row.category==='payment_fee'),'gross_cents'),
  };
}
export function commercialMonthSeries(period:AnalysisPeriod,events:PortalRow[],expenses:PortalRow[],complete:boolean){
  const first=new Date(period.from.slice(0,7)+'-01T12:00:00Z');
  const result=[];
  for(let date=first;iso(date)<period.to;date.setUTCMonth(date.getUTCMonth()+1)){
    const month=iso(date).slice(0,7);
    const metrics=commercialMetrics(events.filter(row=>String(row.occurred_on).startsWith(month)),
      expenses.filter(row=>String(row.occurred_on).startsWith(month)));
    result.push({month,...metrics,result:complete
      ? (metrics.income??0)-(metrics.refunds??0)-(metrics.expenses??0)-(metrics.fees??0):null});
  }
  return result;
}
