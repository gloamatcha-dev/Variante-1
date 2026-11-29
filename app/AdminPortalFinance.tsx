"use client";
import { useState, type ReactNode } from 'react';
import { FINANCE_TABS, financeDateBasis, financeReference, financeDirection, financeAmount, csvCell, date, label, money, text, type PortalRow } from '../lib/adminPortalModel.ts';
import { AdminStripeReference, type FinanceNavigate } from './AdminStripeReference';
import { FinanceDashboard } from './FinanceDashboard';
import { FinanceOverview } from './FinanceOverview';
import { AdminCosts } from './AdminCosts';
import { expenseNet } from '../lib/directCostCoverage.ts';
import { AdminPortalDocuments } from './AdminPortalDocuments';
import {AdminFinanceSyncStatus} from './AdminFinanceSyncStatus';
import {useGlobalStripeSync} from './AdminGlobalStripeSync';
import type {FinanceDataScope} from '../lib/historicalShopTests';
import { BusinessContext, BusinessTable, Chip, Period, ReadState, RecordDetails, Tabs, portalRequest, usePortalRead } from './AdminPortalShared';

export function AdminPortalFinance({tab,onTab,onSessionLost,onCreator,navigate,initialFilter=""}:{tab:string;onTab:(tab:string)=>void;onSessionLost:()=>void;onCreator?:()=>void;navigate?:FinanceNavigate;initialFilter?:string}){
  const [period,setPeriod]=useState<PortalRow>({period:'month'});
  const [dataScope,setDataScope]=useState<FinanceDataScope>('business');
  const scopedPeriod={...period,dataScope};
  const scopeControl=<label>Datenansicht<select value={dataScope} onChange={event=>setDataScope(event.target.value as FinanceDataScope)}>
    <option value="business">Geschäftsdaten</option><option value="test">Testdaten</option><option value="all">Alle Daten</option>
  </select></label>;
  const sync=useGlobalStripeSync();
  const syncDetails=<AdminFinanceSyncStatus compact={tab==="ÜBERSICHT"} status={sync?.status??undefined} statusError={sync?.error}
    loadDetails={()=>portalRequest('/api/admin/finance',{action:'sync_details'})}/>;
  const book=tab==='BUCHUNGEN'||tab==='EINNAHMEN';
  return <>
    <div className="admin-data-card admin-finance-tabs"><Tabs items={FINANCE_TABS} value={tab} onChange={onTab}/></div>
    {tab==='AUSGABEN'?<><p className="portal-note">Erfasste Ausgaben werden unabhängig von der Shop-Testklassifizierung angezeigt.</p><AdminCosts onSessionLost={onSessionLost} expensesOnly initialFilter={initialFilter}/></>
      :tab==='DOKUMENTE'?<><p className="portal-note">Gespeicherte Dokumente bleiben unabhängig von der Shop-Testklassifizierung zugänglich.</p><AdminPortalDocuments/></>:<>
        {tab!==FINANCE_TABS[0]&&<div className="portal-controls"><Period value={period} onChange={setPeriod} allowAll/>{scopeControl}</div>}
        {book?<><details className="admin-data-card admin-finance-section"><summary>Finanzprüfung</summary>
          {syncDetails}</details><Ledger key={JSON.stringify(scopedPeriod)} period={scopedPeriod} navigate={navigate}/></>
        :tab==='AUSWERTUNGEN'?<FinanceReports period={scopedPeriod} onCreator={onCreator} navigate={navigate} syncDetails={syncDetails}/>
        :<FinanceDashboard period={period} setPeriod={setPeriod} navigate={navigate} dataScope={dataScope} scopeControl={scopeControl}/>}
      </>}
  </>;
}
function FinanceReports({period,onCreator,navigate,syncDetails}:{period:PortalRow;onCreator?:()=>void;navigate?:FinanceNavigate;syncDetails:ReactNode}){
  const [exportError,setExportError]=useState('');const [exporting,setExporting]=useState(false);
  async function exportLedger(){
    setExporting(true);setExportError('');
    try{
      const result=await portalRequest('/api/admin/finance',{action:'export',...period});
      const headers=['Datum','Art','Kanal','Brutto in Cent','Netto in Cent','Steuer in Cent','Referenz','Basis','Klassifizierung'];
      const rows=(result.events as PortalRow[]).map(row=>[row.occurred_on,label(row.kind),label(row.channel),row.gross_cents,row.net_cents,row.tax_cents,row.external_reference,financeDateBasis(row.occurred_on_basis),row.historical_shop_test??'']);
      const expenses=(result.expenses as PortalRow[]).map(row=>[row.occurred_on,`Ausgabe: ${label(row.category)}`,label(row.channel),row.gross_cents,expenseNet(row),row.vat_cents,row.order_id,row.description,'']);
      const csv='\uFEFF'+[headers,...rows,...expenses].map(row=>row.map(csvCell).join(';')).join('\r\n');
      const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='gloa-finanzereignisse.csv';a.click();URL.revokeObjectURL(url);
    }catch(error){setExportError(error instanceof Error?error.message:'Export fehlgeschlagen.');}finally{setExporting(false);}
  }
  return <FinanceOverview period={period} reports onCreator={onCreator} navigate={navigate} syncDetails={syncDetails}
    footer={<div className="admin-data-card admin-finance-section">
      <button type="button" disabled={exporting} onClick={()=>void exportLedger()}>{exporting?'Export wird erstellt …':'CSV für Excel exportieren'}</button>
      <p className="portal-note">Journal gemäß Datenansicht und separat erfasste Ausgaben im gewählten Zeitraum. Für das vollständige Journal „Alle Daten“ wählen. Beträge in Cent.</p>
      {exportError&&<p role="alert" className="portal-error">{exportError}</p>}
    </div>}/>;
}
function Ledger({period,navigate}:{period:PortalRow;navigate?:FinanceNavigate}){
  const [undated,setUndated]=useState(false);
  const [page,setPage]=useState(1),[kind,setKind]=useState('all'),[channel,setChannel]=useState('all');const [selected,setSelected]=useState<PortalRow|null>(null);
  const {data,error,refresh}=usePortalRead('/api/admin/finance',{action:'list',...period,page,kind,channel,undated});
  const rows=(data?.events??[]) as PortalRow[];
  const [cancelling,setCancelling]=useState(false);
  const [cancelError,setCancelError]=useState('');
  async function cancelIncome(){
    const reason=window.prompt('Warum wird diese Einnahme storniert?')?.trim();
    if(!reason||!window.confirm('Einnahme stornieren? Der Originaleintrag bleibt erhalten.'))return;
    setCancelling(true);setCancelError('');
    try{
      await portalRequest('/api/admin/finance',{action:'cancel_manual_income',id:selected?.id,reason});
      setSelected(null);refresh();
    }catch(e){setCancelError(e instanceof Error?e.message:'Storno fehlgeschlagen.');}
    finally{setCancelling(false);}
  }
  const entity=selected?.order_id?'order':selected?.annual_plan_id?'annual_plan':selected?.subscription_id?'subscription':selected?.b2b_agreement_id?'b2b_agreement':null;
  const id=selected?.order_id??selected?.annual_plan_id??selected?.subscription_id??selected?.b2b_agreement_id;
  return <><div className="portal-controls"><label>Datum<select value={undated?'undated':'period'} onChange={e=>{setUndated(e.target.value==='undated');setPage(1);}}><option value="period">Gewählter Zeitraum</option><option value="undated">Ohne bekanntes Datum</option></select></label><label>Art<select value={kind} onChange={e=>{setKind(e.target.value);setPage(1);}}><option value="all">Alle Ereignisse</option>{['order_payment','annual_prepayment','b2b_settlement','refund','payment_fee','manual_income','manual_b2b_payment'].map(v=><option key={v} value={v}>{label(v)}</option>)}</select></label><label>Kanal<select value={channel} onChange={e=>{setChannel(e.target.value);setPage(1);}}><option value="all">Alle Kanäle</option>{['b2c','b2b','event','internal'].map(v=><option key={v} value={v}>{label(v)}</option>)}</select></label><button type="button" onClick={refresh}>Aktualisieren</button></div><ReadState data={data} error={error} retry={refresh}><BusinessTable rows={rows} onOpen={setSelected} columns={[{key:'occurred_on',title:'Datum',render:r=>date(r.occurred_on)},{key:'kind',title:'Art',render:r=><><Chip value={r.kind}/>{typeof r.historical_shop_test==="string"&&<span> {r.historical_shop_test}</span>}{r.superseded===true&&<span> Korrigiert</span>}{r.cancelled===true&&<span> Storniert</span>}</>},{key:'reference',title:'Geschäftsbezug',render:financeReference},{key:'channel',title:'Kanal',render:r=>label(r.channel)},{key:'gross_cents',title:'Betrag',render:financeAmount},{key:'direction',title:'Richtung',render:financeDirection}]}/><div className="portal-pagination"><button type="button" disabled={page===1} onClick={()=>setPage(p=>p-1)}>Zurück</button><span>Seite {page} · {typeof data?.total==='number'?data.total:'unbekannt'} Ereignisse</span><button type="button" disabled={typeof data?.total!=='number'||page*Number(data.pageSize)>=data.total} onClick={()=>setPage(p=>p+1)}>Weiter</button></div></ReadState><RecordDetails row={selected} title={label(selected?.kind)} onClose={()=>setSelected(null)}>{selected&&<>{selected.kind==='manual_income'&&selected.superseded!==true&&selected.cancelled!==true&&<button type="button" disabled={cancelling} onClick={()=>void cancelIncome()}>Stornieren</button>}{selected.cancelled===true&&<p>Storniert</p>}{cancelError&&<p role="alert">{cancelError}</p>}<dl className="portal-facts"><div><dt>Datum</dt><dd>{date(selected.occurred_on)}</dd></div><div><dt>Art</dt><dd>{label(selected.kind)}</dd></div><div><dt>Betrag</dt><dd>{financeAmount(selected)}</dd></div><div><dt>Richtung</dt><dd>{financeDirection(selected)}</dd></div><div><dt>Kanal</dt><dd>{label(selected.channel)}</dd></div><div><dt>Geschäftsbezug</dt><dd>{financeReference(selected)}</dd></div>{selected.kind==='refund'&&<><div><dt>Refund-Ereignis (Ledger)</dt><dd>{date(selected.occurred_on)}</dd></div>{typeof selected.workflow_completed_at==='string'&&<div><dt>Vorgang in GLOA abgeschlossen</dt><dd>{date(selected.workflow_completed_at,true)}</dd></div>}</>}<div><dt>Notiz</dt><dd>{text(selected.note)}</dd></div></dl><details><summary>Technische Details</summary><dl className="portal-facts"><div><dt>Datumsquelle</dt><dd>{financeDateBasis(selected.occurred_on_basis)}</dd></div>{selected.kind==='manual_income'&&<div><dt>Ledger-ID (Belegzuordnung)</dt><dd>{text(selected.id)}</dd></div>}<div><dt>Operationsreferenz</dt><dd>{text(selected.operation_id)}</dd></div><div><dt>Provider-/externe Referenz</dt><dd>{<AdminStripeReference reference={selected.external_reference} navigate={navigate}/>}</dd></div><div><dt>Erfasst am</dt><dd>{date(selected.created_at,true)}</dd></div></dl>{selected.kind==='refund'&&<p>Das Ledger-Datum bleibt unverändert. Ereignisdatum bezeichnet hier den gespeicherten Finance-Erfassungstag; ein separates Provider-Datum ist nicht gespeichert.</p>}</details>{entity&&typeof id==='string'&&<BusinessContext entity={entity} id={id}/>}</>}</RecordDetails></>;
}
