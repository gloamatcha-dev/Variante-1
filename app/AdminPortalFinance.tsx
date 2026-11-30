"use client";
import { useState, type ReactNode } from 'react';
import { FINANCE_TABS, financeDateBasis, financeReference, financeDirection, financeAmount, csvCell, date, label, money, text, type PortalRow } from '../lib/adminPortalModel.ts';
import { AdminStripeReference, type FinanceNavigate } from './AdminStripeReference';
import { FinanceDashboard } from './FinanceDashboard';
import { CommercialFinanceReports } from './CommercialFinanceReports';
import {BUSINESS_AREAS,COST_CATEGORIES,areaLabel,categoryLabel} from '../lib/commercialCosts.ts';
import { AdminCosts } from './AdminCosts';
import { expenseNet } from '../lib/directCostCoverage.ts';
import { AdminPortalDocuments } from './AdminPortalDocuments';
import {AdminFinanceSyncStatus} from './AdminFinanceSyncStatus';
import {useGlobalStripeSync} from './AdminGlobalStripeSync';
import {amount} from './AdminStripeTreasury';
import {berlinSyncTime} from '../lib/globalFinanceSync';
import type {FinanceDataScope} from '../lib/historicalShopTests';
import { BusinessContext, BusinessTable, Chip, Period, ReadState, RecordDetails, Tabs, portalRequest, usePortalRead } from './AdminPortalShared';

export function AdminPortalFinance({tab,onTab,onSessionLost,navigate,isOwner=false,initialFilter=""}:{tab:string;isOwner?:boolean;onTab:(tab:string)=>void;onSessionLost:()=>void;onCreator?:()=>void;navigate?:FinanceNavigate;initialFilter?:string}){
  const [period,setPeriod]=useState<PortalRow>({period:'month'});
  const [reportPeriod,setReportPeriod]=useState<PortalRow>({period:'month'});
  const [dataScope,setDataScope]=useState<FinanceDataScope>('business');
  const scopedPeriod={...period,dataScope};
  const scopeControl=<label>Datenansicht<select value={dataScope} onChange={event=>setDataScope(event.target.value as FinanceDataScope)}>
    <option value="business">Geschäftsdaten</option><option value="test">Testdaten</option><option value="all">Alle Daten</option>
  </select></label>;
  const sync=useGlobalStripeSync();
  const syncDetails=<AdminFinanceSyncStatus compact={tab==="ÜBERSICHT"} status={sync?.status??undefined} statusError={sync?.error}
    loadDetails={()=>portalRequest('/api/admin/finance',{action:'sync_details'})}/>;
  const book=tab==='BUCHUNGEN'||tab==='EINNAHMEN';
  return <div className="finance-workbench">
    <div className="admin-data-card admin-finance-tabs"><Tabs items={FINANCE_TABS} value={tab} onChange={onTab}/></div>
    {tab==='AUSGABEN'?<><p className="portal-note">Erfasste Ausgaben werden unabhängig von der Shop-Testklassifizierung angezeigt.</p><AdminCosts onSessionLost={onSessionLost} expensesOnly initialFilter={initialFilter}/></>
      :tab==='DOKUMENTE'?<><p className="portal-note">Aktive Dokumente werden unabhängig von der Shop-Testklassifizierung angezeigt.</p><AdminPortalDocuments/></>:<>
        {tab!==FINANCE_TABS[0]&&tab!=='AUSWERTUNGEN'&&<div className="portal-controls finance-common-filters"><Period value={period} onChange={setPeriod} allowAll/>{scopeControl}</div>}
        {book?<><div className="finance-journal-sync">{sync?.compactHeader??<span>Letzter erfolgreicher Abgleich · {berlinSyncTime(sync?.status?.last_success_at)}</span>}
          <details><summary>Finanzprüfung</summary>{syncDetails}</details></div>
          <Ledger key={JSON.stringify(scopedPeriod)} period={scopedPeriod} navigate={navigate}/></>
        :tab==='AUSWERTUNGEN'?<FinanceReports isOwner={isOwner} period={{...reportPeriod,dataScope}} onPeriod={setReportPeriod} scopeControl={scopeControl} syncDetails={syncDetails}/>
        :<FinanceDashboard period={period} setPeriod={setPeriod} navigate={navigate} dataScope={dataScope} scopeControl={scopeControl}/>}
      </>}
  </div>;
}

