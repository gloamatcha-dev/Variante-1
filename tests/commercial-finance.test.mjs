import test from 'node:test';
import assert from 'node:assert/strict';
import {portalPeriod} from '../lib/adminPortalFinance.ts';
import {clampCommercialPeriod,commercialComparison,commercialMetrics,commercialMonthSeries} from '../lib/commercialAnalysis.ts';
import {accountingCategory,businessArea,costCategory} from '../lib/commercialCosts.ts';

test('calendar comparisons use whole months, quarters, years and an inclusive custom end',()=>{
  const now=new Date('2026-11-29T15:00:00Z');
  const current=portalPeriod({period:'quarter'},now);
  assert.deepEqual(current,{from:'2026-10-01',to:'2027-01-01'});
  assert.deepEqual(commercialComparison({compare:'month'},current),{from:'2026-09-01',to:'2026-10-01'});
  assert.deepEqual(commercialComparison({compare:'quarter'},current),{from:'2026-07-01',to:'2026-10-01'});
  assert.deepEqual(commercialComparison({compare:'year'},current),{from:'2025-01-01',to:'2026-01-01'});
  assert.deepEqual(commercialComparison({compare:'custom',compareFrom:'2026-08-03',compareTo:'2026-08-04'},current),
    {from:'2026-08-03',to:'2026-08-05'});
  const clamped=clampCommercialPeriod(current,now);
  assert.deepEqual(commercialMonthSeries(clamped,[],[],false).map(row=>row.month),['2026-10','2026-11']);
});

test('missing tax, zero tax, provider fees and the historical fee expense remain distinct',()=>{
  const events=[{kind:'payment_fee',gross_cents:321,occurred_on:'2026-11-03'}];
  const expenses=[{category:'general',gross_cents:1234,vat_cents:null,occurred_on:'2026-11-01'},
    {category:'general',gross_cents:1000,vat_cents:0,occurred_on:'2026-11-02'},
    {category:'payment_fee',gross_cents:321,vat_cents:null,occurred_on:'2026-11-03'}];
  const metrics=commercialMetrics(events,expenses);
  assert.equal(metrics.expenses,2234);
  assert.equal(metrics.fees,321);
  assert.equal(metrics.legacyFees,321);
  assert.equal(metrics.expenseTax,0);
  assert.equal(metrics.missingTax,1);
  assert.equal(metrics.income,null);
  assert.equal(metrics.result,null);
  assert.equal(commercialMetrics([],[],{incomeCents:0}).income,0);
  assert.equal(commercialMonthSeries({from:'2026-11-01',to:'2026-12-01'},events,expenses,true)[0].result,-2555);
});

test('classification is independent of order accounting and preserves unmapped history',()=>{
  assert.equal(accountingCategory('matcha_cogs',false),'general');
  assert.equal(accountingCategory('matcha_cogs',true),'matcha_cogs');
  assert.equal(accountingCategory('catering_expenses',false),'general');
  assert.equal(businessArea('catering','internal'),'catering');
  assert.equal(costCategory(undefined,'other_direct'),undefined);
});
