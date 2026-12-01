import {readPortalPages} from '../../../../lib/adminPortalRead.ts';
import {readManualB2bOrderStates} from "../../../../lib/manualB2bOrderState.ts";
import {getOrderShippingDue} from '../../../../lib/shippingDue';
import { getSupabaseAdmin } from "../../../../lib/supabaseAdmin";
import { requireAdminIdentity } from "../../../../lib/adminActionRoute.ts";
import {
  ITEM_LINES_PER_ORDER_CAP,
  ORDER_ITEM_SUMMARY_COLUMNS,
  ORDER_LIST_COLUMNS,
  REVENUE_ROW_CAP,
  berlinDayStartIso,
  groupOrderItems,
  ordersPageRange,
  resolveOrdersQuery,
} from "../../../../lib/adminOrdersQuery.ts";

/**
 * THE ORDER LIST, FOR THE OPERATOR AND NOBODY ELSE.
 *
 * Same shape as /api/admin/waitlist, deliberately: POST only, the
 * session check before anything else, the query resolved by a pure leaf
 * that allowlists every filter, and not one write anywhere in the file.
 *
 * ── WHY THIS ROUTE EXISTS AT ALL ──────────────────────────────
 *
 * orders and order_items are readable from the browser only under RLS,
 * and RLS says "your own rows". That is exactly right for a customer
 * and useless for an operator, who needs everybody's. The only other
 * way to read them all is the service role, which must never reach a
 * browser - so the read happens here, behind the admin session, and the
 * browser receives rows rather than a key.
 *
 * ── READ ONLY, AND STRUCTURALLY SO ────────────────────────────
 *
 * Paket 4A.1 is a read-only operations view. Refunds, cancellations,
 * shipping and tracking stay where they already are - behind the bearer
 * secrets in /api/internal/orders/* - so this screen cannot become a
 * second way to move money or state. There is no .insert, .update,
 * .upsert, .delete or .rpc in this file, and a test asserts that.
 *
 * ── WHAT IT SENDS ─────────────────────────────────────────────
 *
 * One page of rows plus the counts the overview needs. The list columns
 * are narrower than the detail's on purpose: the address snapshots and
 * the Stripe identifiers are personal data and payment identifiers that
 * a table of 25 rows has no use for, so they are fetched only when a
 * single order is actually opened.
 *
 * ── WHAT WAS ORDERED, WITHOUT OPENING ANYTHING ────────────────
 *
 * The operator should not have to open 25 orders to see that they are
 * all the same 30 g tin, so the page carries a compact item summary per
 * order. It costs exactly ONE more request: the page's ids go into a
 * single .in("order_id", ids) read of four columns, and the grouping
 * happens here. There is no request per row on either side of the wire.
 *
 * Those four columns are also the narrowest set that can answer the
 * question - no prices, no SKUs, no metadata - so the list still moves
 * less about each order than the detail does.
 */

const MAX_BODY_BYTES = 2000;

// The 401 now comes from the shared gate, so every admin route answers
// an absent or unusable session with exactly the same body.