function FinanceExport({query,journal=false,commercial=false}:{query:PortalRow;journal?:boolean;commercial?:boolean}){
  const [exportError,setExportError]=useState('');const [exporting,setExporting]=useState(false);
  async function exportLedger(){
    setExporting(true);setExportError('');
    try{
      const result=await portalRequest('/api/admin/finance',{...query,action:commercial?'commercial_export':'export',journal});
      const headers=['Datum','Art','Geschäftsbereich','Kostenkategorie','Währung','Brutto (Untereinheiten)','Netto (Untereinheiten)','Steuer (Untereinheiten)','Referenz','Basis','Klassifizierung','Zahlungsrichtung','Buchungsstatus'];
      const rows=(result.events as PortalRow[]).map(row=>[row.occurred_on,label(row.kind),areaLabel(null,row.channel),row.kind==='payment_fee'?categoryLabel('payment_fee'):'',row.currency,row.gross_cents,row.net_cents,row.tax_cents,row.external_reference,financeDateBasis(row.occurred_on_basis),row.historical_shop_test??'',row.direction==='inflow'?'Eingang':row.direction==='outflow'?'Ausgang':'',row.cancelled===true?'Storniert':row.superseded===true?'Korrigiert':'']);
      const expenses=(result.expenses as PortalRow[]).map(row=>[row.occurred_on,'Ausgabe',areaLabel(row.business_area,row.channel),categoryLabel(row.cost_category,row.category),row.currency,row.gross_cents,expenseNet(row),row.vat_cents,row.order_id,row.description,'','Ausgang',row.cancelled===true?'Storniert':'']);
      const csv='\uFEFF'+[headers,...rows,...expenses].map(row=>row.map(csvCell).join(';')).join('\r\n');
      const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='gloa-finanzereignisse.csv';a.click();URL.revokeObjectURL(url);
    }catch(error){setExportError(error instanceof Error?error.message:'Export fehlgeschlagen.');}finally{setExporting(false);}
  }
  return <div className={journal||commercial?'finance-export':'admin-data-card admin-finance-section'}>
      <button type="button" disabled={exporting} onClick={()=>void exportLedger()}>{exporting?'Export wird erstellt …':'CSV für Excel exportieren'}</button>
      {!journal&&!commercial&&<p className="portal-note">Journal gemäß Datenansicht und separat erfasste Ausgaben. „Alle Daten“ enthält sämtliche Journalbuchungen. Beträge in Währungsuntereinheiten.</p>}
      {exportError&&<p role="alert" className="portal-error">{exportError}</p>}
    </div>;
}
function FinanceReports({period,onPeriod,scopeControl,syncDetails,isOwner}:{
  period:PortalRow;onPeriod:(value:PortalRow)=>void;scopeControl:ReactNode;syncDetails:ReactNode;isOwner:boolean;
}){
  const [showEvidence,setShowEvidence]=useState(false);
  return <CommercialFinanceReports period={period} onPeriod={onPeriod} scopeControl={scopeControl}
    exportControl={query=><FinanceExport query={query} commercial/>}
    footer={<><details className="admin-data-card admin-finance-section"><summary>Finanzdiagnostik</summary>{syncDetails}</details>
      {isOwner&&<section className="admin-data-card admin-finance-section">
        <button type="button" aria-expanded={showEvidence} onClick={()=>setShowEvidence(value=>!value)}>
          {showEvidence?'Historische Dokumentnachweise schließen':'Historische Dokumentnachweise öffnen'}
        </button>
        {showEvidence&&<AdminPortalDocuments historical/>}
      </section>}
    </>}/>;
}

function journalTotal(value:unknown){
  if(!Array.isArray(value))return 'Unbekannt';
  return value.length?value.map(amount).join(' · '):money(0);
}

