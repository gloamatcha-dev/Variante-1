import assert from 'node:assert/strict';
import test from 'node:test';
import {defaultDocumentFilters as defaults,documentMissingFields,documentPageSize,documentPeriod,filterDocuments} from '../lib/documentList.ts';

const now=new Date('2026-11-29T13:00:00Z');
const template={issuer:'Verpackung Nord GmbH',kind:'expense_receipt',currency:'EUR',net_cents:100,tax_cents:19,gross_cents:119,issued_on:'2026-11-12'};
const documents=[...Array.from({length:30},(_,i)=>({...template,id:`a${i}`,invoice_number:`RE-${i}`,title:`Beleg ${i}`})),
  {...template,id:'x',title:'Büromaterial Oktober',invoice_number:'NR-4711',external_reference:'BUCH-45',net_cents:null,issued_on:'2026-10-19'},
  {...template,id:'y',title:'Alt',invoice_number:'NR-09',issuer:null,tax_cents:null,gross_cents:null,issued_on:null},
  {...template,id:'z',title:'Rechnung GLOA',invoice_number:'GLOA-1',kind:'gloa_invoice',issued_on:'2025-12-04'},
  {...template,id:'w',title:'Korrektur GLOA',invoice_number:'GLOA-2',kind:'gloa_invoice',issued_on:'2026-07-04'},
  {...template,id:'v',title:'Zahlungsnachweis',kind:'stripe_receipt',invoice_number:null,gross_cents:0,issued_on:'2026-08-04'},
];
const linked=new Set(['x','z']);
const types={z:'invoice',w:'correction'};
function read(overrides={}){
  const filters={...defaults,...overrides};
  return filterDocuments(documents,filters,linked,types,{x:['BEST-25114']},documentPeriod(filters,now));
}
const ids=rows=>rows.map(row=>row.id);

test('search matches across all documents before pages and across stored reference types',()=>{
  assert.equal(read().length,35);
  assert.equal(documentPageSize,10);
  assert.equal(read().slice(10,20).length,10);
  for(const query of ['BÜROMATERIAL','verpackung NR-4711','NR-4711','buch-45','25114']){
    assert.deepEqual(ids(read({search:query})),['x']);
  }
  assert.equal(read({search:'verkackung'}).length,0);
});

test('all billing date periods use inclusive calendar boundaries and retain undated rows in all',()=>{
  assert.equal(read({period:'all'}).length,35);
  assert.equal(read({period:'month'}).length,30);
  assert.deepEqual(ids(read({period:'last_month'})),['x']);
  assert.equal(read({period:'quarter'}).length,31);
  assert.equal(read({period:'year'}).length,33);
  assert.deepEqual(ids(read({period:'last_year'})),['z']);
  assert.deepEqual(ids(read({period:'undated'})),['y']);
  assert.deepEqual(ids(read({period:'custom',from:'2026-10-19',to:'2026-10-19'})),['x']);
  assert.equal(read({period:'custom',from:'2026-11-31',to:'2026-12-01'}).length,0);
  assert.deepEqual(documentPeriod({...defaults,period:'last_month'},new Date('2027-01-01T00:00:00+01:00')).period,
    {from:'2026-12-01',to:'2026-12-31'});
});

test('kind, assignment, missing metadata and combined filters distinguish expenses from invoices and references',()=>{
  assert.deepEqual(ids(read({kind:'invoice'})),['z']);
  assert.deepEqual(ids(read({kind:'correction'})),['w']);
  assert.deepEqual(ids(read({kind:'stripe_receipt'})),['v']);
  assert.deepEqual(ids(read({association:'linked'})),['x']);
  assert.equal(read({association:'unlinked'}).length,31);
  assert.deepEqual(ids(read({missing:'net_cents'})),['x']);
  for(const missing of ['tax_cents','gross_cents','issued_on','issuer'])assert.deepEqual(ids(read({missing})),['y']);
  assert.deepEqual(ids(read({missing:'any'})),['x','y']);
  assert.equal(read({missing:'complete'}).length,32);
  assert.equal(documentMissingFields(documents.at(-1)),null);
  assert.deepEqual(ids(read({search:'4711',period:'last_month',kind:'expense_receipt',association:'linked',missing:'net_cents'})),['x']);
});

test('name, issuer, date and amount sorts leave unknowns last and compare known gross amounts within currency',()=>{
  assert.equal(read({sort:'oldest'})[0].id,'z');
  assert.equal(read({sort:'newest'}).at(-1).id,'y');
  assert.equal(read({sort:'issuer'}).at(-1).id,'y');
  assert.equal(read({sort:'name_asc'})[0].id,'y');
  assert.equal(read({sort:'name_desc'})[0].id,'v');
  const mixed=[{...template,id:'eur-low',gross_cents:0},{...template,id:'eur-high',gross_cents:1000},
    {...template,id:'usd',currency:'USD',gross_cents:50},{...template,id:'unknown',gross_cents:null}];
  assert.deepEqual(ids(filterDocuments(mixed,{...defaults,sort:'gross_asc'},linked,{},{})),['eur-low','eur-high','usd','unknown']);
  assert.deepEqual(ids(filterDocuments(mixed,{...defaults,sort:'gross_desc'},linked,{},{})),['eur-high','eur-low','usd','unknown']);
});