export async function POST(request: Request): Promise<Response> {
  // READ. Session, an active admin_users row, and a role that may read.
  const gate = await requireAdminIdentity(request, "read");
  if (!gate.ok) return gate.response;

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    console.error("Admin orders: supabase admin client is not configured.");
    return Response.json({ error: "Nicht verfügbar." }, { status: 503 });
  }

  let body: unknown = {};
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return Response.json({ error: "Ungültige Anfrage." }, { status: 400 });
    if (raw) body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Ungültige Anfrage." }, { status: 400 });
  }

  const rawPortal=(body??{}) as Record<string,unknown>;
  const portalDue=['due_today','overdue','upcoming','no_dispatch_target_configured','shipped'].includes(String(rawPortal.portalDue))?String(rawPortal.portalDue):'';
  const query = resolveOrdersQuery(body);
  const { from, to } = ordersPageRange(query);

  // ── The page itself ────────────────────────────────────────────────
  const refundFilter=['refund_pending','partially_refunded','refunded'].includes(String(rawPortal.refund));
  const useEffectiveStatus=query.payment!=="all"||query.fulfillment!=="all"||refundFilter;
  let rows = supabase.from(useEffectiveStatus?"admin_sales_order_status":"orders").select(ORDER_LIST_COLUMNS+",manual_b2b", { count: "exact" });
  if (query.status !== "all") rows = rows.eq("status", query.status);
  if (query.payment !== "all") rows = rows.eq("sales_payment_status", query.payment);
  if (query.fulfillment !== "all") rows = rows.eq("sales_fulfillment_status", query.fulfillment);
  if (query.fulfillment === "unfulfilled" && !query.search) rows = rows.eq("historical_payment_unverified", false);
  if (query.search && /^[0-9a-f-]{36}$/i.test(query.search)) rows = rows.eq("id", query.search);
  else if (query.search) {
    // Search the stored order number, customer name, company and email.
    //
    // Name and email are read out of customer_snapshot rather than a
    // customers join, because the snapshot is what the order was placed
    // with and it does not move when a customer later edits their
    // profile. Every one of the 458 production rows carries exactly
    // {email, name} - no first_name/last_name variant exists in the
    // table - so ->>name is the whole name, not half of it.
    //
    // Every character PostgREST's or= grammar would read as syntax is
    // already gone (normalizeOrderSearch), so this interpolation can
    // only ever carry a literal.
    rows = rows.or(
      `order_number.ilike.%${query.search}%,` +
      `customer_snapshot->>email.ilike.%${query.search}%,` +
      `customer_snapshot->>name.ilike.%${query.search}%,` +
      `customer_snapshot->>company.ilike.%${query.search}%`
    );
  }

  if(rawPortal.channel==='b2b') rows=rows.eq('customer_type','business');
  if(rawPortal.channel==='b2c') rows=rows.eq('customer_type','private');
  if(typeof rawPortal.dateFrom==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(rawPortal.dateFrom))rows=rows.gte('created_at',rawPortal.dateFrom+'T00:00:00Z');
  if(typeof rawPortal.dateTo==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(rawPortal.dateTo))rows=rows.lte('created_at',rawPortal.dateTo+'T23:59:59Z');
  if(refundFilter)rows=rows.eq('sales_payment_status',rawPortal.refund);
  let matchingDueIds:string[]|null=null;
  if(portalDue){
    const candidates=await readPortalPages(supabase,'orders',q=>portalDue==='shipped'?q.not('shipped_at','is',null):q.is('shipped_at',null).neq('status','cancelled').eq('historical_payment_unverified',false));
    matchingDueIds=[];
    for(let i=0;i<candidates.length;i+=10){
      const results=await Promise.all(candidates.slice(i,i+10).map(async candidate=>({id:String(candidate.id),due:await getOrderShippingDue(String(candidate.id))})));
      if(results.some(result=>!result.due))return Response.json({error:'Versandstatus konnte nicht vollständig geprüft werden.'},{status:503});
      matchingDueIds.push(...results.filter(result=>result.due?.state===portalDue).map(result=>result.id));
    }
    rows=rows.in('id',matchingDueIds.length?matchingDueIds:['00000000-0000-0000-0000-000000000000']);
  }
  if(['annual','subscription','one_time'].includes(String(rawPortal.orderType))){
    const attempts=await readPortalPages(supabase,'checkout_attempts',q=>rawPortal.orderType==='annual'?q.not('annual_plan_id','is',null):rawPortal.orderType==='subscription'?q.not('subscription_id','is',null):q.is('annual_plan_id',null).is('subscription_id',null));
    rows=rows.in('checkout_attempt_id',attempts.length?attempts.map(attempt=>attempt.id):['00000000-0000-0000-0000-000000000000']);
  }

  // ── THE INDEPENDENT READS ALL LEAVE AT ONCE ────────────────────────
  //
  // This route made four SEQUENTIAL round trips: the page, then its
  // items, then the counters, then today's revenue. Only the second one
  // needs anything from the first - it filters on the ids the page just
  // returned - and the other two were simply waiting their turn.
  //
  // That wait is not free here. Measured: the deployment's functions run
  // in iad1 and the database is in eu-central-1, so ONE Supabase round
  // trip costs ~350-400ms from the running function (production
  // /impressum 158ms with no read against /shop/matcha 558ms with one).
  // Four waves of that is most of the time the operator spends waiting.
  //
  // Promise.resolve() rather than a bare assignment on purpose: a
  // PostgREST builder is lazy and does not issue anything until it is
  // awaited, so assigning it to a name would have kept the sequence
  // exactly as it was. Adopting it starts the request now.
  //
  // Nothing is cached and nothing is reused across requests: these are
  // the same queries that ran before, issued in the same handler, for
  // the same session - they simply overlap. The data is exactly as
  // fresh as it was.
  const listPromise = Promise.resolve(
    rows.order("created_at", { ascending: false }).range(from, to)
  );

  const dayStart = berlinDayStartIso(Date.now());
  const head = () => supabase.from("orders").select("id", { count: "exact", head: true });

  /** A count, or null when the read failed - never a silent zero. */
  async function countOf(
    q: PromiseLike<{ count: number | null; error: { message: string } | null }>,
    label: string
  ): Promise<number | null> {
    const { count: n, error: e } = await q;
    if (e) {
      console.error(`Admin orders: ${label} count failed:`, e.message);
      return null;
    }
    return n ?? 0;
  }

  const countsPromise = Promise.all([
    countOf(head(), "total"),
    countOf(head().gte("created_at", dayStart), "today"),
    countOf(head().eq("payment_status", "paid").eq("historical_payment_unverified",false), "paid"),
    countOf(head().eq("fulfillment_status", "unfulfilled").eq("historical_payment_unverified",false), "open fulfillment"),
    countOf(head().eq("status", "cancelled"), "cancelled"),
    countOf(head().gt("refunded_total_cents", 0), "refunded"),
    // THE ONE COUNTER THAT IS A QUEUE, and the same two columns
    // hasOpenCancellationRequest() reads: a request exists and nobody
    // has answered it. No new column, no new table, no RPC - the
    // seventh head:true count alongside the six that were already
    // leaving together.
    countOf(
      head().not("cancellation_requested_at", "is", null).is("cancellation_request_resolution", null),
      "open cancellation requests"
    ),
  ]);

  // Revenue today. Summed over the rows because PostgREST cannot sum and
  // this package adds no database function. Only today's rows are read,
  // capped, and the cap is reported rather than hidden: a number that is
  // quietly short is worse than one that says it is.
  const revenuePromise = Promise.resolve(
    supabase
      .from("orders")
      .select("total_gross_cents,payment_status")
      .eq("historical_payment_unverified",false)
      .gte("created_at", dayStart)
      .limit(REVENUE_ROW_CAP)
  );

  const { data, count, error } = await listPromise;

  if (error) {
    console.error("Admin orders: list read failed:", error.message);
    return Response.json({ error: "Die Bestellungen konnten nicht geladen werden." }, { status: 502 });
  }

  // ── What each order on this page contains ──────────────────────────
  //
  // ONE request for the whole page, filtered to the ids we just read.
  // The ids come from our own rows, never from the client, so nothing
  // client-controlled reaches this filter at all.
  //
  // count:"exact" is what makes the cap honest: if PostgREST holds back
  // rows - our limit or its own max-rows - the exact count exceeds what
  // arrived and itemsCapped says so, instead of the page quietly showing
  // an order as smaller than it is.
  const pageRows = (data as unknown as ({ id?: string; manual_b2b?: unknown })[] | null) ?? [];
  const pageIds = pageRows.map(r => r.id).filter((id): id is string => typeof id === "string");

  let itemSummaries: Record<string, unknown> = {};
  let itemsCapped = false;
  if (pageIds.length > 0) {
    const itemLimit = pageIds.length * ITEM_LINES_PER_ORDER_CAP;
    const { data: itemRows, count: itemCount, error: itemError } = await supabase
      .from("order_items")
      .select(ORDER_ITEM_SUMMARY_COLUMNS, { count: "exact" })
      .in("order_id", pageIds)
      .limit(itemLimit);

    if (itemError) {
      // Not fatal: the list is still readable without the content
      // column, and an empty summary renders as a dash. Failing the
      // whole page because one extra read failed would be worse.
      console.error("Admin orders: item summary read failed:", itemError.message);
      itemsCapped = true;
    } else {
      const received = (itemRows as { order_id?: string | null }[] | null) ?? [];
      itemsCapped = typeof itemCount === "number" && itemCount > received.length;
      itemSummaries = groupOrderItems(received);
    }
  }

  // ── The counters, as counts rather than rows ───────────────────────
  //
  // head:true asks PostgREST for the number and no payload at all, so
  // the overview costs six tiny requests instead of 458 rows. They were
  // already issued above, alongside the page itself, and are collected
  // here.
  const [total, today, paid, openFulfillment, cancelled, refunded, openCancellations] =
    await countsPromise;

  const { data: todayRows, error: revenueError } = await revenuePromise;

  let revenueTodayCents: number | null = null;
  let revenueCapped = false;
  if (revenueError) {
    console.error("Admin orders: revenue read failed:", revenueError.message);
  } else {
    const list = (todayRows ?? []) as { total_gross_cents: number | null; payment_status: string }[];
    revenueCapped = list.length >= REVENUE_ROW_CAP;
    revenueTodayCents = list
      .filter(r => r.payment_status === "paid" || r.payment_status === "partially_refunded")
      .reduce((sum, r) => sum + (typeof r.total_gross_cents === "number" ? r.total_gross_cents : 0), 0);
  }

  const orderTypes:Record<string,string>={};
  const ids=pageRows.map(row=>row.id).filter((id):id is string=>typeof id==='string');
  if(ids.length){
    const context=await supabase.from('orders').select('id,checkout_attempts(annual_plan_id,subscription_id)').in('id',ids);
    if(!context.error)for(const value of (context.data??[]) as unknown as {id:string;checkout_attempts:{annual_plan_id?:string;subscription_id?:string}|null}[]){
      const attempt=value.checkout_attempts;
      orderTypes[value.id]=attempt?(attempt.annual_plan_id?'Jahreslieferung':attempt.subscription_id?'Abo-Lieferung':'Einmalkauf'):'nicht erfasst';
    }
  }
  const shippingDue:Record<string,unknown>={};
  const manualStates = await readManualB2bOrderStates(supabase,pageRows.flatMap(row=>row.manual_b2b&&row.id?[row.id]:[]))
    .catch(()=>null);
  await Promise.all(pageRows.map(async row=>{
    if(typeof row.id==='string'&&!row.manual_b2b){
      try{shippingDue[row.id]=await getOrderShippingDue(row.id);}catch{shippingDue[row.id]=null;}
    }
  }));
  return Response.json(
    {
      shippingDue, orderTypes,
      rows: pageRows.map(({manual_b2b,...row})=>({...row,manualB2b:Boolean(manual_b2b),
        manualState:row.id?manualStates?.get(row.id)??null:null})),
      itemSummaries,
      itemsCapped,
      page: query.page,
      pageSize: query.pageSize,
      total: count ?? 0,
      status: query.status,
      payment: query.payment,
      fulfillment: query.fulfillment,
      search: query.search,
      summary: {
        total, today, paid, openFulfillment, cancelled, refunded, openCancellations,
        revenueTodayCents, revenueCapped,
        dayStartIso: dayStart,
      },
      fetchedAt: new Date().toISOString(),
      signedInAs: gate.identity.email,
    },
    { status: 200 }
  );
}
