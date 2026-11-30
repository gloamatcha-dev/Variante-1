"use client";
import {csvCell} from '../lib/adminPortalModel.ts';
import {BUSINESS_AREAS,COST_CATEGORIES,accountingCategory,accountingChannel,areaLabel,businessArea,categoryLabel,costCategory,type BusinessArea,type CostCategory} from '../lib/commercialCosts.ts';
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { AdminExpenseReceiptAssignment } from './AdminExpenseReceiptAssignment';
import {ExpenseOrderSearch,MissingExpenseOrders} from "./AdminPortalExpenseOrder";
import { formatCents } from "../lib/adminOrdersQuery";
import { formatDocumentAmountInput, parseDocumentAmountInput } from "../lib/documentAmountInput";
import {
  DIRECT_EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_LABEL,
  EXPENSE_CHANNELS,
  EXPENSE_CHANNEL_LABEL,
  EXPENSE_PAYMENT_STATUSES,
  EXPENSE_PAYMENT_STATUS_LABEL,
  expenseNetCents,
  berlinDateOf,
  validateFinancePeriod,
  monthPeriod,
  previousMonthPeriod,
  type ExpenseCategory,
  type ExpenseChannel,
  type ExpensePaymentStatus,
  type FinancePeriod,
  type FinanceSummary,
} from "../lib/financeSummary";

/**
 * KOSTEN / SPESEN / DECKUNGSBEITRAG.
 *
 * ══════════════════════════════════════════════════════════════
 * IT IS HONEST BEFORE IT IS USEFUL
 * ══════════════════════════════════════════════════════════════
 *
 * GLOA has always known what it earned and has never known what anything
 * cost. On the day this screen opens, every cost on it is zero because
 * nobody has typed one in yet - and a margin computed from zero costs
 * equals revenue, which is the most flattering wrong number this
 * repository could display.
 *
 * So the screen leads with what it does NOT know:
 *
 *   - the Deckungsbeitrag is labelled an upper bound whenever any direct
 *     cost is missing, and says how many orders carry none
 *   - a cost COMPONENT nobody has entered is named, not shown as 0
 *   - the Betriebsergebnis is "unbekannt" rather than a figure, until
 *     the direct costs are complete
 *   - an expense whose input VAT nobody knows reads
 *     "Vorsteuer unbekannt", never 0 €
 *
 * Every number comes from POST /api/admin/costs, which computes all of
 * them server-side from durable rows. This component performs no
 * arithmetic on money except expenseNetCents, which is the shared leaf
 * and returns null rather than guessing.
 *
 * ══════════════════════════════════════════════════════════════
 * THE OPERATOR TYPES GROSS, AND NEVER NET
 * ══════════════════════════════════════════════════════════════
 *
 * The amount field is the figure on the supplier document, in cents. Net
 * is never typed and never stored - it is shown, and only where the VAT
 * is known.
 *
 * VAT IS A TWO-STEP ANSWER on purpose: first whether it is known at all,
 * then how much. A single field left empty would make "unknown" and
 * "zero" one keystroke apart, and they are the two values that must never
 * be confused.
 *
 * ══════════════════════════════════════════════════════════════
 * TWO KINDS OF COST, AND THE ONE THAT IS NOT A COST
 * ══════════════════════════════════════════════════════════════
 *
 * A DIRECT cost belongs to one order. A GENERAL expense belongs to the
 * period. The form enforces that distinction because migration 071's
 * CHECK does, and the screen never offers a combination the database
 * would refuse.
 *
 * "Versand (Kunde)" is REVENUE - what the customer paid us - and sits in
 * the revenue block. The carrier's invoice is the cost, and it sits in
 * the cost block under the same word. They are deliberately far apart.
 *
 * ══════════════════════════════════════════════════════════════
 * THE CHANNEL OF AN ORDER-LINKED COST IS THE SERVER'S
 * ══════════════════════════════════════════════════════════════
 *
 * Migration 071's writers derive it from the order's own customer_type
 * and discard whatever the browser sent. So for a direct cost this screen
 * does not offer a channel at all - it says where the channel will come
 * from, and the ledger shows the value the database actually stored.
 */

type ExpenseRow = {
  id: string;
  occurredOn: string;
  category: ExpenseCategory;
  businessArea?:BusinessArea;
  costCategory?:CostCategory;
  orderId: string | null;
  description: string;
  grossCents: number;
  vatCents: number | null;
  currency: string;
  channel: ExpenseChannel;
  paymentStatus: ExpensePaymentStatus;
  vendor: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string | null;
  cancelled?: boolean;
  cancelledAt?: string|null;
  receiptLabels?: string[];
};

type PeriodChoice = "this_month" | "last_month" | "year" | "custom";
type ChannelFilter = ExpenseChannel | "all";
type StatusFilter = ExpensePaymentStatus | "all";

/** Today as an ISO date in Berlin - the only clock this screen reads. */
function todayInBerlin(): string {
  return berlinDateOf(new Date().toISOString())!;
}

