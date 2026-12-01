"use client";

import { useRef, useState, type FormEvent } from "react";
import { parseEuroToCents } from "../lib/adminOrderActionRules";
import { parseB2bOfferAmounts } from "../lib/b2bOfferDraft";
import { portalRequest } from "./AdminPortalShared";

const endpoint = "/api/admin/b2b/offers";
const euro = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" });
const euroPattern = "[0-9]+([.,][0-9]{1,2})?";
const priceInCents = (input: FormDataEntryValue | null) =>
  typeof input === "string" && /^\d+(?:[.,]\d{1,2})?$/.test(input) ? parseEuroToCents(input) : null;
type Customer = { user_id: string; company_name: string };
type Version = { version: number; state: string; pack_count: number; net_unit_cents: number; expires_at: string | null; checkout_status?: string; notification?: { status: string } | null };
type Draft = {
  id: string;
  versions?: Version[];
  inquiry_reference: string;
  destination_country: string;
  pack_count: number;
  net_unit_cents: number;
};

export function AdminB2bOfferDrafts() {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [canNotify, setCanNotify] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [customers, setCustomers] = useState<Customer[] | null>(null);
  const [customerError, setCustomerError] = useState("");
  const [quantity, setQuantity] = useState("");
  const [price, setPrice] = useState("");
  const loadingCustomers = useRef(false);
  const running = useRef(false);
  const pending = useRef<{ fingerprint: string; id: string } | null>(null);
  const previewTerms = parseB2bOfferAmounts(Number(quantity), priceInCents(price));

  async function loadCustomers() {
    if (customers || loadingCustomers.current) return;
    loadingCustomers.current = true;
    setCustomerError("");
    try {
      const result = await portalRequest(endpoint, { action: "customers" });
      setCustomers(result.customers as Customer[]);
    } catch (error) {
      setCustomerError(error instanceof Error ? error.message : "Geschäftskonten konnten nicht geladen werden.");
    } finally {
      loadingCustomers.current = false;
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const values = {
      customerId: String(fields.get("customerId") ?? "").trim(),
      inquiryReference: String(fields.get("inquiryReference") ?? "").trim(),
      destinationCountry: String(fields.get("destinationCountry") ?? "").trim().toUpperCase(),
      packCount: Number(fields.get("packCount")),
      netUnitCents: priceInCents(fields.get("netUnitEuros")),
    };
    if (!parseB2bOfferAmounts(values.packCount, values.netUnitCents)) {
      setFeedback("Bitte Menge und einen Nettopreis von 0,01 € bis 100.000,00 € je Beutel eingeben.");
      return;
    }
    const fingerprint = JSON.stringify(values);
    if (pending.current && pending.current.fingerprint !== fingerprint) {
      setFeedback("Speicherung unklar. Bitte die ursprünglichen Werte erneut senden.");
      return;
    }
    pending.current ??= { fingerprint, id: crypto.randomUUID() };
    running.current = true;
    setBusy(true);
    setFeedback("");
    try {
      const result = await portalRequest(endpoint, { action: "create", id: pending.current.id, ...values });
      const draft = result.draft as Draft;
      setDrafts(previous => [draft, ...previous.filter(row => row.id !== draft.id)].slice(0, 30));
      pending.current = null;
      form.reset();
      setQuantity("");
      setPrice("");
      setFeedback("Entwurf gespeichert.");
    } catch (error) {
      if (error instanceof Error && "status" in error &&
          (error.status === 400 || error.status === 403 || error.status === 409)) pending.current = null;
      setFeedback(error instanceof Error ? error.message : "Speicherung nicht bestätigt.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function loadDrafts() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFeedback("");
    try {
      const result = await portalRequest(endpoint, { action: "list" });
      const rows = result.drafts as Draft[];
      setDrafts(rows);
      setCanNotify(result.canNotify === true);
      if (rows.length === 0) setFeedback("Keine Angebotsentwürfe vorhanden.");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Entwürfe nicht verfügbar.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function updateOffer(event: FormEvent<HTMLFormElement>, draft: Draft, latest?: Version) {
    event.preventDefault();
    if (running.current) return;
    const fields = new FormData(event.currentTarget);
    const evidence = String(fields.get("evidence") ?? "");
    const payload = evidence ? { action: "publish", version: latest?.version, evidence,
      planType: fields.get("planType"), postcode: String(fields.get("postcode") ?? "").trim(),
      instalmentCount: fields.get("instalmentCount") ? Number(fields.get("instalmentCount")) : null } : {
      action: "revise", expectedVersion: latest?.version ?? 0, packCount: Number(fields.get("quantity")),
      netUnitCents: priceInCents(fields.get("price")),
    };
    if (payload.action === "revise" && !parseB2bOfferAmounts(payload.packCount, payload.netUnitCents)) {
      setFeedback("Bitte Menge und einen Nettopreis von 0,01 € bis 100.000,00 € je Beutel eingeben.");
      return;
    }
    running.current = true;
    setBusy(true);
    try {
      const update = await portalRequest(endpoint, { id: draft.id, ...payload });
      const result = await portalRequest(endpoint, { action: "list" });
      setDrafts(result.drafts as Draft[]);
      setCanNotify(result.canNotify === true);
      setFeedback(evidence ? update.notification === "sent" ? "Angebot veröffentlicht und Benachrichtigung gesendet."
        : "Angebot veröffentlicht. Benachrichtigung nicht als zugestellt bestätigt." : "Neue Version gespeichert.");
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Aktion nicht bestätigt.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function retryPendingOffer(draft: Draft, version: Version) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const result = await portalRequest(endpoint, { action: "notify", id: draft.id, version: version.version });
      setFeedback(result.notification === "sent" ? "E-Mail vom Versanddienst angenommen."
        : "Kein neuer Versand bestätigt. Bitte den Versandstatus der Version prüfen.");
      const list = await portalRequest(endpoint, { action: "list" });
      setDrafts(list.drafts as Draft[]);
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Versand nicht bestätigt.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return <details className="admin-data-card" onToggle={event => {
    if (event.currentTarget.open) void loadCustomers();
  }}>
    <summary>B2B-Angebotsentwürfe</summary>
    <p>Interne Vorbereitung für 500-g-Fertigware. Vorgesehene Angebotsgültigkeit: 14 Tage. Vor Versand ist eine Steuerprüfung erforderlich.</p>
    <form onSubmit={submit}>
      <fieldset className="b2b-offer-fields" disabled={busy}>
        <label className="ops-field">Firma<select name="customerId" required disabled={!customers?.length}>
          <option value="">Firma auswählen</option>
          {customers?.map(customer => <option key={customer.user_id} value={customer.user_id}>{customer.company_name}</option>)}
        </select></label>
        <label className="ops-field">Referenz zur Kundenanfrage<input name="inquiryReference" required maxLength={200} /></label>
        <label className="ops-field">Lieferland<select name="destinationCountry" required><option value="DE">Deutschland</option></select></label>
        <label className="ops-field">Anzahl 500-g-Beutel<input name="packCount" type="number" required min={1} max={100000}
          value={quantity} onChange={event => setQuantity(event.target.value)} /></label>
        <label className="ops-field">Nettopreis je Beutel (EUR)<input name="netUnitEuros" inputMode="decimal" pattern={euroPattern}
          value={price} onChange={event => setPrice(event.target.value)} required /></label>
        <div className="b2b-offer-total">
          <span>Angebotsnettobetrag</span>
          <output>{previewTerms ? euro.format(previewTerms.pack_count * previewTerms.net_unit_cents / 100) : "—"}</output>
        </div>
        <div className="manual-b2b-wide">
          {customerError ? <><p role="status">{customerError}</p><button type="button" onClick={() => void loadCustomers()}>Erneut laden</button></>
            : !customers ? <p role="status">Geschäftskonten werden geladen.</p>
            : !customers.length && <p role="status">Keine bestätigten Geschäftskonten verfügbar.</p>}
          <button type="submit" disabled={!customers?.length}>Entwurf speichern</button>
        </div>
      </fieldset>
    </form>
    <button type="button" disabled={busy} onClick={() => void loadDrafts()}>Letzte 30 Entwürfe laden</button>
    {feedback && <p role="status">{feedback}</p>}
    {drafts.length > 0 && <ul>{drafts.map(draft => {
      const latest = draft.versions?.reduce<Version | undefined>((current, row) =>
        !current || row.version > current.version ? row : current, undefined);
      return <li key={draft.id}>
        <p>{draft.inquiry_reference} · {draft.destination_country} · {latest?.state ?? "Entwurf"}
          {latest && " · Version " + latest.version}</p>
        {latest?.expires_at && <p>Gültig bis {new Date(latest.expires_at).toLocaleString("de-DE")}</p>}
        {latest?.notification && <p>Versand für Version {latest.version}: {
          latest.notification.status === "sent" ? "Vom Versanddienst angenommen"
            : latest.notification.status === "sending" ? "Versand beansprucht, Ergebnis nicht bestätigt"
              : "Ausstehend"}</p>}
        {canNotify && latest?.state === "published" && latest.notification?.status === "pending" &&
          Date.parse(latest.expires_at ?? "") > Date.now() &&
          <button type="button" disabled={busy} onClick={() => void retryPendingOffer(draft, latest)}>Angebots-E-Mail versenden</button>}
        {latest?.state === "accepted" ? <p>{latest.checkout_status === "terms_missing" ? "Checkout gesperrt. Der angenommenen Version fehlen gespeicherte Vertragskonditionen."
          : latest.checkout_status === "paid" ? "Zahlung zum Checkout erfasst."
          : latest.checkout_status === "stripe_session_created" ? "Checkout angelegt. Zahlung noch nicht bestätigt."
          : latest.checkout_status === "address_bound" || latest.checkout_status === "created"
            ? "Checkout vorbereitet. Zahlung noch nicht bestätigt."
            : latest.checkout_status ? "Checkout-Status bitte prüfen."
              : "Vertragsentwurf angenommen. Der Kunde kann den Checkout mit einer passenden Lieferadresse starten."}</p> :
          <form onSubmit={event => void updateOffer(event, draft, latest)} key={latest?.version ?? 0}>
            <label>Anzahl 500-g-Beutel <input name="quantity" type="number" min={1} max={100000}
              defaultValue={latest?.pack_count ?? draft.pack_count} required /></label>
            <label>Nettopreis je Beutel (EUR) <input name="price" inputMode="decimal" pattern={euroPattern}
              defaultValue={((latest?.net_unit_cents ?? draft.net_unit_cents) / 100).toFixed(2).replace(".", ",")} required /></label>
            <button disabled={busy}>Version speichern</button>
          </form>}
        {latest?.state === "draft" && draft.destination_country === "DE" &&
          <form onSubmit={event => void updateOffer(event, draft, latest)}>
            <label>Referenz des geprüften Steuernachweises <input name="evidence" required maxLength={200} /></label>
            <label>Liefer-PLZ <input name="postcode" required pattern="[0-9]{5}" maxLength={5} /></label>
            <label>Vertragsmodell <select name="planType" required defaultValue="">
              <option value="" disabled>Bitte auswählen</option>
              <option value="monthly">Monatlich</option>
              <option value="annual">Jahresvertrag</option>
            </select></label>
            <label>Zahlungen beim Jahresvertrag <select name="instalmentCount" defaultValue="">
              <option value="">Keine Raten (monatlicher Vertrag)</option>
              <option value="1">1 Zahlung</option><option value="2">2 Zahlungen</option><option value="4">4 Zahlungen</option>
            </select></label>
            <button disabled={busy}>Im Kundenkonto ver?ffentlichen</button>
          </form>}
        {draft.destination_country !== "DE" && <p>Internationale Steuerfreigabe ausstehend.</p>}
      </li>;
    })}</ul>}
  </details>;
}
