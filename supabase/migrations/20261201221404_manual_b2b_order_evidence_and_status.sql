begin;

create table public.manual_b2b_order_evidence (
  document_id uuid primary key references public.documents(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete restrict,
  purpose text not null check (purpose in ('invoice','payment','delivery','refund'))
);
create index manual_b2b_evidence_order on public.manual_b2b_order_evidence(order_id);
alter table public.manual_b2b_order_evidence enable row level security;
revoke all on public.manual_b2b_order_evidence from public, anon, authenticated, service_role;
grant select on public.manual_b2b_order_evidence to service_role;

create function public.admin_create_manual_b2b_evidence(p_actor uuid,p_order uuid,p_purpose text,p_document jsonb)
returns uuid language plpgsql security definer set search_path='' as $$
declare document_id uuid;
begin
  if not exists(select 1 from public.admin_users where user_id=p_actor and is_active and role='owner')
  then raise exception 'manual_b2b_forbidden' using errcode='42501'; end if;
  perform public.require_creator_b2b_release_writes_v1();
  perform 1 from public.orders where id=p_order and manual_b2b is not null for update;
  if not found or p_purpose is null or p_purpose not in ('invoice','payment','delivery','refund')
    or nullif(p_document->>'storage_path','') is null
    or (p_purpose='invoice' and (nullif(btrim(p_document->>'invoice_number'),'') is null
      or nullif(btrim(p_document->>'issuer'),'') is null or nullif(p_document->>'issued_on','') is null))
  then raise exception 'manual_b2b_evidence_invalid' using errcode='22023'; end if;
  document_id:=public.admin_accounting_document_v1(p_actor,'create',p_document||
    jsonb_build_object('kind',case when p_purpose='invoice' then 'gloa_invoice' else 'b2b_document' end));
  perform public.admin_accounting_document_v1(p_actor,'link',
    jsonb_build_object('id',document_id,'entity_type','order','entity_id',p_order));
  insert into public.manual_b2b_order_evidence values(document_id,p_order,p_purpose);
  return document_id;
end;
$$;

-- Preserve existing untyped evidence, but enforce the stated purpose for new uploads.
create function public.guard_manual_b2b_evidence_purpose() returns trigger
language plpgsql security definer set search_path='' as $$
declare proof uuid; sale uuid; expected text; classified public.manual_b2b_order_evidence;
begin
  if tg_table_name='manual_b2b_deliveries' then
    proof:=new.proof_id; sale:=new.order_id; expected:='delivery';
  else
    if new.subject_type<>'financial_event' then return new; end if;
    select order_id into sale from public.financial_events where id=new.subject_id and kind='manual_b2b_payment';
    if not found then return new; end if;
    proof:=new.document_id; expected:='payment';
  end if;
  select * into classified from public.manual_b2b_order_evidence where document_id=proof;
  if (found and (classified.order_id<>sale or classified.purpose<>expected))
     or exists(select 1 from public.documents where id=proof and archived_at is not null)
  then raise exception 'manual_b2b_evidence_wrong_purpose'; end if;
  return new;
end;
$$;

create trigger manual_b2b_payment_evidence_purpose before insert or update on public.document_links
  for each row when (new.subject_type='financial_event') execute function public.guard_manual_b2b_evidence_purpose();
create trigger manual_b2b_delivery_evidence_purpose before insert or update of proof_id on public.manual_b2b_deliveries
  for each row execute function public.guard_manual_b2b_evidence_purpose();

create function public.read_manual_b2b_order_state(p_ids uuid[])
returns table(order_id uuid, received_cents bigint, refunded_cents bigint, ordered_units bigint,
  reserved_units bigint, delivered_units bigint, method text)
language sql stable security definer set search_path='' as $$
  select sale.id,coalesce(money.received,0),coalesce(money.refunded,0),
    coalesce(lines.units,0),coalesce(lines.held,0),coalesce(delivery.units,0),sale.manual_b2b->>'delivery'
  from public.orders sale
  cross join lateral (
    select sum(e.gross_cents) filter (where e.kind='manual_b2b_payment') received,
      sum(e.gross_cents) filter (where e.kind='refund') refunded
    from public.financial_events e where e.order_id=sale.id and e.kind in ('manual_b2b_payment','refund')
  ) money
  cross join lateral (
    select sum(l.quantity) units,sum(h.remaining_units) held from public.order_items l
    left join public.manual_b2b_stock_holds h on h.order_item_id=l.id
    where l.order_id=sale.id
  ) lines
  cross join lateral (
    select sum(d.units) units from public.manual_b2b_deliveries d where d.order_id=sale.id
  ) delivery
  where sale.id=any(p_ids) and sale.manual_b2b is not null
$$;

revoke all on function public.admin_create_manual_b2b_evidence(uuid,uuid,text,jsonb),
  public.guard_manual_b2b_evidence_purpose(), public.read_manual_b2b_order_state(uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.admin_create_manual_b2b_evidence(uuid,uuid,text,jsonb),
  public.read_manual_b2b_order_state(uuid[]) to service_role;

create view public.admin_sales_order_status with (security_invoker=true) as
  select sale.*,
    case when sale.manual_b2b is null then sale.payment_status
      when s.refunded_cents>0 and s.refunded_cents=s.received_cents then 'refunded'
      when s.refunded_cents>0 then 'partially_refunded'
      when s.received_cents>=sale.total_gross_cents then 'paid'
      else 'pending' end as sales_payment_status,
    case when sale.manual_b2b is null then sale.fulfillment_status
      when sale.status='cancelled' then 'cancelled'
      when s.delivered_units=0 then 'unfulfilled'
      when s.delivered_units<s.ordered_units then 'processing'
      when s.method='carrier' then 'shipped'
      else 'delivered' end as sales_fulfillment_status
  from public.orders sale
  left join lateral public.read_manual_b2b_order_state(
    case when sale.manual_b2b is null then array[]::uuid[] else array[sale.id] end
  ) s on sale.manual_b2b is not null;
revoke all on public.admin_sales_order_status from public, anon, authenticated, service_role;
grant select on public.admin_sales_order_status to service_role;

commit;