function fmtDate(iso: string): string {
  const d = new Date(`${iso}T12:00:00.000Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin" }).format(d);
}

/** The one place an unknown VAT becomes words rather than a number. */
const VAT_UNKNOWN = "Vorsteuer unbekannt";

export function AdminCosts({ onSessionLost, expensesOnly=false, initialFilter="", onExpensesChanged, onPeriodChanged }: { onSessionLost: () => void; expensesOnly?:boolean;initialFilter?:string;onExpensesChanged?:()=>void;onPeriodChanged?:(period:FinancePeriod)=>void }) {
  const [choice, setChoice] = useState<PeriodChoice>("this_month");
  const [custom, setCustom] = useState<FinancePeriod>(() => monthPeriod(todayInBerlin()));
  const [summary, setSummary] = useState<FinanceSummary | null>(null);
  const [expenses, setExpenses] = useState<ExpenseRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  // ── the ledger filters ──
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialFilter==='open'?'open':'all');
  const [expenseScope,setExpenseScope]=useState<'active'|'cancelled'|'all'>('active');

  // ── the form ──
  const [areaFilter,setAreaFilter]=useState('all');
  const [costFilter,setCostFilter]=useState('all');
  const [analysisCategory,setAnalysisCategory]=useState<CostCategory|'all'>('all');
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(1);
  const [checked,setChecked]=useState<string[]>([]);
  const [bulkStatus,setBulkStatus]=useState<ExpensePaymentStatus>('paid');
  const [bulkNotice,setBulkNotice]=useState<{message:string;error:boolean}|null>(null);
  const bulkLock=useRef(false);
  const [receiptPickerOpen,setReceiptPickerOpen]=useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ExpenseRow | null>(null);
  const [fDate, setFDate] = useState(todayInBerlin());
  const [fCostCategory,setFCostCategory]=useState<CostCategory|''>('general');
  const [fArea,setFArea]=useState<BusinessArea|''>('internal');
  const [fGross, setFGross] = useState("");
  const [fVatKnown, setFVatKnown] = useState(false);
  const [fVat, setFVat] = useState("");
  const [fStatus, setFStatus] = useState<ExpensePaymentStatus>("paid");
  const [fDescription, setFDescription] = useState("");
  const [fOrderId, setFOrderId] = useState("");
  const [fVendor, setFVendor] = useState("");
  const [fNote, setFNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  /*
    ONE USER ACTION, ONE OPERATION ID - AND IT SURVIVES A RETRY.

    Minted once per intent and kept in a ref rather than regenerated at
    each call, which is what the first version did: a fresh uuid inside
    submit() meant a retry after a dropped response was a DIFFERENT
    operation, and migration 071's writers would correctly have treated it
    as a second expense. The id is the whole point of the guard, so it has
    to be stable for as long as the intent is.

    Cleared on success, so the next expense is its own operation. Kept on
    failure, so pressing the button again is the SAME one.

    Deletions are keyed by row: "remove this expense" is one intent per
    row, and two rows deleted in sequence are two operations.
  */
  const submitOpRef = useRef<string>("");

  const today = todayInBerlin();
  const year = today.slice(0,4);
  const selected = choice === "custom" ? custom
    : choice === "last_month" ? previousMonthPeriod(today)
    : choice === "year" ? {from: year+"-01-01", to: year+"-12-31"}
    : monthPeriod(today);
  const validation = validateFinancePeriod(selected.from, selected.to);
  const periodError = validation.ok ? "" : validation.reason;
  const periodFrom = validation.ok ? selected.from : summary?.period.from ?? "";
  const periodTo = validation.ok ? selected.to : summary?.period.to ?? "";

  const load = useCallback(async (
    from: string,
    to: string,
    isCancelled: () => boolean = () => false
  ) => {
    try {
      const res = await fetch("/api/admin/costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "summary", from, to }),
      });
      if (isCancelled()) return;
      if (res.status === 401) { onSessionLost(); return; }
      if (res.status === 403) {
        setLoadError("Für diesen Bereich fehlt die Berechtigung.");
        setLoading(false);
        return;
      }
      const body = await res.json().catch(() => null);
      if (isCancelled()) return;
      if (!res.ok || !body?.ok) {
        setLoadError(typeof body?.error === "string" ? body.error : "Konnte nicht geladen werden.");
        setLoading(false);
        return;
      }
      setSummary(body.summary as FinanceSummary);
      setExpenses((body.expenses ?? []) as ExpenseRow[]);
      setLoadError("");
      setLoading(false);
    } catch {
      if (isCancelled()) return;
      setLoadError("Konnte nicht geladen werden.");
      setLoading(false);
    }
  }, [onSessionLost]);

  useEffect(() => {
    /*
      The call is wrapped, which is the shape every other admin screen
      uses: the loader's state writes all sit after its first await, and
      an immediately-invoked async function is what makes that visible to
      the effect.
    */
    if (periodError) return;
    onPeriodChanged?.({from:periodFrom,to:periodTo});
    let cancelled = false;
    (async () => { await load(periodFrom, periodTo, () => cancelled); })();
    return () => { cancelled = true; };
  }, [load, onPeriodChanged, periodError, periodFrom, periodTo]);

  const resetForm = () => {
    // A new blank form is a new intent, so it gets its own operation id.
    submitOpRef.current = "";
    setEditing(null);
    setFDate(todayInBerlin());
    setFCostCategory('general');
    setFArea('internal');
    setFGross("");
    setFVatKnown(false);
    setFVat("");
    setFStatus("paid");
    setFDescription("");
    setFOrderId("");
    setFVendor("");
    setFNote("");
    setFormError("");
  };

  const openEdit = (row: ExpenseRow) => {
    // Correcting a different expense is a different intent.
    submitOpRef.current = "";
    setChecked(ids=>ids.filter(id=>id!==row.id));
    setEditing(row);
    setFDate(row.occurredOn);
    setFCostCategory(costCategory(row.costCategory,row.category)??'');
    setFArea(businessArea(row.businessArea,row.channel)??'');
    setFGross(row.currency==='EUR'?formatDocumentAmountInput(row.grossCents):String(row.grossCents));
    setFVatKnown(row.vatCents !== null);
    setFVat(row.vatCents === null ? "" : String(row.vatCents));
    setFStatus(row.paymentStatus);
    setFDescription(row.description);
    setFOrderId(row.orderId ?? "");
    setFVendor(row.vendor ?? "");
    setFNote(row.note ?? "");
    setFormError("");
    setFormOpen(false);
  };

  const grossInEuro=!editing||editing.currency==='EUR';
  const submit = async () => {
    const classificationChanged=!editing||fArea!==(businessArea(editing.businessArea,editing.channel)??'')||
      fCostCategory!==(costCategory(editing.costCategory,editing.category)??'');
    if(classificationChanged&&(!fArea||!fCostCategory)){
      setFormError('Bitte Geschäftsbereich und Kostenkategorie auswählen.');
      return;
    }
    const grossCents = grossInEuro?parseDocumentAmountInput(fGross):Number(fGross);
    if (grossCents===null || !Number.isSafeInteger(grossCents) || grossCents <= 0) {
      setFormError(grossInEuro?"Bitte gib einen positiven Eurobetrag mit bis zu zwei Nachkommastellen ein.":"Bitte gib den Bruttobetrag in ganzen Währungsuntereinheiten an.");
      return;
    }
    /*
      UNKNOWN IS null, AND KNOWN-ZERO IS 0. The two are different
      requests, which is why the form asks whether the VAT is known before
      it asks how much.
    */
    let vatCents: number | null = null;
    if (fVatKnown) {
      const v = Number(fVat);
      if (!fVat.trim() || !Number.isInteger(v) || v < 0) {
        setFormError("Bitte gib die Vorsteuer in ganzen Cent an (0 ist erlaubt).");
        return;
      }
      if (v > grossCents) {
        setFormError("Die Vorsteuer kann nicht größer als der Bruttobetrag sein.");
        return;
      }
      vatCents = v;
    }
    /*
      MINTED HERE ONLY IF THIS INTENT HAS NO ID YET. A second press after
      a failure reuses it, so the server sees one operation twice rather
      than two operations once each.
    */
    if (!submitOpRef.current) submitOpRef.current = crypto.randomUUID();
    setSaving(true);
    setFormError("");
    try {
      const res = await fetch("/api/admin/costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: editing ? "update_expense" : "record_expense",
          expenseId: editing?.id,
          occurredOn: fDate,
          category: editing?.category??accountingCategory(fCostCategory||'general',Boolean(fOrderId)),
          ...(classificationChanged?{businessArea:fArea,costCategory:fCostCategory}:{}),
          grossCents,
          vatCents,
          /*
            FOR A DIRECT COST THIS IS A FORMALITY. The writer reads the
            order's own customer_type and overrules it; it is sent because
            the route validates the shape of every field, and a general
            expense genuinely needs it.
          */
          channel: editing?.channel??accountingChannel(fArea||'internal'),
          paymentStatus: fStatus,
          description: fDescription,
          orderId: fOrderId||null,
          vendor: fVendor,
          note: fNote,
          operationId: submitOpRef.current,
        }),
      });
      if (res.status === 401) { onSessionLost(); return; }
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.ok) {
        // The id is deliberately NOT cleared: pressing again retries the
        // SAME operation rather than starting a second one.
        setFormError(typeof body?.error === "string" ? body.error : "Konnte nicht gespeichert werden.");
        return;
      }
      setFormOpen(false);
      // resetForm clears the operation id, so the next expense is its own.
      resetForm();
      await load(periodFrom, periodTo);
      onExpensesChanged?.();
    } catch {
      setFormError("Konnte nicht gespeichert werden.");
    } finally {
      setSaving(false);
    }
  };

  const cancelExpense = async (row: ExpenseRow) => {
    const reason=window.prompt("Warum wird diese Ausgabe storniert?")?.trim();
    if(!reason||!window.confirm("Ausgabe stornieren? Der Originaleintrag bleibt erhalten."))return;
    setSaving(true);
    setFormError("");
    try {
      const res = await fetch("/api/admin/costs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "cancel_expense",
          expenseId: row.id,
          reason,
        }),
      });
      if (res.status === 401) { onSessionLost(); return; }
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.ok) {
        setFormError(typeof body?.error === "string" ? body.error : "Konnte nicht storniert werden.");
        return;
      }
      await load(periodFrom, periodTo);
      onExpensesChanged?.();
    } catch {
      setFormError("Konnte nicht storniert werden.");
    } finally {
      setSaving(false);
    }
  };

  /*
    THE FILTERS NARROW THE LEDGER, NOT THE TOTALS.

    Deliberate: the figures above are the PERIOD's, and a filter that
    silently changed them would mean two different Deckungsbeiträge
    depending on which dropdown was open. The list is what the operator
    is searching; the totals are what the period is.
  */
  const terms=search.trim().toLocaleLowerCase('de-DE').split(/\s+/).filter(Boolean);
  const scopedExpenses=expenses.filter(row=>expenseScope==='all'||Boolean(row.cancelled)===(expenseScope==='cancelled'));
  const matchesExpense = (e:ExpenseRow) => {
    const searchable=[e.description,e.vendor,...(e.receiptLabels??[])].join(' ').toLocaleLowerCase('de-DE');
    return (areaFilter==='all'||businessArea(e.businessArea,e.channel)===areaFilter)
      && (costFilter==='all'||costCategory(e.costCategory,e.category)===costFilter)
      && (statusFilter === "all" || !e.cancelled&&e.paymentStatus === statusFilter)
      && terms.every(term=>searchable.includes(term));
  };
  const visible=scopedExpenses.filter(matchesExpense);
  function exportExpenses(){
    const headers=['Datum','Beschreibung','Lieferant','Geschäftsbereich','Kostenkategorie','Währung','Brutto (Untereinheiten)','Steuer (Untereinheiten)','Status'];
    const rows=visible.map(row=>[row.occurredOn,row.description,row.vendor,areaLabel(row.businessArea,row.channel),
      categoryLabel(row.costCategory,row.category),row.currency,row.grossCents,row.vatCents,
      row.cancelled?'Storniert':EXPENSE_PAYMENT_STATUS_LABEL[row.paymentStatus]]);
    const csv='\uFEFF'+[headers,...rows].map(row=>row.map(csvCell).join(';')).join('\r\n');
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
    const link=document.createElement('a');link.href=url;link.download='gloa-ausgaben.csv';link.click();URL.revokeObjectURL(url);
  }
  const activeOverview=expenses.filter(row=>!row.cancelled&&matchesExpense(row));
  const pageCount=Math.max(1,Math.ceil(visible.length/10));
  const currentPage=Math.min(page,pageCount);
  const pageRows=visible.slice((currentPage-1)*10,currentPage*10);
  const currentPeriodReady=!periodError&&summary?.period.from===periodFrom&&summary.period.to===periodTo;
  const eligible=(row:ExpenseRow)=>!row.cancelled&&row.category!=='payment_fee'&&row.id!==editing?.id;
  const selectedIds=visible.filter(row=>eligible(row)&&checked.includes(row.id)).map(row=>row.id);
  const resetListControls=()=>{setPage(1);setChecked([]);setBulkNotice(null);};

  async function applyPaymentStatus(){
    if(bulkLock.current||saving||!currentPeriodReady||!selectedIds.length||!window.confirm(
      selectedIds.length+' Ausgaben auf „'+EXPENSE_PAYMENT_STATUS_LABEL[bulkStatus]+'“ setzen?'
    ))return;
    bulkLock.current=true;setSaving(true);setBulkNotice(null);
    try {
      const response=await fetch('/api/admin/costs',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'set_payment_status',expenseIds:selectedIds,paymentStatus:bulkStatus,confirmed:true}),
      });
      if(response.status===401){onSessionLost();return;}
      const result=await response.json().catch(()=>null);
      if(!response.ok||result?.ok!==true||!Array.isArray(result.expenseIds)
        ||result.expenseIds.length!==selectedIds.length||selectedIds.some(id=>!result.expenseIds.includes(id))){
        throw Error(result?.error??'Die Statusänderung konnte nicht bestätigt werden.');
      }
      setChecked([]);
      setBulkNotice({message:selectedIds.length+' Ausgaben auf „'+EXPENSE_PAYMENT_STATUS_LABEL[bulkStatus]+'“ gesetzt.',error:false});
      await load(periodFrom,periodTo);
      onExpensesChanged?.();
    }catch(error){
      setBulkNotice({message:error instanceof Error?error.message:'Die Statusänderung konnte nicht geladen werden.',error:true});
    }finally{bulkLock.current=false;setSaving(false);}
  }

  const periodPicker = (
      <div className="ops-filter-row">
        <label>
          Zeitraum
          <select value={choice} disabled={saving} onChange={e => {resetListControls();setChoice(e.target.value as PeriodChoice);}}>
            <option value="this_month">Aktueller Monat</option>
            <option value="last_month">Vorheriger Monat</option>
            <option value="year">Dieses Jahr</option>
            <option value="custom">Eigener Zeitraum</option>
          </select>
        </label>
        {choice === "custom" && (
          <>
            <label>Von<input type="date" value={custom.from}
              disabled={saving} onChange={e => {resetListControls();setCustom(c => ({ ...c, from: e.target.value }));}} /></label>
            <label>Bis<input type="date" value={custom.to}
              disabled={saving} onChange={e => {resetListControls();setCustom(c => ({ ...c, to: e.target.value }));}} /></label>
          </>
        )}
        {summary && <span className="ops-refresh-at">Angezeigt: {fmtDate(summary.period.from)} – {fmtDate(summary.period.to)}</span>}
        {periodError && <p className="ops-error" role="alert">{periodError}</p>}
      </div>
  );

  const loadNotice = loadError ? <p className="ops-error" role="alert">{loadError}</p> : null;
  if (!summary) return <section className="ops-panel ops-costs">
    {periodPicker}{loadNotice}
    {!periodError && !loadError && (loading ? <p className="ops-loading">Laden…</p> : <p className="ops-empty">Keine Daten für diesen Zeitraum.</p>)}
  </section>;

  const s = summary;
  const expenseForm = (
        <div className="ops-costs-form">
          {editing && <h4>Ausgabe bearbeiten · {editing.description}</h4>}
          <div className="ops-filter-row">
            <label>Datum<input type="date" value={fDate}
              onChange={e => setFDate(e.target.value)} /></label>
            <label>Kostenkategorie<select value={fCostCategory} onChange={e=>setFCostCategory(e.target.value as CostCategory)}>
              {fCostCategory===''&&<option value="">Nicht zugeordnet</option>}
              {Object.entries(COST_CATEGORIES).map(([key,title])=><option key={key} value={key}>{title}</option>)}
            </select></label>
            <label>{grossInEuro?'Bruttobetrag in Euro':'Bruttobetrag in Währungsuntereinheiten'}<input value={fGross} inputMode={grossInEuro?'decimal':'numeric'}
              onChange={e => setFGross(e.target.value)} /></label>
          </div>
          <div className="ops-filter-row">
            {/*
              VAT IN TWO STEPS: is it known, and then how much. One field
              left empty would put "unknown" and "zero" a keystroke apart.
            */}
            <label>
              Vorsteuer
              <select value={fVatKnown ? "known" : "unknown"}
                onChange={e => setFVatKnown(e.target.value === "known")}>
                <option value="unknown">unbekannt</option>
                <option value="known">bekannt</option>
              </select>
            </label>
            {fVatKnown && (
              <label>Vorsteuer in Cent<input value={fVat} inputMode="numeric"
                onChange={e => setFVat(e.target.value)} /></label>
            )}
            <label>
              Zahlungsstatus
              <select value={fStatus}
                onChange={e => setFStatus(e.target.value as ExpensePaymentStatus)}>
                {EXPENSE_PAYMENT_STATUSES.map(st => (
                  <option key={st} value={st}>{EXPENSE_PAYMENT_STATUS_LABEL[st]}</option>
                ))}
              </select>
            </label>
          </div>
          <div className="ops-filter-row">
            <label>Geschäftsbereich<select value={fArea} onChange={e=>setFArea(e.target.value as BusinessArea)}>
              {fArea===''&&<option value="">Nicht zugeordnet</option>}
              {Object.entries(BUSINESS_AREAS).map(([key,title])=><option key={key} value={key}>{title}</option>)}
            </select></label>
            {(!editing||editing.orderId)&&<details open={Boolean(fOrderId)}><summary>Bestellung zuordnen</summary><ExpenseOrderSearch value={fOrderId} onChange={setFOrderId}/></details>}
            <label>Lieferant<input value={fVendor} maxLength={160}
              onChange={e => setFVendor(e.target.value)} /></label>
          </div>
          <div className="ops-filter-row">
            <label>Beschreibung<input value={fDescription} maxLength={300}
              onChange={e => setFDescription(e.target.value)} /></label>
            <label>Notiz<input value={fNote} maxLength={2000}
              onChange={e => setFNote(e.target.value)} /></label>
          </div>
          {formError && <p className="ops-error" role="alert">{formError}</p>}
          <div className="ops-controls">
            {editing&&<button type="button" disabled={saving} onClick={resetForm}>Bearbeitung abbrechen</button>}
            <button type="button" className="ops-refresh" onClick={submit} disabled={saving}>
              {saving ? "Wird gespeichert…" : editing ? "Änderung speichern" : "Kosten speichern"}
            </button>
          </div>
        </div>
  );
  return (
    <section className="ops-panel ops-costs">
      {periodPicker}{loadNotice}

      {/*
        ── THE DISCLOSURE, ABOVE THE FIGURES AND NOT BELOW THEM ──

        Whatever is unknown is said before anything is shown, because a
        reader who has already seen a Deckungsbeitrag has formed a view by
        the time a footnote arrives.
      */}
      {expensesOnly ? <ExpenseCostOverview rows={activeOverview} incomplete={s.isPartial}
        category={analysisCategory} onCategoryChange={setAnalysisCategory}/> : <>
      {s.isPartial && (
        <p className="ops-note ops-costs-partial" role="status">
          <strong>Unvollständig.</strong>{" "}
          {s.completeness.ordersTotal === 0
            ? "In diesem Zeitraum gibt es keine bezahlte Bestellung."
            : `Für ${s.completeness.ordersTotal - s.completeness.ordersWithDirectCost} von `
              + `${s.completeness.ordersTotal} bezahlten Bestellungen sind keine direkten Kosten erfasst.`}
          {s.completeness.missingCategories.length > 0 && (
            <>
              {" "}Nicht erfasst:{" "}
              {s.completeness.missingCategories.map(c => EXPENSE_CATEGORY_LABEL[c]).join(", ")}.
            </>
          )}
          {" "}Der Deckungsbeitrag ist daher eine Obergrenze, kein Ergebnis.
        </p>
      )}

      {/* ── UMSATZ UND KOSTEN ── */}
      <div className="ops-counts">
        {!expensesOnly&&<div className="ops-count ops-count-revenue">
          <span className="ops-count-label">Umsatz (brutto)</span>
          <span className="ops-count-value">{formatCents(s.revenue.grossCents)}</span>
        </div>}
        {!expensesOnly&&<div className="ops-count">
          <span className="ops-count-label">Rückerstattungen</span>
          <span className="ops-count-value">{formatCents(s.revenue.refundedCents)}</span>
        </div>}
        <div className="ops-count">
          <span className="ops-count-label">Direkte Kosten (brutto)</span>
          <span className="ops-count-value">
            {s.completeness.missingCategories.length===DIRECT_EXPENSE_CATEGORIES.length ? "nicht erfasst" : formatCents(s.directCostsTotalCents)}
            {s.isPartial && <i className="ops-costs-flag"> unvollständig</i>}
          </span>
        </div>
        {!expensesOnly&&<div className="ops-count">
          <span className="ops-count-label">
            Deckungsbeitrag{s.isPartial ? " (Obergrenze)" : ""}
          </span>
          <span className="ops-count-value">{formatCents(s.contributionMarginCents)}</span>
        </div>}
        <div className="ops-count">
          <span className="ops-count-label">Allgemeine Kosten / Spesen (brutto)</span>
          <span className="ops-count-value">{s.generalExpensesCents===0 ? "nicht erfasst" : formatCents(s.generalExpensesCents)}</span>
        </div>
        {!expensesOnly&&<div className="ops-count">
          <span className="ops-count-label">Betriebsergebnis</span>
          {/*
            NULL IS RENDERED AS A WORD, NOT AS A ZERO. The server returns
            null whenever the direct costs are incomplete, and an
            operating result is the single figure a reader would trust
            most - so it is the one that must never be invented.
          */}
          <span className="ops-count-value">
            {s.operatingResultCents === null
              ? <i className="ops-costs-unknown">unbekannt</i>
              : formatCents(s.operatingResultCents)}
          </span>
        </div>}
        {/*
          INPUT VAT, WITH ITS COVERAGE ATTACHED.

          Never presented as "the period's Vorsteuer": it is the sum of
          the rows that carry a figure, and the count says how many those
          were. A full USt-Übersicht is not built here.
        */}
        <div className="ops-count">
          <span className="ops-count-label">Vorsteuer (erfasst)</span>
          <span className="ops-count-value">
            {s.expenseVat.rowsWithVat === 0
              ? <i className="ops-costs-unknown">{VAT_UNKNOWN}</i>
              : <>
                  {formatCents(s.expenseVat.knownCents)}
                  {!s.expenseVat.complete && (
                    <i className="ops-costs-flag">
                      {` nur ${s.expenseVat.rowsWithVat} von ${s.expenseVat.rowsTotal} Positionen`}
                    </i>
                  )}
                </>}
          </span>
        </div>
        <div className="ops-count">
          <span className="ops-count-label">Davon offen</span>
          <span className="ops-count-value">
            {formatCents(s.openExpenses.cents)}
            <i className="ops-costs-flag">{` ${s.openExpenses.rows} Position(en)`}</i>
          </span>
        </div>
      </div>

      {/* ── AUFSCHLÜSSELUNG ── */}
      <table className="ops-table ops-costs-breakdown">
        <caption className="ops-count-label">Aufschlüsselung (brutto)</caption>
        <thead>
          <tr><th>Posten</th><th>Betrag</th><th>Status</th></tr>
        </thead>
        <tbody>
          {DIRECT_EXPENSE_CATEGORIES.map(c => {
            const missing = s.completeness.missingCategories.includes(c);
            return (
              <tr key={c}>
                <td data-label="Posten">{EXPENSE_CATEGORY_LABEL[c]}</td>
                <td data-label="Betrag">{missing ? "nicht erfasst" : formatCents(s.directCostsByCategory[c])}</td>
                <td data-label="Status">
                  {missing ? <i className="ops-costs-unknown">nicht erfasst</i> : "erfasst"}
                </td>
              </tr>
            );
          })}
          <tr>
            <td data-label="Posten">{EXPENSE_CATEGORY_LABEL.general}</td>
            <td data-label="Betrag">{formatCents(s.generalExpensesCents)}</td>
            <td data-label="Status">
              {s.generalExpensesCents === 0 ? <i className="ops-costs-unknown">nichts erfasst</i> : "erfasst"}
            </td>
          </tr>
        </tbody>
      </table>

      {/* ── KANÄLE ── */}
      {initialFilter==='missing'&&<MissingExpenseOrders onSelect={id=>{resetForm();setFCostCategory('matcha_cogs');setFOrderId(id);setFormOpen(true);}}/>}
      <table className="ops-table ops-costs-channels">
        <caption className="ops-count-label">Kosten nach Kanal (brutto)</caption>
        <thead>
          <tr><th>Geschäftsbereich</th><th>Direkt</th><th>Allgemein</th><th>Summe</th></tr>
        </thead>
        <tbody>
          {EXPENSE_CHANNELS.map(ch => (
            <tr key={ch}>
              <td data-label="Kanal">{EXPENSE_CHANNEL_LABEL[ch]}</td>
              <td data-label="Direkt">{expenses.some(e=>!e.cancelled&&e.channel===ch&&e.category!=='general')?formatCents(s.byChannel[ch].directCents):'nicht erfasst'}</td>
              <td data-label="Allgemein">{expenses.some(e=>!e.cancelled&&e.channel===ch&&e.category==='general')?formatCents(s.byChannel[ch].generalCents):'nicht erfasst'}</td>
              <td data-label="Summe">{expenses.some(e=>!e.cancelled&&e.channel===ch)?formatCents(s.byChannel[ch].totalCents):'nicht erfasst'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {/*
        THE HONEST ASYMMETRY, SAID OUT LOUD. orders.customer_type knows
        only private and business, so Event has costs and no revenue side
        to pair them with. Pretending otherwise would be the dishonest
        half of a channel P&L.
      */}
      {!expensesOnly&&<p className="ops-note">
        Umsatz wird nur nach B2C und B2B unterschieden – eine Bestellung kennt keinen
        {" "}Event-Kanal. Für Event und Allgemein zeigt diese Tabelle deshalb nur Kosten.
      </p>}

      {/* ── UMSATZDETAIL, inkl. der Zeile die KEIN Kostenposten ist ── */}
      {!expensesOnly&&<table className="ops-table ops-costs-revenue">
        <caption className="ops-count-label">Umsatz im Detail</caption>
        <tbody>
          <tr><td data-label="Posten">Bezahlte Bestellungen</td>
              <td data-label="Wert">{s.revenue.orderCount}</td></tr>
          <tr><td data-label="Posten">Umsatz netto</td>
              <td data-label="Wert">{formatCents(s.revenue.netCents)}</td></tr>
          <tr><td data-label="Posten">Enthaltene Umsatzsteuer</td>
              <td data-label="Wert">{formatCents(s.revenue.taxCents)}</td></tr>
          <tr><td data-label="Posten">Rabatte</td>
              <td data-label="Wert">{formatCents(s.revenue.discountCents)}</td></tr>
          {/*
            THIS ROW IS REVENUE. It is what the customer paid for shipping
            and it is already inside the gross figure above. The carrier's
            invoice is a different number and lives in the cost table.
          */}
          <tr><td data-label="Posten">Versand (vom Kunden bezahlt – Umsatz)</td>
              <td data-label="Wert">{formatCents(s.revenue.customerPaidShippingCents)}</td></tr>
          <tr><td data-label="Posten">B2C Umsatz brutto</td>
              <td data-label="Wert">{formatCents(s.b2c.grossCents)} ({s.b2c.orderCount})</td></tr>
          <tr><td data-label="Posten">B2B Umsatz brutto</td>
              <td data-label="Wert">{formatCents(s.b2b.grossCents)} ({s.b2b.orderCount})</td></tr>
        </tbody>
      </table>}

      </>}
      {/* ── KOSTEN ERFASSEN ── */}
      <div className="ops-controls">
        <button type="button" className="ops-refresh"
          disabled={saving} onClick={() => { resetForm();setReceiptPickerOpen(false);setFormOpen(o => !o); }}>
          {formOpen ? "Abbrechen" : "Kosten erfassen"}
        </button>
        <button type="button" className="ops-refresh"
          disabled={Boolean(periodError)} onClick={() => void load(periodFrom, periodTo)}>
          Neu laden
        </button>
      </div>

      {formOpen && !editing && <details onToggle={event=>setReceiptPickerOpen(event.currentTarget.open)}>
        <summary>Vorhandene Rechnung zuordnen</summary>
        {receiptPickerOpen && <AdminExpenseReceiptAssignment onAssigned={()=>{
          onExpensesChanged?.();
          void load(periodFrom, periodTo);
        }}/>}
      </details>}

      {!formOpen&&!editing&&formError&&<p className="ops-error" role="alert">{formError}</p>}
      {formOpen && expenseForm}

      {/* ── DAS KOSTENBUCH ── */}
      <section className="ops-expense-list" id="finance-expense-list" tabIndex={-1} aria-label="Ausgabenliste">
      <div className="ops-filter-row">
        <label>Bestand
          <select value={expenseScope} disabled={saving} onChange={event=>{
            resetListControls();setStatusFilter('all');setExpenseScope(event.target.value as typeof expenseScope);
          }}>
            <option value="active">Aktive Ausgaben</option>
            <option value="cancelled">Stornierte Ausgaben</option>
            <option value="all">Alle Ausgaben</option>
          </select>
        </label>
        <label>Rechnung, Beschreibung oder Lieferant suchen
          <input type="search" value={search} onChange={event=>{resetListControls();setSearch(event.target.value);}} disabled={saving}/>
        </label>
        <label>Geschäftsbereich<select value={areaFilter} onChange={event=>{resetListControls();setAreaFilter(event.target.value);}}>
          <option value="all">Alle Bereiche</option>{Object.entries(BUSINESS_AREAS).map(([key,title])=><option key={key} value={key}>{title}</option>)}
        </select></label>
        <label>Kostenkategorie<select value={costFilter} onChange={event=>{resetListControls();setCostFilter(event.target.value);}}>
          <option value="all">Alle Kategorien</option>{Object.entries(COST_CATEGORIES).map(([key,title])=><option key={key} value={key}>{title}</option>)}
        </select></label>
        <label>
          Zahlungsstatus
          <select value={statusFilter}
            disabled={saving||expenseScope==='cancelled'} onChange={e => {resetListControls();setStatusFilter(e.target.value as StatusFilter);}}>
            <option value="all">Alle</option>
            {EXPENSE_PAYMENT_STATUSES.map(st => (
              <option key={st} value={st}>{EXPENSE_PAYMENT_STATUS_LABEL[st]}</option>
            ))}
          </select>
        </label>
        <button type="button" className="ops-refresh" onClick={exportExpenses}>CSV exportieren</button>
        <span className="ops-refresh-at">
          {visible.length} gefiltert · {scopedExpenses.length} insgesamt
        </span>
      </div>

      <div className="ops-controls ops-expense-bulk">
        <span>{selectedIds.length} ausgewählt (max. 50)</span>
        <label>Zahlungsstatus für Auswahl
          <select value={bulkStatus} disabled={saving} onChange={event=>setBulkStatus(event.target.value as ExpensePaymentStatus)}>
            {EXPENSE_PAYMENT_STATUSES.map(status=><option key={status} value={status}>{EXPENSE_PAYMENT_STATUS_LABEL[status]}</option>)}
          </select>
        </label>
        <button type="button" disabled={!selectedIds.length||saving||!currentPeriodReady} onClick={()=>void applyPaymentStatus()}>
          Status ändern
        </button>
      </div>
      {bulkNotice&&<p role={bulkNotice.error?'alert':'status'}>{bulkNotice.message}</p>}
      <table className="ops-table ops-costs-ledger">
        <caption className="ops-count-label">Erfasste Kosten im Zeitraum</caption>
        <thead>
          <tr>
            <th>Auswahl</th><th>Datum</th><th>Kostenkategorie</th><th>Geschäftsbereich</th><th>Beschreibung</th>
            <th>Bestellung</th><th>Brutto</th><th>Vorsteuer</th><th>Netto</th>
            <th>Status</th><th></th>
          </tr>
        </thead>
        <tbody>
          {visible.length === 0 ? (
            <tr><td colSpan={11} className="ops-empty">
              {expenses.length === 0
                ? "Für diesen Zeitraum ist noch keine Kostenposition erfasst."
                : "Keine Position passt zu diesem Filter."}
            </td></tr>
          ) : pageRows.map(row => {
            const net = expenseNetCents(row);
            return (
              <Fragment key={row.id}>
              <tr>
                <td data-label="Auswahl">{!row.cancelled&&<input type="checkbox" aria-label={'Ausgabe auswählen: '+row.description}
                  checked={selectedIds.includes(row.id)} disabled={saving||!currentPeriodReady||!eligible(row)||(!selectedIds.includes(row.id)&&selectedIds.length>=50)}
                  onChange={event=>{const select=event.target.checked;setChecked(ids=>select?[...ids,row.id]:ids.filter(id=>id!==row.id));}}/>}</td>
                <td data-label="Datum">{fmtDate(row.occurredOn)}</td>
                <td data-label="Kategorie">{categoryLabel(row.costCategory,row.category)}</td>
                {/*
                  THE STORED CHANNEL, which for a direct cost is the one
                  the server derived - not anything this screen chose.
                */}
                <td data-label="Geschäftsbereich">{areaLabel(row.businessArea,row.channel)}</td>
                <td data-label="Beschreibung">
                  {row.description}
                  {row.vendor && <span className="ops-costs-vendor"> · {row.vendor}</span>}
                </td>
                {/*
                  THE ORDER IS SHOWN SHORTENED. The admin needs to recognise
                  which order a cost belongs to, not to read a uuid aloud.
                */}
                <td data-label="Bestellung">
                  {row.orderId ? <code>{row.orderId.slice(0, 8)}</code> : "—"}
                </td>
                <td data-label="Brutto">{formatCents(row.grossCents, row.currency)}</td>
                {/* NEVER 0 € FOR AN UNKNOWN. */}
                <td data-label="Vorsteuer">
                  {row.vatCents === null
                    ? <i className="ops-costs-unknown">{VAT_UNKNOWN}</i>
                    : formatCents(row.vatCents, row.currency)}
                </td>
                <td data-label="Netto">
                  {net === null
                    ? <i className="ops-costs-unknown">—</i>
                    : formatCents(net, row.currency)}
                </td>
                <td data-label="Status">
                  {row.cancelled?<><strong>Storniert</strong>{row.cancelledAt&&<small>{new Date(row.cancelledAt).toLocaleDateString('de-DE',{timeZone:'Europe/Berlin'})}</small>}</>
                    : EXPENSE_PAYMENT_STATUS_LABEL[row.paymentStatus] ?? row.paymentStatus}
                </td>
                <td data-label="">{!row.cancelled&&<>
                  <button type="button" className="ops-refresh"
                    onClick={() => openEdit(row)} aria-expanded={editing?.id===row.id} disabled={saving||!currentPeriodReady||row.cancelled||editing?.id===row.id}>Ändern</button>
                  <button type="button" className="ops-refresh"
                    onClick={() => void cancelExpense(row)} disabled={saving||!currentPeriodReady||row.category==="payment_fee"}>Stornieren</button>
                </>}
                </td>
              </tr>
              {!row.cancelled&&editing?.id===row.id&&<tr className="ops-expense-edit-row"><td colSpan={11}>{expenseForm}</td></tr>}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      <nav className="portal-pagination" aria-label="Ausgabenseiten">
        <button type="button" disabled={currentPage<=1||saving} onClick={()=>setPage(currentPage-1)}>Zurück</button>
        <span>Seite {currentPage} von {pageCount}</span>
        <button type="button" disabled={currentPage>=pageCount||saving} onClick={()=>setPage(currentPage+1)}>Weiter</button>
      </nav>
      {editing&&!pageRows.some(row=>row.id===editing.id)&&<p>Die Ausgabe „{editing.description}“ wird auf dieser Seite nicht angezeigt. <button type="button" onClick={resetForm}>Bearbeitung abbrechen</button></p>}
      </section>

      <p className="ops-note">
        Beträge sind Bruttobeträge vom Belegdokument. Netto wird nur angezeigt, wenn die
        {" "}Vorsteuer erfasst ist – nie berechnet. Jede Änderung an einer Kostenposition wird
        {" "}im Aktivitätsprotokoll festgehalten: wer sie erfasst, korrigiert oder entfernt hat.
      </p>
    </section>
  );
}

function ExpenseCostOverview({rows,incomplete,category,onCategoryChange}:{
  rows:ExpenseRow[];incomplete:boolean;category:CostCategory|'all';onCategoryChange:(value:CostCategory|'all')=>void;
}){
  const filtered=rows.filter(row=>!row.cancelled&&(category==='all'||costCategory(row.costCategory,row.category)===category));
  const general=filtered.filter(row=>row.category==='general');
  const direct=filtered.filter(row=>row.category!=='general'&&row.category!=='payment_fee');
  const paymentFees=filtered.filter(row=>row.category==='payment_fee');
  const knownVat=filtered.filter(row=>row.vatCents!==null);
  const paid=filtered.filter(row=>row.paymentStatus==='paid');
  const open=filtered.filter(row=>row.paymentStatus==='open');
  const gross=(entries:ExpenseRow[])=>entries.reduce((sum,row)=>sum+row.grossCents,0);
  const show=(entries:ExpenseRow[])=>entries.length?formatCents(gross(entries)):'Keine Positionen';
  const categories=[...new Set(filtered.map(row=>categoryLabel(row.costCategory,row.category)))].map(title=>
    [title,filtered.filter(row=>categoryLabel(row.costCategory,row.category)===title)] as const);
  const byMonth=new Map<string,ExpenseRow[]>();
  for(const row of filtered){
    const month=row.occurredOn.slice(0,7);
    const entries=byMonth.get(month)??[];
    entries.push(row);
    byMonth.set(month,entries);
  }
  const monthLabel=new Intl.DateTimeFormat('de-DE',{month:'long',year:'numeric',timeZone:'UTC'});
  const summaryRows=(groups:ReadonlyArray<readonly [string,ExpenseRow[]]>)=>groups
    .filter(([,entries])=>entries.length>0).map(([name,entries])=><details key={name}>
      <summary><strong>{name}</strong><span>{entries.length} Positionen · {formatCents(gross(entries))}</span></summary>
      <ul>{entries.map(row=><li key={row.id}>
        <span>{fmtDate(row.occurredOn)} · {row.description}</span>
        <span>{formatCents(row.grossCents,row.currency)}</span>
      </li>)}</ul>
    </details>);
  return <section className="ops-expense-analysis" aria-label="Kostenübersicht">
    <div className="ops-filter-row">
      <h3>Kostenübersicht</h3>
      <a href="#finance-expense-list">Zur Ausgabenliste</a>
      <label>Kategorie in der Kostenübersicht
        <select value={category} onChange={event=>onCategoryChange(event.target.value as CostCategory|'all')}>
          <option value="all">Alle Kategorien</option>
          {Object.entries(COST_CATEGORIES).map(([key,title])=><option key={key} value={key}>{title}</option>)}
        </select>
      </label>
    </div>
    <p className="portal-note">Gespeicherte Beträge zur aktuellen Auswahl. Suche, Zeitraum, Kanal und Zahlungsstatus gelten auch hier.</p>
    <dl className="portal-metrics">
      <div><dt>Gesamtausgaben brutto</dt><dd>{show(filtered)}</dd></div>
      <div><dt>Als bezahlt erfasst</dt><dd>{show(paid)}</dd></div>
      <div><dt>Offene Ausgaben</dt><dd>{show(open)}</dd></div>
      <div><dt>Allgemeine Kosten</dt><dd>{show(general)}</dd></div>
      <div><dt>Direkte Kosten</dt><dd>{show(direct)}</dd></div>
      {paymentFees.length>0&&<div><dt>Manuell erfasste Zahlungsgebühren</dt><dd>{show(paymentFees)}</dd></div>}
      <div><dt>Erfasste Steuerbeträge</dt><dd>{knownVat.length?formatCents(knownVat.reduce((sum,row)=>sum+(row.vatCents??0),0)):'Unbekannt'}</dd></div>
    </dl>
    {incomplete&&<p className="portal-note">Die Kostenerfassung für den Zeitraum ist unvollständig. Die Summen zeigen ausschließlich erfasste Positionen.</p>}
    {knownVat.length<filtered.length&&<p className="portal-note">Bei {filtered.length-knownVat.length} Positionen fehlen Steuer- und damit auch Nettoangaben. Die Steuerangabe ist eine erfasste Teilsumme.</p>}
    {paid.length+open.length<filtered.length&&<p className="portal-note">Bei {filtered.length-paid.length-open.length} Positionen fehlt ein eindeutiger Zahlungsstatus.</p>}
    {filtered.length?<div className="ops-expense-analysis-groups">
      <section><h4>Nach Kostenkategorie</h4>{summaryRows(categories)}</section>
      <section><h4>Nach Monat</h4>{summaryRows([...byMonth.entries()].sort(([a],[b])=>b.localeCompare(a))
        .map(([month,entries])=>[monthLabel.format(new Date(month+'-01T00:00:00Z')),entries] as const))}</section>
    </div>:<p>Keine Ausgaben für diese Auswahl erfasst.</p>}
  </section>;
}
