begin;

create table public.manual_b2b_order_closures (
  order_id uuid primary key references public.orders(id) on delete restrict,
  operation_id uuid not null unique,
  refund_event_id uuid unique references public.financial_events(id) on delete restrict,
  retained_cents integer not null check (retained_cents>=0),
  actor uuid not null,
  reason text not null,
  closed_at timestamptz not null default now()
);
alter table public.manual_b2b_order_closures enable row level security;
revoke all on public.manual_b2b_order_closures from public, anon, authenticated, service_role;
create unique index manual_b2b_refund_reference on public.financial_events(lower(external_reference))
  where kind='refund' and external_reference like 'manual-b2b-refund:%';

create or replace function public.guard_manual_b2b_paid_cancellation() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if exists(select 1 from public.financial_events where order_id=old.id and kind='manual_b2b_payment')
    and not exists(select 1 from public.manual_b2b_order_closures where order_id=old.id)
  then raise exception 'manual_b2b_paid_cancellation_requires_reconciliation'; end if;
  return new;
end;
$$;

create function public.admin_close_paid_manual_b2b(p_actor uuid,p_order uuid,p_operation uuid,p_reason text,
  p_retained integer,p_refund integer,p_document uuid,p_reference text,p_refunded_on date)
returns uuid language plpgsql security definer set search_path='' as $$
declare sale public.orders; prior public.manual_b2b_order_closures; proof public.documents; event_id uuid;
  received bigint; delivered_gross bigint; delivered bigint; ordered bigint; refund_reference text;
begin
  if not exists(select 1 from public.admin_users where user_id=p_actor and is_active and role='owner')
  then raise exception 'manual_b2b_forbidden' using errcode='42501'; end if;
  perform public.require_creator_b2b_release_writes_v1();
  if p_order is null or p_operation is null or p_retained is null or p_refund is null or p_retained<0 or p_refund<0
    or length(coalesce(btrim(p_reason),'')) not between 3 and 250
  then raise exception 'manual_b2b_closure_invalid' using errcode='22023'; end if;
  select * into strict sale from public.orders where id=p_order for update;
  select * into prior from public.manual_b2b_order_closures where order_id=p_order;
  if found then
    if prior.operation_id=p_operation and prior.actor=p_actor and prior.retained_cents=p_retained and prior.reason=btrim(p_reason)
      and ((p_refund=0 and prior.refund_event_id is null) or exists(
        select 1 from public.financial_events e join public.document_links l
          on l.subject_type='financial_event' and l.subject_id=e.id and l.document_id=p_document
        where e.id=prior.refund_event_id and e.gross_cents=p_refund and e.occurred_on=p_refunded_on
          and e.external_reference='manual-b2b-refund:'||(sale.manual_b2b->>'payment')||':'||btrim(p_reference)))
    then return p_order; end if;
    raise exception 'manual_b2b_closure_conflict';
  end if;
  if sale.manual_b2b is null or sale.status<>'confirmed' or sale.cancelled_at is not null
    or exists(select 1 from public.financial_events where order_id=p_order and kind='refund')
  then raise exception 'manual_b2b_closure_order_invalid'; end if;
  select coalesce(sum(gross_cents),0) into received from public.financial_events
    where order_id=p_order and kind='manual_b2b_payment';
  select coalesce(sum(l.quantity),0),coalesce(sum(q.units),0),coalesce(sum(q.units*l.unit_price_gross_cents),0)
    into ordered,delivered,delivered_gross from public.order_items l
    left join lateral (select coalesce(sum(units),0) units from public.manual_b2b_deliveries where order_item_id=l.id) q on true
    where l.order_id=p_order;
  if received<=0 or ordered<=delivered or p_retained::bigint+p_refund<>received
    or p_retained<delivered_gross
    or p_retained>delivered_gross+(case when delivered>0 then sale.shipping_gross_cents else 0 end)
  then raise exception 'manual_b2b_closure_amount_mismatch' using errcode='22023'; end if;
  if p_refund>0 then
    if p_document is null or length(coalesce(btrim(p_reference),'')) not between 3 and 120
      or p_refunded_on is null or p_refunded_on>(now() at time zone 'Europe/Berlin')::date
      or p_refunded_on < (select max(occurred_on) from public.financial_events where order_id=p_order and kind='manual_b2b_payment')
    then raise exception 'manual_b2b_refund_evidence_invalid' using errcode='22023'; end if;
    select * into strict proof from public.documents where id=p_document for update;
    if proof.kind<>'b2b_document' or proof.archived_at is not null or proof.cleanup_operation_id is not null
      or proof.file_sha256 is null or proof.storage_path is null or proof.storage_path !~ ('^'||p_document::text||'/original[.](pdf|jpg|png)$')
      or not exists(select 1 from public.manual_b2b_order_evidence where document_id=p_document and order_id=p_order and purpose='refund')
      or not exists(select 1 from storage.buckets b join storage.objects o on o.bucket_id=b.id
        where b.id='gloa-finance-documents' and not b.public and o.name=proof.storage_path)
      or exists(select 1 from public.document_links where document_id=p_document and not (subject_type='order' and subject_id=p_order))
    then raise exception 'manual_b2b_refund_evidence_invalid'; end if;
    refund_reference:='manual-b2b-refund:'||(sale.manual_b2b->>'payment')||':'||btrim(p_reference);
    insert into public.financial_events(kind,direction,occurred_on,occurred_on_basis,gross_cents,currency,channel,
      order_id,external_reference,operation_id,note)
      values('refund','outflow',p_refunded_on,'event_date',p_refund,'EUR','b2b',p_order,refund_reference,p_operation,
        'Bestätigte externe B2B-Rückzahlung') returning id into event_id;
    insert into public.document_links(document_id,subject_type,subject_id) values(p_document,'financial_event',event_id);
  elsif p_document is not null or p_reference is not null or p_refunded_on is not null then
    raise exception 'manual_b2b_closure_invalid' using errcode='22023';
  end if;
  insert into public.manual_b2b_order_closures(order_id,operation_id,refund_event_id,retained_cents,actor,reason)
    values(p_order,p_operation,event_id,p_retained,p_actor,btrim(p_reason));
  update public.orders set status='cancelled',cancelled_at=now() where id=p_order;
  perform public.record_admin_activity(p_actor,'orders','manual_b2b_paid_order_closed','order',p_order::text,
    'B2B-Auftrag abgeglichen und beendet',p_operation,jsonb_build_object('reason',btrim(p_reason),'retained',p_retained,'refundEvent',event_id));
  return p_order;
end;
$$;

revoke all on function public.admin_close_paid_manual_b2b(uuid,uuid,uuid,text,integer,integer,uuid,text,date)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_close_paid_manual_b2b(uuid,uuid,uuid,text,integer,integer,uuid,text,date)
  to service_role;

commit;
