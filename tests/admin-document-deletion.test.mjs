import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const require=createRequire(import.meta.url);
const source=readFileSync(new URL('../app/AdminPortalDocuments.tsx',import.meta.url),'utf8');
const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
const BusinessTable=()=>null;
const RecordDetails=()=>null;
const noop=()=>null;

function portal(canCleanup=true,links=[],documentOverrides={},failure,cancelledExpenseIds=[]){
  const state=[];
  let cursor=0,refreshes=0;
  const requests=[];
  const row={id:'fixture',title:'Synthetischer Beleg',kind:'other',file_sha256:'checksum',storage_path:'fixture/original.pdf',...documentOverrides};
  const react={
    useState(initial){
      const index=cursor++;
      if(!Object.hasOwn(state,index))state[index]=initial;
      return [state[index],value=>{state[index]=typeof value==='function'?value(state[index]):value;}];
    },
    useRef(initial){return react.useState({current:initial})[0];},
  };
  const exports={};
  vm.runInNewContext(code,{exports,Error,require(name){
    if(name==='react')return react;
    if(name.endsWith('AdminPortalShared'))return {BusinessTable,RecordDetails,ReadState:noop,
      portalRequest:async(_,request)=>{requests.push(request);if(failure)throw Error(failure);return {ok:true};},
      usePortalRead:()=>({data:{documents:[row],links,canCleanup,cancelledExpenseIds},refresh:()=>refreshes++})};
    if(name.includes('adminPortalModel'))return {text:String,date:String,label:String};
    if(name==='../lib/commercialCosts.ts'||name==='../lib/documentList.ts')return require(name);
    if(name.startsWith('.'))return {AdminDocumentFacts:noop,documentAmount:String};
    return require(name);
  }});
  const render=(historical=false)=>{cursor=0;return exports.AdminPortalDocuments({historical});};
  return {row,requests,render,refreshes:()=>refreshes};
}

function find(node,match){
  if(Array.isArray(node))return node.map(child=>find(child,match)).find(Boolean);
  if(!node||typeof node!=='object')return;
  return match(node)?node:find(node.props?.children,match);
}
const byType=type=>node=>node.type===type;
const submit=mode=>({preventDefault(){},nativeEvent:{submitter:{getAttribute:()=>mode}}});
const deleteAction=app=>find(find(app.render(),byType(RecordDetails)),
  node=>node.type==='button'&&Array.isArray(node.props.children)&&node.props.children.includes('Dokument entfernen'));
function open(app){
  find(app.render(),byType(BusinessTable)).props.onOpen(app.row);
}

test('cancel keeps the document; confirm removes it from stale list and closes its details',async()=>{
  const app=portal();
  const table=()=>find(app.render(),byType(BusinessTable));
  assert.ok(table().props.rowActions(app.row));
  open(app);
  deleteAction(app).props.onClick();
  const dialog=()=>find(app.render(),byType('dialog'));
  assert.equal(find(dialog(),byType('h2')).props.children,'Dokument entfernen?');
  assert.equal(find(dialog(),node=>node.props?.value==='correct_expense'),undefined);
  find(dialog(),node=>node.props?.children==='Abbrechen').props.onClick();
  assert.equal(dialog(),undefined);
  assert.equal(app.requests.length,0);
  assert.equal(table().props.rows.length,1);
  deleteAction(app).props.onClick();
  await find(dialog(),byType('form')).props.onSubmit(submit('document_only'));
  assert.equal(app.requests.length,1);
  assert.equal(app.requests[0].action,'cleanup_document');
  assert.equal(app.requests[0].confirmed,true);
  assert.equal(app.requests[0].mode,'document_only');
  assert.equal(table().props.rows.length,0);
  assert.equal(find(app.render(),byType(RecordDetails)).props.row,null);
  assert.equal(app.refreshes(),1);
});

test('viewer has no delete action and a protected document shows the server explanation',async()=>{
  const viewer=portal(false);
  open(viewer);
  assert.equal(deleteAction(viewer),undefined);
  assert.equal(find(viewer.render(),byType(BusinessTable)).props.rowActions(viewer.row),false);
  const owner=portal(true,[{document_id:'fixture',subject_type:'financial_event'}],{},'Geschützter Zahlungsnachweis.');
  open(owner);
  deleteAction(owner).props.onClick();
  const dialog=()=>find(owner.render(),byType('dialog'));
  await find(dialog(),byType('form')).props.onSubmit(submit('document_only'));
  assert.equal(find(dialog(),node=>node.props?.role==='alert').props.children,'Geschützter Zahlungsnachweis.');
  assert.equal(find(owner.render(),byType(BusinessTable)).props.rows.length,1);
  assert.equal(owner.refreshes(),0);
});

test('an expense receipt shows three actions and no fields',()=>{
  const app=portal(true,[{document_id:'fixture',subject_type:'business_expense'}],{kind:'expense_receipt',currency:'EUR',gross_cents:11900});
  find(app.render(),byType(BusinessTable)).props.rowActions(app.row).props.onClick();
  const dialog=find(app.render(),byType('dialog'));
  assert.equal(dialog.props.className,'portal-document-delete-dialog');
  assert.equal(find(dialog,node=>['input','select','textarea','a'].includes(node.type)),undefined);
  const actions=find(dialog,node=>node.props?.className==='portal-document-delete-actions');
  assert.equal(JSON.stringify(actions.props.children.map(button=>button.props.children)),
    JSON.stringify(['Abbrechen','Nur Dokument entfernen','Dokument und fehlerhafte Ausgabe entfernen']));
  assert.equal(find(dialog,node=>node.props?.value==='correct_expense').props.disabled,false);
});

test('an archived receipt still offers the explicit Owner correction',async()=>{
  const app=portal(true,[{document_id:'fixture',subject_type:'business_expense'}],{kind:'expense_receipt',archived_at:'2026-11-30'});
  const active=app.render();
  assert.equal(find(active,byType(BusinessTable)).props.rows.length,0);
  assert.equal(find(active,node=>node.type==='option'&&node.props.value==='archive'),undefined);
  find(app.render(true),byType(BusinessTable)).props.rowActions(app.row).props.onClick();
  const dialog=find(app.render(true),byType('dialog'));
  assert.equal(find(dialog,node=>node.props?.value==='document_only'),undefined);
  await find(dialog,byType('form')).props.onSubmit(submit('correct_expense'));
  assert.equal(app.requests[0].mode,'correct_expense');
});

test('archive retains the cancelled expense label without offering a second correction',()=>{
  const app=portal(true,[{document_id:'fixture',subject_type:'business_expense',subject_id:'cancelled'}],
    {kind:'expense_receipt',archived_at:'2026-11-30'},undefined,['cancelled']);
  const table=find(app.render(true),byType(BusinessTable));
  assert.equal(table.props.rowActions(app.row),false);
  assert.equal(table.props.columns.find(col=>col.key==='expense_assignment').render(app.row).props.children,'Ausgabe storniert');
});
