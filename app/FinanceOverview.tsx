"use client";

import { useState, type ReactNode } from 'react';
import { AdminStripePeriodEvidence } from './AdminFinanceSyncStatus';
import { date, label, money, type PortalRow } from '../lib/adminPortalModel.ts';
import type { readExpenseEvidence } from '../lib/adminFinanceOverview.ts';
import { guardGlobalFinanceSummary } from '../lib/globalFinanceSync.ts';
import { AdminStripeTreasury } from './AdminStripeTreasury';
import { useGlobalStripeSync } from './AdminGlobalStripeSync';
import type { FinanceNavigate } from './AdminStripeReference';
import { BusinessTable, Period, ReadState, usePortalRead } from './AdminPortalShared';

function FinancePeriodComparison({scope}:{scope:unknown}){
  const [period,setPeriod]=useState<PortalRow>({period:'last_month'});
  const {data,error,refresh}=usePortalRead('/api/admin/finance',{...period,dataScope:scope,action:'summary',overview:true});
  const summary=data?.summary as PortalRow|undefined;
  const evidence=data?.expenseEvidence as Awaited<ReturnType<typeof readExpenseEvidence>>|undefined;
  const range=data?.period as PortalRow|undefined;
  return <><Period value={period} onChange={setPeriod} allowAll/>
    <ReadState data={data} error={error} retry={refresh}>
      {range&&<p>Vergleichszeitraum ab {date(range.from)} bis vor {date(range.to)}.</p>}
      <Metrics items={[
        ['Erfasste Eingänge',summary?.recordedIncomeCents],['Erfasste Rückerstattungen',summary?.recordedRefundCents],
        ['Erfasste Betriebsausgaben',evidence?.expenses.grossCents],['Transaktionsgebühren',summary?.providerFeeCents],
      ]}/>
      <p className="portal-note">Erfasste Beträge für den Vergleich. Die vollständige Abdeckung wird separat geprüft.</p>
    </ReadState>
  </>;
}

function Metrics({ items }: { items: [string, unknown][] }) {
  return <dl className="portal-metrics finance-metrics">{items.map(([title, value]) =>
    <div key={title}><dt>{title}</dt><dd>{money(value)}</dd></div>
  )}</dl>;
}