function Ledger({period,navigate}:{period:PortalRow;navigate?:FinanceNavigate}){
  const [undated,setUndated]=useState(false);
  const [page,setPage]=useState(1),[kind,setKind]=useState('all'),[businessArea,setBusinessArea]=useState('all');
  const [costCategory,setCostCategory]=useState('all');
  const [expensePage,setExpensePage]=useState(1);const [selected,setSelected]=useState<PortalRow|null>(null);
  const [search,setSearch]=useState('');
  const filters={...period,kind,businessArea,costCategory,undated,search,includeExpenses:true};
  const {data,error,refresh}=usePortalRead('/api/admin/finance',{action:'list',...filters,page,expensePage});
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
  return <section className="finance-journal"><h2>Buchungsjournal</h2><dl className="finance-dashboard-facts"><div><dt>Gefilterte Buchungen</dt><dd>{typeof data?.total==="number"?data.total:"Unbekannt"}</dd></div><div><dt>Erfasste Eingänge</dt><dd>{journalTotal(data?.incoming)}</dd></div><div><dt>Erfasste Ausgänge</dt><dd>{journalTotal(data?.outgoing)}</dd></div></dl><div className="portal-controls"><label>Suche<input type="search" value={search} maxLength={160} placeholder="Referenz oder Notiz" onChange={event=>{setSearch(event.target.value);setPage(1);setExpensePage(1);}}/></label><label><span><input type="checkbox" checked={undated} onChange={e=>{setUndated(e.target.checked);setPage(1);}}/> Nur Buchungen ohne Datum</span></label><label>Art<select value={kind} onChange={e=>{setKind(e.target.value);setPage(1);}}><option value="all">Alle Ereignisse</option>{['order_payment','annual_prepayment','b2b_settlement','refund','payment_fee','manual_income','manual_b2b_payment'].map(v=><option key={v} value={v}>{label(v)}</option>)}</select></label><label>Geschäftsbereich<select value={businessArea} onChange={event=>{setBusinessArea(event.target.value);setPage(1);setExpensePage(1);}}>
  <option value="all">Alle Bereiche</option>{Object.entries(BUSINESS_AREAS).map(([key,title])=><option key={key} value={key}>{title}</option>)}</select></label>
  <label>Kostenkategorie<select value={costCategory} onChange={event=>{setCostCategory(event.target.value);setPage(1);setExpensePage(1);}}>
  <option value="all">Alle Kategorien</option>{Object.entries(COST_CATEGORIES).map(([key,title])=><option key={key} value={key}>{title}</option>)}</select></label><button type="button" onClick={refresh}>Aktualisieren</button><FinanceExport query={filters} journal/></div>{undated&&<p className="portal-note">Buchungen ohne Datum werden außerhalb des gewählten Zeitraums angezeigt.</p>}<ReadState data={data} error={error} retry={refresh}><BusinessTable rows={rows} columns={[{key:'occurred_on',title:'Datum',render:r=>date(r.occurred_on)},{key:'kind',title:'Buchungsart',render:r=><><Chip value={r.kind}/>{typeof r.historical_shop_test==="string"&&<span> {r.historical_shop_test}</span>}{r.superseded===true&&<span> Korrigiert</span>}{r.cancelled===true&&<span> Storniert</span>}</>},{key:'reference',title:'Geschäftsbezug',render:r=>r.order_id||r.annual_plan_id||r.b2b_agreement_id?financeReference(r):text(r.external_reference,financeReference(r))},{key:'channel',title:'Vertriebskanal',render:r=>label(r.channel)},{key:'gross_cents',title:'Betrag',render:r=>typeof r.currency==="string"&&/^[A-Z]{3}$/i.test(r.currency)&&typeof r.gross_cents==="number"?amount({amount:r.gross_cents,currency:r.currency}):"Unbekannt"},{key:'direction',title:'Richtung',render:financeDirection},{key:"details",title:"Details",render:row=><button type="button" onClick={()=>setSelected(row)}>Öffnen</button>}]}/><div className="portal-pagination"><button type="button" disabled={page===1} onClick={()=>setPage(p=>p-1)}>Zurück</button><span>Seite {page} · {typeof data?.total==='number'?data.total:'unbekannt'} Ereignisse</span><button type="button" disabled={typeof data?.total!=='number'||page*Number(data.pageSize)>=data.total} onClick={()=>setPage(p=>p+1)}>Weiter</button></div>
  {!undated&&Array.isArray(data?.expenses)&&data.expenses.length>0&&<details open={costCategory!=='all'}><summary>Erfasste Ausgaben · {String(data.expenseCount??data.expenses.length)}</summary>
    <BusinessTable rows={data.expenses as PortalRow[]} columns={[
      {key:'occurred_on',title:'Datum',render:row=>date(row.occurred_on)},
      {key:'description',title:'Beschreibung'},
      {key:'business_area',title:'Geschäftsbereich',render:row=>areaLabel(row.business_area,row.channel)},
      {key:'cost_category',title:'Kostenkategorie',render:row=>categoryLabel(row.cost_category,row.category)},
      {key:'gross_cents',title:'Betrag',render:row=>typeof row.gross_cents==='number'&&typeof row.currency==='string'?amount({amount:row.gross_cents,currency:row.currency}):'Unbekannt'},
      {key:'status',title:'Status',render:row=>row.cancelled===true?'Storniert':label(row.payment_status)},
    ]}/>
    {Number(data.expenseCount)>Number(data.pageSize)&&<nav className="portal-pagination" aria-label="Ausgabenseiten im Journal">
      <button type="button" disabled={Number(data.expensePage)<=1} onClick={()=>setExpensePage(Number(data.expensePage)-1)}>Zurück</button>
      <span>Seite {String(data.expensePage)}</span>
      <button type="button" disabled={Number(data.expensePage)*Number(data.pageSize)>=Number(data.expenseCount)}
        onClick={()=>setExpensePage(Number(data.expensePage)+1)}>Weiter</button>
    </nav>}
  </details>}</ReadState><RecordDetails row={selected} title={label(selected?.kind)} onClose={()=>setSelected(null)}>{selected&&<>{selected.kind==='manual_income'&&selected.superseded!==true&&selected.cancelled!==true&&<button type="button" disabled={cancelling} onClick={()=>void cancelIncome()}>Stornieren</button>}{selected.cancelled===true&&<p>Storniert</p>}{cancelError&&<p role="alert">{cancelError}</p>}<dl className="portal-facts"><div><dt>Datum</dt><dd>{date(selected.occurred_on)}</dd></div><div><dt>Art</dt><dd>{label(selected.kind)}</dd></div><div><dt>Betrag</dt><dd>{financeAmount(selected)}</dd></div><div><dt>Richtung</dt><dd>{financeDirection(selected)}</dd></div><div><dt>Kanal</dt><dd>{label(selected.channel)}</dd></div><div><dt>Geschäftsbezug</dt><dd>{financeReference(selected)}</dd></div>{selected.kind==='refund'&&<><div><dt>Refund-Ereignis (Ledger)</dt><dd>{date(selected.occurred_on)}</dd></div>{typeof selected.workflow_completed_at==='string'&&<div><dt>Vorgang in GLOA abgeschlossen</dt><dd>{date(selected.workflow_completed_at,true)}</dd></div>}</>}<div><dt>Notiz</dt><dd>{text(selected.note)}</dd></div></dl><details><summary>Technische Details</summary><dl className="portal-facts"><div><dt>Datumsquelle</dt><dd>{financeDateBasis(selected.occurred_on_basis)}</dd></div>{selected.kind==='manual_income'&&<div><dt>Ledger-ID (Belegzuordnung)</dt><dd>{text(selected.id)}</dd></div>}<div><dt>Operationsreferenz</dt><dd>{text(selected.operation_id)}</dd></div><div><dt>Provider-/externe Referenz</dt><dd>{<AdminStripeReference reference={selected.external_reference} navigate={navigate}/>}</dd></div><div><dt>Erfasst am</dt><dd>{date(selected.created_at,true)}</dd></div></dl>{selected.kind==='refund'&&<p>Das Ledger-Datum bleibt unverändert. Ereignisdatum bezeichnet hier den gespeicherten Finance-Erfassungstag; ein separates Provider-Datum ist nicht gespeichert.</p>}</details>{entity&&typeof id==='string'&&<BusinessContext entity={entity} id={id}/>}</>}</RecordDetails></section>;
}
