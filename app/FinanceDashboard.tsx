"use client";

import { useRef, useState, type ReactNode, type Ref } from 'react';
import { date, money, type PortalRow } from '../lib/adminPortalModel.ts';
import { EXPENSE_CATEGORY_LABEL, isExpenseCategory } from '../lib/financeSummary';
import type { readExpenseEvidence } from '../lib/adminFinanceOverview.ts';
import type { AdminStripeTreasury as Treasury } from '../lib/adminStripeTreasury.ts';
import type { readManualB2bReceivables } from '../lib/adminManualB2bReceivables.ts';
import type { FinanceDataScope } from '../lib/historicalShopTests';
import { berlinSyncTime, guardGlobalFinanceSummary } from '../lib/globalFinanceSync.ts';
import { AdminStripeReference, stripeLiveDashboardUrl, type FinanceNavigate } from './AdminStripeReference';
import { amount, formatOutstandingStripeInvoices } from './AdminStripeTreasury';
import { useGlobalStripeSync } from './AdminGlobalStripeSync';
import { BusinessTable, Period, portalRequest, usePortalRead } from './AdminPortalShared';

const tabs = ['Stripe-Auszahlungen', 'Offene Forderungen', 'Ausgaben und Belege', 'Steuerinformationen'] as const;
const payoutLabels: Record<string,string>={paid:'Ausgezahlt',pending:'Ausstehend',in_transit:'Unterwegs',canceled:'Storniert',failed:'Fehlgeschlagen'};
const metrics = [
  ['Fehlende Zahlungen','missing_payments'], ['Fehlende Rückerstattungen','missing_refunds'],
  ['Offene Providergebühren','missing_fees'], ['Ungeklärte Abweichungen','unresolved'],
  ['Nicht zugeordnete Journalereignisse','unbridged_events'], ['Wiederholungsversuche','retry_attempts'],
  ['Dauerhafte Fehler','persistent_failures'], ['Offene Finanzwarnungen','open_alerts'],
] as const;
const utcDate=new Intl.DateTimeFormat('de-DE',{timeZone:'UTC'});
const payoutDate=new Intl.DateTimeFormat('de-DE',{timeZone:'Europe/Berlin'});
const count=(value:unknown)=>typeof value==='number'?value:'Unbekannt';

