"use client";
import type { AdminStripeTreasury as Treasury } from '../lib/adminStripeTreasury.ts';
import type { readManualB2bReceivables } from '../lib/adminManualB2bReceivables.ts';
import type { PortalRow } from '../lib/adminPortalModel.ts';
import { AdminStripeReference, stripeLiveDashboardUrl, type FinanceNavigate } from './AdminStripeReference';
import { BusinessTable, ReadState, usePortalRead } from './AdminPortalShared';

const berlin = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin' });
const berlinDateTime=new Intl.DateTimeFormat('de-DE',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Berlin'});
const utc = new Intl.DateTimeFormat('de-DE', { timeZone: 'UTC' });
const payoutStatus: Record<string, string> = {
  paid: 'Ausgezahlt', pending: 'Ausstehend', in_transit: 'Unterwegs',
  canceled: 'Storniert', failed: 'Fehlgeschlagen',
};

export function amount({ amount, currency }: { amount: number; currency: string }) {
  const format = new Intl.NumberFormat('de-DE', { style: 'currency', currency });
  const digits = ['isk', 'ugx'].includes(currency) ? 2 : (format.resolvedOptions().maximumFractionDigits ?? 2);
  return format.format(amount / 10 ** digits);
}

export function formatOutstandingStripeInvoices(invoices: Treasury['invoices'] | undefined) {
  if(!invoices)return 'Unbekannt';
  if(!invoices.length)return 'Keine offenen Stripe-Rechnungen';
  const totals=new Map<string,number>();
  for(const invoice of invoices) {
    const total=(totals.get(invoice.currency)??0)+invoice.amount;
    if(!Number.isSafeInteger(total))return 'Unbekannt';
    totals.set(invoice.currency,total);
  }
  return [...totals].map(([currency,total])=>amount({amount:total,currency})).join(' · ');
}

export function AdminStripeTreasury({ period, navigate, compact=false }: { period: PortalRow; navigate?: FinanceNavigate; compact?:boolean }) {
  const { data, error, refresh } = usePortalRead('/api/admin/finance', { ...period, action: 'stripe_treasury' });
  const treasury = data?.treasury as Treasury | undefined;
  const payouts = treasury?.payouts;
  const invoices = treasury?.invoices;
  const manual = data?.manualB2bReceivables as Awaited<ReturnType<typeof readManualB2bReceivables>> | undefined;
  return <section className="admin-data-card admin-finance-section" aria-label="Stripe-Guthaben, Auszahlungen und offene Forderungen">
    <ReadState data={data} error={error} retry={refresh}>
      <h3>Guthaben und offene Forderungen</h3>
      <dl className="portal-metrics finance-metrics">
        <div><dt>{compact?'Stripe-Saldo':'Aktuell verfügbar bei Stripe'}</dt><dd>{treasury?.available?.map(balance=>
          compact&&balance.amount<0 ? amount(balance)+' (negativer Saldo)' : amount(balance)).join(' · ') ?? 'Unbekannt'}</dd></div>
        <div><dt>Offene Stripe-Rechnungen</dt><dd>{formatOutstandingStripeInvoices(invoices)}</dd></div>
        <div><dt>Offene manuelle B2B-Aufträge</dt><dd>{manual?amount({amount:manual.remainingCents,currency:'eur'}):'Unbekannt'}</dd></div>
        <div><dt>Bankguthaben</dt><dd>Unbekannt · keine bestätigte Bankdatenquelle</dd></div>
      </dl>
      {compact&&treasury?.available?.some(balance=>balance.amount<0)&&<p className="portal-note">Ein negativer Stripe-Saldo ist kein Auszahlungsbetrag.</p>}
      {compact&&typeof data?.balanceReadAt==='string'&&<p className="portal-note">Stripe-Saldo abgerufen am {berlinDateTime.format(new Date(data.balanceReadAt))}.</p>}
      <details><summary>Stripe-Auszahlungen im gewählten Zeitraum</summary>
      <p className="portal-note">Nach Erstellungsdatum gefiltert. Status und Ankunftsdatum stammen von Stripe. Die Bankgutschrift ist separat abzugleichen.</p>
      {payouts?.length ? <BusinessTable rows={payouts.map(row => ({
        id: row.id,
        created: berlin.format(row.created * 1000),
        arrival: compact&&row.status==='failed' ? '—' : row.arrival ? utc.format(row.arrival * 1000) : 'Unbekannt',
        amount: amount(row),
        status: compact&&row.status==='failed' ? 'Fehlgeschlagen (keine Auszahlung erfolgt)' : payoutStatus[row.status],
      }))} columns={[
        { key: 'created', title: 'Erstellt' }, { key: 'arrival', title: 'Ankunft laut Stripe' },
        { key: 'amount', title: compact?'Betrag laut Stripe':'Betrag' }, { key: 'status', title: 'Status' }, { key: 'id', title: 'Referenz', render: row => {
          const url = stripeLiveDashboardUrl(row.id);
          return url ? <a href={url} target="_blank" rel="noopener noreferrer">{String(row.id)}</a> : String(row.id);
        } },
      ]}/> : <p>{payouts ? 'Keine Stripe-Auszahlungen im Zeitraum.' : 'Stripe-Auszahlungen unbekannt.'}</p>}
      </details>
      <details><summary>Einzelne Stripe-Rechnungen und manuelle B2B-Forderungen</summary>
      <p className="portal-note">Aktuelle Restbeträge über alle Zeiträume. Forderungen außerhalb der offenen Stripe-Rechnungen sind hier nicht vollständig nachgewiesen.</p>
      {invoices?.length ? <BusinessTable rows={invoices.map(row => ({
        id: row.id, due: row.due ? utc.format(row.due * 1000) : 'Keine Fälligkeit angegeben', amount: amount(row),
      }))} columns={[
        { key: 'id', title: 'Rechnungsreferenz', render: row => <AdminStripeReference reference={row.id} navigate={navigate} liveVerified/> }, { key: 'due', title: 'Fällig am' }, { key: 'amount', title: 'Offener Restbetrag' },
      ]}/> : <p>{invoices ? 'Keine offenen Stripe-Rechnungen mit Restbetrag.' : 'Offene Stripe-Rechnungen unbekannt.'}</p>}
      <h3>Offene manuelle B2B-Aufträge</h3>
      <p className="portal-note">Aktueller Auftragsrest in EUR nach bestätigten Bank- und Barzahlungen. Die Auftragsreste und die Stripe-Rechnungen werden getrennt ausgewiesen.</p>
      {manual ? <dl className="portal-metrics">
        <div><dt>Ohne Zahlungseingang</dt><dd>{manual.openCount}</dd></div>
        <div><dt>Teilweise bezahlt</dt><dd>{manual.partialCount}</dd></div>
{!compact&&        <div><dt>Offener Auftragsrest</dt><dd>{amount({ amount: manual.remainingCents, currency: 'eur' })}</dd></div>}
      </dl> : <p>Offene manuelle B2B-Aufträge unbekannt.</p>}
      <p className="portal-note">B2B-Zahlungsvorgänge mit Handlungsbedarf im Zahlungsplan: {typeof data?.b2bPaymentIssues === 'number' ? data.b2bPaymentIssues : 'unbekannt'}. Diese Vorgänge können dieselben Rechnungen betreffen und werden beim Forderungsbetrag nicht erneut gezählt.</p>
      </details>
    </ReadState>
  </section>;
}
