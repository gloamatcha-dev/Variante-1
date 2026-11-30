import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as finance from '../lib/financeSummary.ts';
import * as amounts from '../lib/documentAmountInput.ts';

const require = createRequire(import.meta.url);
const compiled = ts.transpileModule(readFileSync(new URL('../app/AdminCosts.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function find(node, predicate) {
  if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
  if (!node || typeof node !== 'object') return;
  return predicate(node) ? node : find(node.props?.children, predicate);
}

test('Euro input preserves cents and rejects ambiguous or out-of-range amounts',()=>{
  for(const [input,cents] of [['34,94',3494],['34.94',3494],['0,01',1],['2',200],['21474836,47',2147483647]]){
    assert.equal(amounts.parseDocumentAmountInput(input),cents);
    assert.equal(amounts.parseDocumentAmountInput(amounts.formatDocumentAmountInput(cents)),cents);
  }
  for(const input of ['', '1.234,56', '1,005', '-1', '21474836,48'])assert.equal(amounts.parseDocumentAmountInput(input),null);
});

test('inline editing follows the selected row, filters compose, paging shows ten, and bulk status refreshes confirmed rows',async()=>{
  const today=finance.berlinDateOf(new Date().toISOString());
  const month=finance.monthPeriod(today),last=finance.previousMonthPeriod(today);
  const id=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
  const fixtures=Array.from({length:13},(_,i)=>({
    id:id(i),occurredOn:month.from,category:'general',orderId:null,grossCents:100,vatCents:null,
    currency:'EUR',channel:i<12?'internal':'b2b',paymentStatus:'open',vendor:'Example vendor',
    description:'Expense '+i,receiptLabels:[i===11?'Document X-781':''],cancelled:false,
  })).concat([{id:id(40),occurredOn:last.from,description:'Earlier expense',grossCents:100,vatCents:null,category:'general',
    channel:'internal',paymentStatus:'open',currency:'EUR'}]);
  const requests=[],slots=[],pending=[];
  let cursor=0,confirm=false,fail=false;
  const hook=initial=>{const i=cursor++;if(!(i in slots))slots[i]=initial();return i;};
  const changed=(slot,deps)=>!slot.deps||deps.some((value,i)=>!Object.is(value,slot.deps[i]));
  const react={
    Fragment:require('react').Fragment,
    useState(initial){const i=hook(()=>typeof initial==='function'?initial():initial);return[slots[i],v=>{slots[i]=typeof v==='function'?v(slots[i]):v;}]},
    useRef(initial){return slots[hook(()=>({current:initial}))];},
    useCallback(callback,deps){const i=hook(()=>({}));if(changed(slots[i],deps))slots[i]={callback,deps};return slots[i].callback;},
    useEffect(callback,deps){const i=hook(()=>({}));if(changed(slots[i],deps))pending.push(()=>{
      slots[i].cleanup?.();slots[i]={deps,cleanup:callback()};
    });},
  };
  const exports={};
  const imports={react,'./AdminExpenseReceiptAssignment':{},'../lib/financeSummary':finance,
    '../lib/adminOrdersQuery':{formatCents:String},'../lib/documentAmountInput':amounts,'./AdminPortalExpenseOrder':{}};
  vm.runInNewContext(compiled,{exports,require:id=>imports[id]??require(id),crypto:globalThis.crypto,window:{confirm:()=>confirm},fetch:async(_,opts)=>{
    const body=JSON.parse(opts.body);requests.push(body);
    if(body.action==='set_payment_status'){
      if(fail)return Response.json({error:'Protected expense'}, {status:409});
      for(const row of fixtures)if(body.expenseIds.includes(row.id))row.paymentStatus=body.paymentStatus;
      return Response.json({ok:true,expenseIds:body.expenseIds});
    }
    if(body.action==='update_expense'){
      const edited=fixtures.find(row=>row.id===body.expenseId);
      edited.grossCents=body.grossCents;
      return Response.json({ok:true});
    }
    const period={from:body.from,to:body.to};
    const expenses=fixtures.filter(row=>row.occurredOn>=period.from&&row.occurredOn<=period.to);
    return Response.json({ok:true,expenses,summary:finance.buildFinanceSummary({period,expenses,orders:[]})});
  }});
  const props={expensesOnly:true,onSessionLost(){}};
  const render=()=>{
    cursor=0;const tree=exports.AdminCosts(props);
    pending.splice(0).forEach(effect=>effect());
    return tree;
  };
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  const button=(tree,label)=>find(tree,node=>node.type==='button'&&node.props.children===label);
  const table=tree=>find(tree,node=>node.type==='table'&&node.props.className.includes('ops-costs-ledger'));
  const rows=tree=>find(table(tree),node=>node.type==='tbody').props.children;
  const status=(row)=>find(row,node=>node.type==='td'&&node.props['data-label']==='Status').props.children;
  const edit=(row,tree=render())=>button(rows(tree)[row],'Ändern');
  const check=(tree,description)=>find(tree,node=>node.type==='input'&&node.props['aria-label']?.endsWith(': '+description));
  const search=value=>find(render(),node=>node.type==='input'&&node.props.type==='search').props.onChange({target:{value}});

  render();await settle();
  assert.equal(rows(render()).length,10);
  const analysis=()=>find(render(),node=>node.type?.name==='ExpenseCostOverview');
  const metrics=tree=>find(tree,node=>node.type==='dl').props.children.filter(Boolean).map(node=>node.props.children[1].props.children);
  const overview=()=>analysis().type(analysis().props);
  assert.equal(analysis().props.rows.length,13);
  assert.deepEqual(Array.from(metrics(overview())),['1300','Keine Positionen','1300','1300','Keine Positionen','Unbekannt']);
  const related=[{...fixtures[0],vatCents:19},{...fixtures[1],category:'shipping',vatCents:0},{...fixtures[2],cancelled:true},
    {...fixtures[13],vatCents:null}];
  const testView=analysis().type({...analysis().props,rows:related,incomplete:true});
  assert.deepEqual(Array.from(metrics(testView)),['300','Keine Positionen','300','200','100','19']);
  assert.ok(find(testView,node=>node.type==='p'&&typeof node.props.children==='string'&&node.props.children.includes('unvollst')));
  const groups=find(testView,node=>node.props.className==='ops-expense-analysis-groups').props.children;
  const months=groups[1].props.children[1];
  assert.equal(months.length,2);
  assert.match(months[0].props.children[0].props.children[1].props.children.join(''),/2 Positionen.*200/);
  assert.match(months[1].props.children[0].props.children[1].props.children.join(''),/1 Positionen.*100/);
  find(overview(),node=>node.type==='select').props.onChange({target:{value:'shipping'}});
  assert.equal(analysis().props.category,'shipping');
  assert.deepEqual(Array.from(metrics(overview())),[...Array(5).fill('Keine Positionen'),'Unbekannt']);
  assert.equal(rows(render()).length,10);
  button(render(),'Weiter').props.onClick();
  let tree=render();
  assert.equal(rows(tree).length,3);
  edit(1,tree).props.onClick();
  tree=render();
  const [row,editor]=rows(tree)[1].props.children;
  assert.equal(row.type,'tr');
  assert.equal(editor.props.className,'ops-expense-edit-row');
  assert.match(find(editor,node=>node.type==='h4').props.children.join(''),/Expense 11/);
  assert.equal(find(editor,node=>node.type==='input'&&node.props.inputMode==='decimal').props.value,'1,00');
  button(tree,'Zurück').props.onClick();
  assert.equal(rows(render()).length,10);
  search('x-781 example');
  tree=render();
  assert.equal(rows(tree).length,1);
  assert.equal(rows(tree)[0].props.children[1].props.className,'ops-expense-edit-row');
  button(tree,'Bearbeitung abbrechen').props.onClick();
  edit(0).props.onClick();
  find(render(),node=>node.type==='input'&&node.props.inputMode==='decimal').props.onChange({target:{value:'1,01'}});
  await button(render(),'Änderung speichern').props.onClick();
  assert.equal(requests.findLast(body=>body.action==='update_expense').grossCents,101);
  search('missing');
  assert.match(find(table(render()),node=>node.props.className==='ops-empty').props.children,/Keine Position/);
  search('');
  find(render(),node=>node.type==='select'&&node.props.value==='this_month').props.onChange({target:{value:'last_month'}});
  render();await settle();
  assert.deepEqual([requests.at(-1).from,requests.at(-1).to],[last.from,last.to]);
  assert.equal(rows(render()).length,1);
  assert.equal(analysis().props.rows[0].description,'Earlier expense');
  find(render(),node=>node.type==='select'&&node.props.value==='last_month').props.onChange({target:{value:'this_month'}});
  render();await settle();

  assert.equal(button(render(),'Status ändern').props.disabled,true);
  for(const i of [0,1])check(render(),'Expense '+i).props.onChange({target:{checked:true}});
  button(render(),'Status ändern').props.onClick();
  assert.equal(requests.filter(body=>body.action==='set_payment_status').length,0);
  confirm=true;fail=true;
  button(render(),'Status ändern').props.onClick();await settle();
  assert.match(find(render(),node=>node.props.role==='alert').props.children,/Protected expense/);
  assert.equal(status(rows(render())[0]),finance.EXPENSE_PAYMENT_STATUS_LABEL.open);
  fail=false;
  button(render(),'Status ändern').props.onClick();await settle();
  assert.deepEqual(requests.findLast(body=>body.action==='set_payment_status'),{
    action:'set_payment_status',expenseIds:[id(0),id(1)],paymentStatus:'paid',confirmed:true,
  });
  assert.equal(status(rows(render())[0]),finance.EXPENSE_PAYMENT_STATUS_LABEL.paid);
  assert.equal(status(rows(render())[1]),finance.EXPENSE_PAYMENT_STATUS_LABEL.paid);
  assert.equal(status(rows(render())[2]),finance.EXPENSE_PAYMENT_STATUS_LABEL.open);
  const labelSelect=label=>find(find(render(),node=>node.type==='label'&&node.props.children?.[0]===label),node=>node.type==='select');
  labelSelect('Zahlungsstatus').props.onChange({target:{value:'paid'}});
  assert.equal(rows(render()).length,2);
  search('expense 1');
  assert.equal(rows(render()).length,1);
  assert.equal(status(rows(render())[0]),finance.EXPENSE_PAYMENT_STATUS_LABEL.paid);
  labelSelect('Geschäftsbereich').props.onChange({target:{value:'b2b'}});
  assert.match(find(table(render()),node=>node.props.className==='ops-empty').props.children,/Keine Position/);
  fixtures.push({...fixtures[0],id:id(50),description:'Stornierter Referenzbeleg',paymentStatus:'paid',
    cancelled:true,cancelledAt:'2026-11-30T12:00:00Z'});
  button(render(),'Neu laden').props.onClick();await settle();
  labelSelect('Geschäftsbereich').props.onChange({target:{value:'all'}});
  labelSelect('Zahlungsstatus').props.onChange({target:{value:'all'}});
  search('stornierter');
  assert.match(find(table(render()),node=>node.props.className==='ops-empty').props.children,/Keine Position/);
  labelSelect('Bestand').props.onChange({target:{value:'cancelled'}});
  const history=rows(render());
  assert.equal(history.length,1);
  assert.equal(find(history,node=>node.type==='strong')?.props.children,'Storniert');
  assert.equal(find(history,node=>node.type==='small')?.props.children,'30.11.2026');
  assert.equal(check(render(),'Stornierter Referenzbeleg'),undefined);
  assert.equal(button(history,'Ändern'),undefined);
  assert.equal(button(history,'Stornieren'),undefined);
  labelSelect('Bestand').props.onChange({target:{value:'all'}});
  search('');
  assert.equal(rows(render()).length,10);
  button(render(),'Weiter').props.onClick();
  assert.equal(rows(render()).length,4);
});
