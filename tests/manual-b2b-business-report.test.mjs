import assert from 'node:assert/strict';
import test from 'node:test';
import {manualB2bLabels} from '../lib/manualB2bOrderState.ts';
import {manualB2bNetReporting} from '../lib/manualB2bNetReporting.ts';

test('one manual B2B read model reports partial payment, reservation and dispatch without implying receipt', () => {
  const state={order_id:'order',received_cents:20000,refunded_cents:0,ordered_units:5,reserved_units:5,delivered_units:0,method:'carrier'};
  assert.deepEqual(manualB2bLabels('confirmed',53500,state),{
    order:'Bestätigte Bestellung',payment:'Teilweise bezahlt',stock:'Bestand reserviert',delivery:'Lieferung ausstehend',
  });
  const delivered={...state,received_cents:53500,reserved_units:3,delivered_units:2};
  assert.equal(manualB2bLabels('confirmed',53500,delivered).delivery,'Teilweise an den Versand übergeben');
  assert.equal(manualB2bLabels('confirmed',53500,delivered).payment,'Vollständig bezahlt');
  assert.equal(manualB2bLabels('cancelled',53500,{...delivered,refunded_cents:32100,reserved_units:0}).order,'Restauftrag beendet');
  assert.equal(manualB2bLabels('confirmed',53500,null).payment,'Zahlungsstatus unbekannt');
});

test('manual net margin counts expenses once and requires full delivery coverage and evidenced tax', () => {
  const orders=[{id:'order',status:'confirmed',total_net_cents:50000,tax_total_cents:3500,total_gross_cents:53500,period_reconciled:true}];
  const subjects=['a','b'].map(id=>({id,order_id:'order',kind:'manual_b2b_delivery'}));
  const categories=['matcha_cogs','packaging','shipping'];
  const expenses=[25000,1000,1500].map((gross_cents,i)=>({
    order_id:'order',manual_b2b_delivery_id:'a',category:categories[i],gross_cents,vat_cents:0,currency:'EUR',
  }));
  const coverage=subjects.flatMap(subject=>categories.map(cost_class=>({
    manual_b2b_delivery_id:subject.id,cost_class,coverage_status:subject.id==='a'?'captured':'confirmed_zero',
  })));
  const report=manualB2bNetReporting(orders,expenses,subjects,coverage);
  assert.deepEqual(report,{orderNet:50000,orderTax:3500,orderGross:53500,directNet:27500,margin:22500,confirmedCount:1});
  assert.equal(manualB2bNetReporting(orders,expenses,subjects,coverage.slice(1)).margin,null);
  assert.equal(manualB2bNetReporting(orders,[{...expenses[0],vat_cents:null}],subjects,coverage).margin,null);
  assert.equal(manualB2bNetReporting([{...orders[0],period_reconciled:false}],expenses,subjects,coverage).margin,null);
});