export function FinanceOverview({period,navigate,reports=false,syncDetails,footer,onCreator}:{
  period:PortalRow;navigate?:FinanceNavigate;reports?:boolean;syncDetails?:ReactNode;footer?:ReactNode;onCreator?:()=>void;
}) {
  const query = { ...period, overview: true };
  const { data, error, refresh } = usePortalRead('/api/admin/finance', { ...query, action: 'summary' });
  const [treasuryRevision,setTreasuryRevision]=useState(0);
  const [compare,setCompare]=useState(false);
  const globalSync = useGlobalStripeSync();
  const syncConfirmed = !globalSync || (!globalSync.error && globalSync.status?.verified === true);
  const summary = guardGlobalFinanceSummary((data?.summary ?? null) as PortalRow | null,syncConfirmed);
  const evidence = data?.expenseEvidence as Awaited<ReturnType<typeof readExpenseEvidence>> | null;
  const range = data?.period as PortalRow | undefined;
  const blockers = (summary?.costBlockers ?? []) as string[];
  const missingMonths = (summary?.openGeneralMonths ?? []) as string[];
  const source = summary?.sourceCoverage as PortalRow | undefined;
  const historicalSnapshots = Number(source?.historicalNoRefundIndication ?? 0);
  const currentSnapshots = Number(source?.localDataWarnings ?? 0) - historicalSnapshots;
  const sync = summary?.stripeSync as PortalRow | undefined;
  const openExpenses = evidence && evidence.unknownPayment===0
    ? evidence.open.grossCents ?? (evidence.expenses.count>0&&evidence.open.count===0 ? 0 : null)
    : null;
  const treasury=<AdminStripeTreasury key={JSON.stringify([period,treasuryRevision])} period={query} navigate={navigate} compact/>;
  const refundTaxKnown = typeof summary?.storedRefundTaxCents === 'number';

  return <>
    <div className="portal-section-head"><h2>{reports?'Auswertungen':'Finanzübersicht'}</h2><button type="button" onClick={()=>{refresh();if(!reports)setTreasuryRevision(value=>value+1);}}>Aktualisieren</button></div>
    <ReadState data={data} error={error} retry={refresh}>
      {range && <p className="portal-note">Zeitraum ab {date(range.from)} bis vor {date(range.to)}. Forderungen und Guthaben zeigen den aktuellen Stand.</p>}
      {reports&&<details className="admin-data-card admin-finance-section" onToggle={event=>setCompare(event.currentTarget.open)}>
        <summary>Weiteren Zeitraum zum Vergleich anzeigen</summary>
        {compare&&<FinancePeriodComparison scope={period.dataScope}/>}
      </details>}
      {reports?<details className="admin-data-card admin-finance-section">
        <summary>Einnahmen, Rückerstattungen und Gebühren im Berichtszeitraum</summary>
        <Metrics items={[[ 'Erfasste Zahlungseingänge', summary?.recordedIncomeCents??summary?.incomeCents ], [ 'Erfasste Rückerstattungen', summary?.recordedRefundCents??summary?.refundCents ], [ 'Transaktionsgebühren', summary?.providerFeeCents ]]}/>
        <p className="portal-note">{source?.complete===true&&sync?.verified===true&&syncConfirmed
          ? 'Der Zahlungsabgleich ist für den gewählten Zeitraum bestätigt.'
          : 'Erfasste Journalbeträge. Die Vollständigkeit für den gewählten Zeitraum ist nicht bestätigt.'}</p>
        <details><summary>Steuerwerte und Herkunft</summary>
          <p>Journalbeträge einschließlich bestätigter B2B-Eingänge. Stripe-Auszahlungen sind Umbuchungen. {String(summary?.completeness ?? '')}</p>
          <Metrics items={[[ 'Einnahmen netto', summary?.storedIncomeNetCents ], [ 'Umsatzsteuer auf Einnahmen', summary?.storedIncomeTaxCents ], [ 'Erstattungen netto', summary?.storedRefundNetCents ], [ 'Umsatzsteuer auf Erstattungen', summary?.storedRefundTaxCents ]]}/>
        </details>
      </details>:<>
        <section className="admin-data-card admin-finance-section">
          <h3>Bewegungen im Zeitraum</h3>
          <Metrics items={[[ 'Zahlungseingänge brutto', summary?.incomeCents ], [ 'Rückerstattungen brutto', summary?.refundCents ],
            [ 'Erfasste Ausgaben brutto', evidence?.expenses.grossCents ], [ 'Erfasste Providergebühren', summary?.providerFeeCents ],
            [ 'Offene erfasste Ausgaben', openExpenses ]]}/>
          <p className="portal-note">{source?.complete===true&&sync?.verified===true&&syncConfirmed
            ? 'Zahlungsabgleich für den Zeitraum bestätigt.'
            : 'Erfasste Beträge. Die Vollständigkeit des Zahlungsabgleichs ist für den Zeitraum nicht bestätigt.'}</p>
        </section>
        {treasury}
      </>}
      <details className="admin-data-card admin-finance-section"><summary>{reports?'Gespeicherte Ausgabenbelege':'Ausgaben und Belege im Detail'}</summary>
        {!reports&&<p className="portal-note">Als bezahlt erfasste Ausgaben: {money(evidence?.paid.grossCents)}. Der erfasste Status stammt aus der Ausgabenbuchung.</p>}
        {evidence ? <>
          <p>{evidence.receipts.count} Belege, davon {evidence.receipts.linked} mit Verweis auf eine Ausgabenbuchung. Die Belegsumme wird dem Journal nicht hinzugerechnet.</p>
          {reports?<Metrics items={[[ 'Erfasstes Belegnetto', evidence.receipts.netCents ], [ 'Erfasste Belegsteuer', evidence.receipts.taxCents ], [ 'Erfasstes Belegbrutto', evidence.receipts.grossCents ]]}/>:<p>Belegbrutto: {money(evidence.receipts.grossCents)}. Netto: {money(evidence.receipts.netCents)}. Steuer: {money(evidence.receipts.taxCents)}.</p>}
          {evidence.receipts.missing.some(count => count > 0) && <p>Fehlende Angaben in EUR-Belegen: Netto {evidence.receipts.missing[0]}, Steuer {evidence.receipts.missing[1]}, Brutto {evidence.receipts.missing[2]}. Die Beträge oben sind Teilsummen.</p>}
          {evidence.undatedReceipts > 0 && <p>Belege ohne Datum: {evidence.undatedReceipts}.</p>}
          {evidence.receipts.excludedCurrency > 0 && <p>Belege außerhalb der EUR-Summe (Fremdwährung oder Währung unbekannt): {evidence.receipts.excludedCurrency}.</p>}
        </> : <p>Belegsumme und Verknüpfungen: Unbekannt.</p>}
        {!reports&&!!evidence?.categories.length&&<BusinessTable rows={evidence.categories} columns={[
          {key:'category',title:'Kostenkategorie',render:row=>label(row.category)},
          {key:'netCents',title:'Netto',render:row=>money(row.netCents)},
          {key:'taxCents',title:'Steuer',render:row=>money(row.taxCents)},
          {key:'grossCents',title:'Brutto',render:row=>money(row.grossCents)},
        ]}/>}
      </details>
      {reports&&<section className="admin-data-card admin-finance-section">
        <h3>Erfasste Ausgaben</h3>
        <Metrics items={[[ 'Ausgaben brutto', evidence?.expenses.grossCents ], [ 'Als bezahlt erfasst', evidence?.paid.grossCents ], [ 'Als offen erfasst', evidence?.open.grossCents ]]}/>
        <p>Nach Datum der Ausgabenbuchung. Der erfasste Zahlungsstatus ist kein zusätzlicher Banknachweis.</p>
        {!!evidence?.unknownPayment && <p>Zahlungsstatus bei {evidence.unknownPayment} Ausgaben: Nicht bestätigt.</p>}
        {reports&&<Metrics items={[[ 'Allgemeine Kosten', summary?.generalCostCents ], [ 'Direkte Kosten', summary?.directCostCents ]]}/>}
        <details><summary>Kostenkategorien und gespeicherte Steuerwerte</summary>
          <Metrics items={[[ 'Ausgaben netto', evidence?.expenses.netCents ], [ 'Steuer auf Ausgaben', evidence?.expenses.taxCents ]]}/>
          <p>Gespeicherte Steuerbeträge geben keinen Aufschluss über die Vorsteuerabzugsfähigkeit.</p>
          <BusinessTable rows={evidence?.categories ?? []} columns={[
            { key:'category', title:'Kategorie', render: row => label(row.category) },
            { key:'netCents', title:'Netto', render: row => money(row.netCents) },
            { key:'taxCents', title:'Steuer', render: row => money(row.taxCents) },
            { key:'grossCents', title:'Brutto', render: row => money(row.grossCents) },
          ]}/>
        </details>
      </section>}
      {reports&&<section className="admin-data-card admin-finance-section">
        <h3>Nach Vertriebskanal</h3>
        <BusinessTable rows={(summary?.channels??[]) as PortalRow[]} columns={[
          {key:'channel',title:'Kanal',render:row=>label(row.channel)},
          {key:'incomeCents',title:'Eingänge',render:row=>money(row.incomeCents)},
          {key:'refundCents',title:'Erstattungen',render:row=>money(row.refundCents)},
          {key:'knownCostCents',title:'Erfasste Kosten',render:row=>money(row.knownCostCents)},
        ]}/>
        <p>Offene Provisionsbuchungen, aktuell: {typeof data?.creatorObligations==='number'?data.creatorObligations:'Unbekannt'}.
          {onCreator&&<button type="button" onClick={onCreator}>Provisionsstände prüfen</button>}</p>
      </section>}
      <section className="admin-data-card admin-finance-section">
        <h3>Deckungsbeitrag und Ergebnis</h3>
        {summary?.contributionComplete===true&&<Metrics items={[[ 'Deckungsbeitrag auf Bruttobasis', summary.contributionMarginCents ]]}/>}
        {summary?.resultComplete===true?<Metrics items={[[ 'Betriebliches Ergebnis auf Bruttobasis', summary.resultCents ]]}/>
          :<p>{summary?.contributionComplete===true?'Betriebliches Ergebnis nicht berechenbar.':'Deckungsbeitrag und betriebliches Ergebnis nicht berechenbar.'} Die erforderlichen Nachweise sind unvollständig.</p>}
      </section>
      <details className="admin-data-card admin-finance-section">
        <summary>Finanzprüfung</summary>
        {source?.status==='checked'?<>
          <h3>Lokale Belege im Berichtszeitraum</h3>
          <p>Fehlende oder summenabweichende Zahlungseingänge: {String(source.missingPayments)}. Fehlende Erstattungen zu gespeicherten Snapshots: {String(source.missingRefunds)}. Weitere Widersprüche: {String(source.conflicts)}.</p>
          {!!currentSnapshots&&<p>{currentSnapshots} lokale Erstattungssnapshots fehlen oder weichen ab. Ohne Providerbeleg ist der Erstattungsbetrag nicht bestätigt.</p>}
          {!!historicalSnapshots&&<p>{historicalSnapshots} historische Bestellungen vom {date(source.historicalSnapshotFrom)} bis {date(source.historicalSnapshotTo)} ohne lokalen Erstattungshinweis. Die Beträge bleiben unbekannt.</p>}
        </>:<p>Lokaler Abgleich für den Zeitraum unbekannt.</p>}
        <AdminStripePeriodEvidence status={sync}/>
        {typeof summary?.providerFeeCoverageLabel==='string'&&<p>{summary.providerFeeCoverageLabel}</p>}
        {!reports&&<Metrics items={[[ 'Einnahmen netto',summary?.storedIncomeNetCents ],[ 'Umsatzsteuer auf Einnahmen',summary?.storedIncomeTaxCents ],[ 'Erstattungen netto',summary?.storedRefundNetCents ],[ 'Umsatzsteuer auf Erstattungen',summary?.storedRefundTaxCents ],[ 'Steuer auf Ausgaben',evidence?.expenses.taxCents ]]}/> }
        {!reports&&!!evidence?.unknownPayment&&<p>Bei {evidence.unknownPayment} Ausgaben fehlt ein eindeutiger Zahlungsstatus.</p>}
        {reports&&!refundTaxKnown&&<p>Umsatzsteuer auf Erstattungen: unbekannt.</p>}
        {data?.undatedEvents===null?<p>Buchungen ohne Datum konnten nicht geprüft werden.</p>
          :Number(data?.undatedEvents)>0&&<p>{String(data?.undatedEvents)} Ereignisse sind unter Buchungen ohne bekanntes Datum einsehbar.</p>}
        {(blockers.length>0||missingMonths.length>0)&&<ul>{blockers.map(reason=><li key={reason}>{reason}</li>)}
          {missingMonths.length>0&&<li>Allgemeine Kosten unbestätigt für {missingMonths.map(month=>date(month)).join(', ')}.</li>}
        </ul>}
        {syncDetails}
      </details>
    </ReadState>
    {reports?<details className="admin-data-card admin-finance-section"><summary>Stripe-Auszahlungen und aktuelle Salden</summary>{treasury}</details>:(!data||!!error)&&treasury}
    {footer}
  </>;
}