function Facts({items}:{items:ReadonlyArray<readonly [string,ReactNode]>}){
  return <dl className="finance-dashboard-facts">{items.map(([name,value])=><div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}

export function FinanceDashboard({period,setPeriod,navigate,dataScope='business',scopeControl}:{period:PortalRow;setPeriod:(value:PortalRow)=>void;navigate?:FinanceNavigate;dataScope?:FinanceDataScope;scopeControl?:ReactNode}){
  const query={...period,overview:true};
  const journal=usePortalRead('/api/admin/finance',{...query,dataScope,action:'summary'},{freshOnRefresh:true});
  const provider=usePortalRead('/api/admin/finance',{...query,action:'stripe_treasury'},{freshOnRefresh:true});
  const sync=useGlobalStripeSync();
  const summary=guardGlobalFinanceSummary((journal.data?.summary??null) as PortalRow|null,!sync||(!sync.error&&sync.status?.verified===true));
  const evidence=journal.data?.expenseEvidence as Awaited<ReturnType<typeof readExpenseEvidence>>|undefined;
  const treasury=provider.data?.treasury as Treasury|undefined;
  const manual=provider.data?.manualB2bReceivables as Awaited<ReturnType<typeof readManualB2bReceivables>>|undefined;
  const open=evidence?.unknownPayment===0
    ? evidence.open.grossCents??(evidence.expenses.count>0&&evidence.open.count===0?0:null) : null;
  const [tab,setTab]=useState<(typeof tabs)[number]>(tabs[0]);
  const qualityRef=useRef<HTMLDetailsElement>(null);
  const paymentAlerts=[
    ['missing_payments','Zahlung','Zahlungen'],
    ['missing_refunds','Erstattung','Erstattungen'],
  ].flatMap(([key,singular,plural])=>{
    const value=sync?.error?null:sync?.status?.[key];
    if(typeof value!=='number'||value<=0)return [];
    return [value===1?`1 ${singular} fehlt oder weicht ab`:`${value} ${plural} fehlen oder weichen ab`];
  });
  const needsStripeReview=paymentAlerts.length>0||(!sync?.error&&Number(sync?.status?.unresolved)>0);
  function openFinanceReview(){
    if(!qualityRef.current)return;
    qualityRef.current.open=true;
    qualityRef.current.querySelector('summary')?.focus();
    qualityRef.current.scrollIntoView({block:'start'});
  }
  const stripe=treasury?.available;
  const source=summary?.sourceCoverage as PortalRow|undefined;
  const periodSync=summary?.stripeSync as PortalRow|undefined;
  const complete=source?.complete===true&&periodSync?.verified===true&&sync?.status?.verified===true&&!sync.error;
  const costGaps=journal.data?.costGaps as {total:number;historicalTests:number}|undefined;
  const missingMonths=Array.isArray(summary?.openGeneralMonths)?summary.openGeneralMonths.length:0;
  const receiptGaps=evidence?.receipts.missingAmounts??0;
  const operationalCostGaps=costGaps?costGaps.total-costGaps.historicalTests:0;
  const workItems=[
    ...(receiptGaps>0?[{text:`${receiptGaps} ${receiptGaps===1?'Beleg':'Belege'} mit fehlenden Betragsangaben prüfen.`,tab:'DOKUMENTE'}]:[]),
    ...(operationalCostGaps>0?[{text:`Fehlende Kostennachweise für ${operationalCostGaps} ${operationalCostGaps===1?'Lieferung':'Lieferungen'} prüfen.`,tab:'AUSGABEN'}]:[]),
    ...(missingMonths>0?[{text:`Allgemeine Kosten für ${missingMonths} ${missingMonths===1?'Monat':'Monate'} abstimmen.`,tab:'AUSGABEN'}]:[]),
    ...(journal.data&&!complete?[{text:'Der Zahlungsabgleich deckt den gewählten Zeitraum nicht vollständig ab.'}]:[]),
  ];
  const incomplete=(!complete&&!!journal.data)||summary?.resultComplete!==true||!!journal.error||!!provider.error;
  const range=journal.data?.period as PortalRow|undefined;
  const end=typeof range?.to==='string'?new Date(range.to+'T00:00:00Z'):null;
  if(end&&Number.isFinite(end.getTime()))end.setUTCDate(end.getUTCDate()-1);
  const selectedRange=end&&Number.isFinite(end.getTime())&&typeof range?.from==='string'
    ? date(range.from)+' – '+utcDate.format(end) : null;
  const values: [string,ReactNode,string?][]=[
    [dataScope==='test'?'Erfasste Test-Zahlungseingänge':'Erfasste Zahlungseingänge',money(Object.hasOwn(summary??{},'recordedIncomeCents')?summary?.recordedIncomeCents:summary?.incomeCents),complete?undefined:'Nur erfasster Betrag'],
    [dataScope==='test'?'Erfasste Test-Rückerstattungen':dataScope==='all'?'Erfasste Rückerstattungen':'Erfasste Kundenrückerstattungen',money(Object.hasOwn(summary??{},'recordedRefundCents')?summary?.recordedRefundCents:summary?.refundCents),complete?undefined:'Nur erfasster Betrag'],
    ['Betriebsausgaben brutto',money(evidence?.expenses.grossCents)],
    ['Transaktionsgebühren',money(summary?.providerFeeCents),(summary?.providerFeeCoverage as PortalRow|undefined)?.complete===true?undefined:'Abdeckung unvollständig'],
    ['Offene erfasste Ausgaben',money(open)],
    ['Betriebliches Ergebnis',summary?.resultComplete===true?money(summary.resultCents):'Nicht berechenbar',summary?.resultComplete===true?'Auf Bruttobasis':'Nachweise fehlen'],
  ];
  return <div className="finance-dashboard">
    <div className="finance-dashboard-toolbar">
      <Period value={period} onChange={setPeriod} allowAll/>
      <span className="finance-period-range" aria-live="polite">{selectedRange??'Zeitraum noch nicht bestätigt'}</span>
      {scopeControl}
      <button type="button" onClick={()=>{journal.refresh();provider.refresh();void sync?.refresh();}}>Aktualisieren</button>
      {sync?.compactHeader}
    </div>
    {dataScope==='test'&&<p className="portal-note">Nur Test-Zahlungen, Test-Erstattungen und zugehörige Providergebühren sind gefiltert. Betriebsausgaben, Guthaben und Forderungen zeigen weiterhin die tatsächlichen Daten.</p>}
    <section aria-label="Finanzkennzahlen">
      <h2>Geschäftsentwicklung</h2>
      <dl className="finance-dashboard-cards">{values.map(([title,value,note])=><div key={title}>
        <dt>{title}</dt><dd className={value==='Nicht berechenbar'?'finance-unavailable':undefined}>{value}</dd>
        {note&&<dd className="finance-card-note">{note}</dd>}
      </div>)}</dl>
      {(!journal.data&&!journal.error||!provider.data&&!provider.error)&&<p role="status">Finanzdaten werden geladen …</p>}
      {(journal.error||provider.error)&&<p role="alert">{[journal.error,provider.error].filter(Boolean).join(' ')}</p>}
    </section>

    <section className="finance-dashboard-section" aria-label="Liquidität und Forderungen">
      <h3>Liquidität und Forderungen <small>Aktueller Stand</small></h3>
      <Facts items={[
        ['Aktueller Stripe-Saldo',stripe?.length?stripe.map(row=><span key={row.currency} className={row.amount<0?'finance-negative':undefined}>{amount(row)}{row.amount<0?' · Negativer Saldo':''} </span>):'Unbekannt'],
        ['Offene Stripe-Rechnungen',formatOutstandingStripeInvoices(treasury?.invoices)],
        ['Offene manuelle B2B-Forderungen',manual?amount({amount:manual.remainingCents,currency:'eur'}):'Unbekannt'],
        ['Bankguthaben',<span title="Keine bestätigte Bankdatenquelle">Nicht verfügbar</span>],
      ]}/>
    </section>

    <section className="finance-dashboard-section" aria-label="Konkreter Handlungsbedarf">
      <h3>Konkreter Handlungsbedarf</h3>
      {workItems.length||needsStripeReview?<ul className="finance-action-list">
      {needsStripeReview&&<li>{paymentAlerts.length?paymentAlerts.join(' · '):'Offene Abweichungen im aktuellen Stripe-Abgleich'}
        <button type="button" onClick={openFinanceReview}>Zur Finanzprüfung</button></li>}
      {workItems.map(item=><li key={item.text}>{item.text}
        {item.tab&&navigate&&<button type="button" onClick={()=>navigate('finance',item.tab)}>{item.tab==='DOKUMENTE'?'Dokumente öffnen':'Ausgaben öffnen'}</button>}
      </li>)}</ul>:<p>{journal.data&&evidence&&costGaps?'Für diese Prüfung sind keine Aufgaben ausgewiesen.':'Handlungsbedarf noch nicht vollständig prüfbar.'}</p>}
      {sync?.status?.verified_from&&sync.status.verified_to?<p className="portal-note">Geprüfter Stripe-Zeitraum: {berlinSyncTime(sync.status.verified_from)} bis {berlinSyncTime(sync.status.verified_to)}</p>:null}
    </section>

    <section className="finance-dashboard-section" aria-label="Finanzdetails">
      <h3>Finanzdetails</h3>
      <div className="finance-detail-tabs" role="group" aria-label="Finanzdetail auswählen">
        {tabs.map(item=><button key={item} type="button" aria-pressed={tab===item} aria-controls="finance-detail-panel" onClick={()=>setTab(item)}>{item}</button>)}
      </div>
      <div id="finance-detail-panel" className="finance-detail-panel" role="region" aria-label={tab} key={tab}>
        {tab===tabs[0]&&<>
          <p>Nach Erstellungsdatum im gewählten Zeitraum. Eine Bankgutschrift ist separat nachzuweisen.</p>
          <BusinessTable rows={treasury?.payouts??[]} empty={treasury?.payouts?'Keine Stripe-Auszahlungen im Zeitraum.':'Stripe-Auszahlungen unbekannt.'} columns={[
            {key:'created',title:'Erstellt',render:row=>payoutDate.format(Number(row.created)*1000)},
            {key:'arrival',title:'Erwartete Ankunft',render:row=>row.status==='failed'||!row.arrival?'—':utcDate.format(Number(row.arrival)*1000)},
            {key:'status',title:'Status',render:row=>payoutLabels[String(row.status)]??'Unbekannt'},
            {key:'amount',title:'Betrag laut Stripe',render:row=>amount({amount:Number(row.amount),currency:String(row.currency)})},
            {key:'id',title:'Referenz',render:row=>{
              const url=stripeLiveDashboardUrl(String(row.id));
              return url?<a href={url} target="_blank" rel="noopener noreferrer">{String(row.id)}</a>:String(row.id);
            }},
          ]}/>
        </>}
        {tab===tabs[1]&&<>
          <p>Offene Stripe-Rechnungen und manuelle B2B-Aufträge aus den vorhandenen Quellen. B2B-Zahlungsplanhinweise können dieselben Rechnungen betreffen.</p>
          <BusinessTable rows={treasury?.invoices??[]} empty={treasury?.invoices?'Keine offenen Stripe-Rechnungen.':'Offene Stripe-Rechnungen unbekannt.'} columns={[
            {key:'id',title:'Rechnungsreferenz',render:row=><AdminStripeReference reference={row.id} navigate={navigate} liveVerified/>},
            {key:'due',title:'Fällig am',render:row=>row.due?utcDate.format(Number(row.due)*1000):'Keine Fälligkeit angegeben'},
            {key:'amount',title:'Offener Betrag',render:row=>amount({amount:Number(row.amount),currency:String(row.currency)})},
          ]}/>
          <Facts items={[
            ['Manuelle B2B-Aufträge ohne Zahlung',count(manual?.openCount)],
            ['Manuelle B2B-Aufträge teilweise bezahlt',count(manual?.partialCount)],
            ['B2B-Zahlungsplan mit Handlungsbedarf',count(provider.data?.b2bPaymentIssues)],
          ]}/>
        </>}
        {tab===tabs[2]&&<>
          <Facts items={[
            ['Als bezahlt erfasste Ausgaben',money(evidence?.paid.grossCents)],
            ['Gespeicherte Ausgabenbelege',count(evidence?.receipts.count)],
            ['Mit Ausgaben verknüpft',count(evidence?.receipts.linked)],
            ['Belegbrutto (EUR)',money(evidence?.receipts.grossCents)],
          ]}/>
          <p>Belegsummen werden nicht zusätzlich als Ausgaben gebucht. Der Zahlungsstatus stammt aus der Ausgabenbuchung.</p>
          <BusinessTable rows={evidence?.categories??[]} empty={evidence?'Keine erfassten Ausgaben in der Auswahl.':'Ausgabenkategorien unbekannt.'} columns={[
            {key:'category',title:'Kostenkategorie',render:row=>isExpenseCategory(row.category)?EXPENSE_CATEGORY_LABEL[row.category]:'Unbekannt'},
            {key:'netCents',title:'Netto',render:row=>money(row.netCents)},
            {key:'taxCents',title:'Steuer',render:row=>money(row.taxCents)},
            {key:'grossCents',title:'Brutto',render:row=>money(row.grossCents)},
          ]}/>
        </>}
        {tab===tabs[3]&&<>
          <Facts items={[
            ['Einnahmen netto',money(summary?.storedIncomeNetCents)],
            ['Umsatzsteuer auf Einnahmen',money(summary?.storedIncomeTaxCents)],
            ['Erstattungen netto',money(summary?.storedRefundNetCents)],
            ['Umsatzsteuer auf Erstattungen',money(summary?.storedRefundTaxCents)],
            ['Steuer auf Ausgaben',money(evidence?.expenses.taxCents)],
            ['Belege netto (EUR)',money(evidence?.receipts.netCents)],
            ['Belegsteuer (EUR)',money(evidence?.receipts.taxCents)],
          ]}/>
          <p>Gespeicherte Steuerbeträge. Eine Vorsteuerabzugsfähigkeit ist daraus nicht ableitbar.</p>
        </>}
      </div>
    </section>

    {summary?.contributionComplete===true&&<section className="finance-dashboard-section" aria-label="Ergebniskennzahlen">
      <Facts items={[
        ...(summary.contributionComplete===true?[['Deckungsbeitrag auf Bruttobasis',money(summary.contributionMarginCents)] as const]:[]),
      ]}/>
    </section>}
    <FinanceQuality detailsRef={qualityRef} status={sync?.status} syncError={sync?.error} summary={summary} source={source} periodSync={periodSync}
      dataScope={dataScope} historicalTests={journal.data?.historicalTestCoverage as PortalRow|undefined} historicTestCostGaps={costGaps?.historicalTests}
      evidence={evidence} range={range} complete={complete} incomplete={incomplete} undated={journal.data?.undatedEvents} balanceReadAt={provider.data?.balanceReadAt}/>
  </div>;
}

function FinanceQuality({detailsRef,status,syncError,summary,source,periodSync,evidence,range,complete,incomplete,undated,balanceReadAt,dataScope,historicalTests,historicTestCostGaps}:{
  detailsRef:Ref<HTMLDetailsElement>;
  status?:PortalRow|null;syncError?:string;summary:PortalRow|null;source?:PortalRow;periodSync?:PortalRow;
  evidence?:Awaited<ReturnType<typeof readExpenseEvidence>>;range?:PortalRow;complete:boolean;incomplete:boolean;undated:unknown;balanceReadAt:unknown;
  dataScope:FinanceDataScope;historicalTests?:PortalRow;historicTestCostGaps?:number;
}){
  const [detail,setDetail]=useState<PortalRow|null>(null);
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(false);
  const allZero=!syncError&&metrics.every(([,key])=>status?.[key]===0);
  const blockers=(summary?.costBlockers??[]) as string[];
  const months=(summary?.openGeneralMonths??[]) as string[];
  const modes=status?.scan_modes as PortalRow|undefined;
  const progress=status?.progress as PortalRow|undefined;
  const unmatched=[...((detail?.sources??[]) as PortalRow[]),...((detail?.discrepancies??[]) as PortalRow[])];
  async function inspect(){
    setLoading(true);setError('');
    try{setDetail(await portalRequest('/api/admin/finance',{action:'sync_details'}));}
    catch(failure){setError(failure instanceof Error?failure.message:'Offene Vorgänge unbekannt.');}
    finally{setLoading(false);}
  }
  return <details ref={detailsRef} className="finance-dashboard-section finance-dashboard-quality">
    <summary><strong>Finanzprüfung</strong><span>{incomplete?'Finanzdaten oder Nachweise unvollständig':'Abgleichdetails und historische Hinweise'}</span></summary>
    <div className="finance-quality-grid">
      <section>
        <h4>Aktueller Stripe-Abgleich</h4>
        {allZero&&<p>Keine offenen aktuellen Abweichungen im gespeicherten Abgleich.</p>}
        {syncError&&<p role="alert">{syncError}</p>}
        {!allZero&&<Facts items={metrics.map(([name,key])=>[name,count(status?.[key])])}/>}
        <button type="button" disabled={loading} onClick={()=>void inspect()}>{loading?'Wird geladen …':'Offene Vorgänge prüfen'}</button>
        {error&&<p role="alert">{error}</p>}
        {detail&&<BusinessTable rows={unmatched} empty="Keine offenen Vorgänge gespeichert." columns={[
          {key:'source_id',title:'Referenz'}, {key:'state',title:'Status',render:r=>String(r.state??r.code??'Unbekannt')},
          {key:'attempts',title:'Versuche'}, {key:'last_error',title:'Fehler'},
        ]}/>}
      </section>
      <details>
        <summary>Historische Testdaten</summary>
        <Facts items={[
          ['Testbestellungen im Zeitraum',count(historicalTests?.shopOrders)],
          ['Test-Jahrespläne im Zeitraum',count(historicalTests?.annualPlans)],
          ['Testlieferungen mit fehlenden Kostennachweisen',count(historicTestCostGaps)],
          ['Fehlende oder abweichende Test-Eingänge',count(historicalTests?.missingPayments)],
          ['Fehlende Erstattungen zu Test-Snapshots',count(historicalTests?.missingRefunds)],
          ['Unvollständige oder abweichende Test-Erstattungssnapshots',count(historicalTests?.localDataWarnings)],
          ['Widersprüche in Test-Buchungsbelegen',count(historicalTests?.conflicts)],
        ]}/>
        <p>Tatsächliche LIVE-Bewegungen bleiben unter „Alle Daten“ und im aktuellen Stripe-Abgleich sichtbar.</p>
      </details>
      <section>
        <h4>Tatsächlicher Handlungsbedarf</h4>
        <Facts items={[
          ...(dataScope==='test'?[]:[
            ['Fehlende oder abweichende Eingänge der Datenansicht',count(source?.status==='checked'?source.missingPayments:null)] as const,
            ['Fehlende Erstattungen der Datenansicht',count(source?.status==='checked'?source.missingRefunds:null)] as const,
            ['Erstattungssnapshots mit offenen Fragen',count(source?.status==='checked'?source.localDataWarnings:null)] as const,
          ]),
          ['EUR-Belege ohne Netto',count(evidence?.receipts.missing[0])],
          ['EUR-Belege ohne Steuer',count(evidence?.receipts.missing[1])],
          ['Ausgaben ohne eindeutigen Zahlungsstatus',count(evidence?.unknownPayment)],
          ['Belege ohne Datum',count(evidence?.undatedReceipts)],
          ['Belege außerhalb der EUR-Summe',count(evidence?.receipts.excludedCurrency)],
          ['Erstattungen mit unbekannter Steuer',count(status?.unknown_refund_tax)],
          ['Nicht bestätigte allgemeine Kosten',months.length?months.map(month=>date(month)).join(', '):summary?'Keine offenen Monate ausgewiesen':'Unbekannt'],
        ]}/>
        {!!blockers.length&&<ul>{blockers.map(reason=><li key={reason}>{reason}</li>)}</ul>}
      </section>
      <details>
        <summary>Technische Abgleichdetails</summary>
        {allZero&&<Facts items={metrics.map(([name,key])=>[name,count(status?.[key])])}/>}
        <Facts items={[
          ['Berichtszeitraum',range?date(range.from)+' bis vor '+date(range.to):'Unbekannt'],
          ['Geprüfter Stripe-Zeitraum',status?.verified_from&&status?.verified_to?berlinSyncTime(status.verified_from)+' bis '+berlinSyncTime(status.verified_to):'Unbekannt'],
          ['Letzter erfolgreicher Abgleich',berlinSyncTime(status?.last_success_at)],
          ['Berichtsabdeckung',complete?'Zahlungsabgleich bestätigt':'Zahlungsabgleich unvollständig oder unbekannt'],
          ['Stripe-Saldo abgerufen',berlinSyncTime(balanceReadAt)],
          ['Bankdatenquelle','Keine bestätigte Quelle'],
          ['Nächster geplanter Termin',berlinSyncTime(status?.next_scheduled_at??status?.next_sync_window)],
          ...(status?.berlin_daily_schedule===true?[
            ['Synchronisierungsfenster',berlinSyncTime(status.next_sync_window)+' · 13:00–14:00 Uhr'] as const,
            ['Verifikationsfenster',berlinSyncTime(status.next_verify_window)+' · 14:00–15:00 Uhr'] as const,
          ]:[]),
          ['Letzter Abgleichversuch',berlinSyncTime(status?.last_attempt_at)],
          ['Letzter abgeschlossener Scan',berlinSyncTime(status?.last_scan_at)],
          ['Letzter Fehler',berlinSyncTime(status?.last_failure_at)],
          ['Historische offene Jobs',count(status?.historical_retry_jobs)],
          ['Historische Wiederholungsversuche',count(status?.historical_retry_attempts)],
          ['Buchungen ohne Datum',count(undated)],
          ...(typeof status?.last_failure_code==='string'?[['Fehlerreferenz',status.last_failure_code] as const]:[]),
          ...(modes?.version===2?[['Letzte tägliche Vollprüfung',berlinSyncTime(modes.daily_last_verified)] as const]:[]),
          ...(progress?[['Fortschritt',count(progress.payments_processed)+' Zahlungsquellen, '+count(progress.fees_processed)+' Gebührenquellen'] as const]:[]),
          ['Stripe-Zahlungen nach Originaldatum',money(periodSync?.cashIncomeCents)],
          ['Stripe-Erstattungen nach Originaldatum',money(periodSync?.cashRefundCents)],
          ['Stripe-Zahlungsgebühren nach Originaldatum',money(periodSync?.cashFeeCents)],
          ['Stripe-Kontogebühren nach Originaldatum',money(periodSync?.cashUsageCents)],
          ['Genehmigte Periodenkorrekturen',count(periodSync?.approvedCorrections)],
        ]}/>
      </details>
    </div>
  </details>;
}
