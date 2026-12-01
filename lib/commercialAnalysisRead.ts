import type {SupabaseClient} from '@supabase/supabase-js';
import type {PortalRow} from './adminPortalModel.ts';
import {readFinanceSummary} from './adminPortalFinanceRead.ts';
import {classifyExpenses} from './commercialCostsRead.ts';
import {areaLabel,categoryLabel,isBusinessArea,isCostCategory} from './commercialCosts.ts';

import type {FinanceDataScope} from './historicalShopTests.ts';
import {commercialEventMatches,commercialExpenseMatches,commercialMetrics,commercialMonthSeries,type AnalysisPeriod} from './commercialAnalysis.ts';
import {manualB2bNetReporting} from './manualB2bNetReporting.ts';

export async function readCommercialAnalysis(admin:SupabaseClient,period:AnalysisPeriod,query:PortalRow,scope:FinanceDataScope){
  const read=await readFinanceSummary(admin,period,scope);
  const expenseRows=await classifyExpenses(admin,read.basis.expenses);
  const events=read.effectiveEvents.filter(row=>commercialEventMatches(row,query));
  const expenses=expenseRows.filter(row=>commercialExpenseMatches(row,query,scope));
  const euros=(row:PortalRow)=>row.currency==='EUR';
  const euroEvents=events.filter(euros),euroExpenses=expenses.filter(euros);
  const otherCurrencies=euroEvents.length!==events.length||euroExpenses.length!==expenses.length;
  const completeScope=!isBusinessArea(query.businessArea)&&!isCostCategory(query.costCategory)&&
    expenses.length===expenseRows.length&&!otherCurrencies;
  const metrics=commercialMetrics(euroEvents,euroExpenses,completeScope?read.summary:undefined);
  const grouped=(key:(row:PortalRow)=>string)=>{
    const groups=new Map<string,PortalRow[]>();
    for(const expense of euroExpenses.filter(row=>row.category!=='payment_fee')){
      const label=key(expense);
      const group=groups.get(label)??[];group.push(expense);groups.set(label,group);
    }
    return [...groups].map(([label,rows])=>({label,amount:commercialMetrics([],rows).expenses}))
      .sort((a,b)=>(b.amount??0)-(a.amount??0));
  };
  const manualOrders=read.basis.manualOrders??[];
  const manualB2b=manualOrders.length&&scope!=='test'&&!isCostCategory(query.costCategory)
    && (!isBusinessArea(query.businessArea)||query.businessArea==='b2b')
    ? manualB2bNetReporting(manualOrders,expenseRows,read.basis.subjects,read.basis.coverage) : null;
  return {period,metrics,otherCurrencies,manualB2b,
    months:commercialMonthSeries(period,euroEvents,euroExpenses,completeScope&&read.summary.resultComplete),
    categories:grouped(row=>categoryLabel(row.cost_category,row.category)),
    areas:grouped(row=>areaLabel(row.business_area,row.channel)),
    segments:['b2b','b2c','event','catering'].map(area=>({area,
      ...commercialMetrics(euroEvents.filter(row=>commercialEventMatches(row,{businessArea:area})),
        euroExpenses.filter(row=>commercialExpenseMatches(row,{businessArea:area},scope)))})),
    events,expenses};
}
