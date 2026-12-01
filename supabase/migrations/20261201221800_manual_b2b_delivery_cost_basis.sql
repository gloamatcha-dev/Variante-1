begin;


alter table public.business_expenses add column manual_b2b_delivery_id uuid
  references public.manual_b2b_deliveries(id) on delete restrict;
alter table public.business_expenses add constraint manual_b2b_cost_requires_order
  check (manual_b2b_delivery_id is null or (order_id is not null and b2b_delivery_id is null));
create index expenses_manual_b2b_delivery on public.business_expenses(manual_b2b_delivery_id)
  where manual_b2b_delivery_id is not null;

alter table public.direct_cost_coverage add column manual_b2b_delivery_id uuid
  references public.manual_b2b_deliveries(id) on delete restrict;
alter table public.direct_cost_coverage drop constraint direct_cost_one_subject,
  add constraint direct_cost_one_subject check(num_nonnulls(order_id,b2b_delivery_id,manual_b2b_delivery_id)=1);
create unique index direct_cost_manual_b2b_class on public.direct_cost_coverage(manual_b2b_delivery_id,cost_class)
  where manual_b2b_delivery_id is not null;

create function public.guard_manual_b2b_expense_subject() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.manual_b2b_delivery_id is not null and not exists(
    select 1 from public.manual_b2b_deliveries where id=new.manual_b2b_delivery_id and order_id=new.order_id
  ) then raise exception 'manual_b2b_cost_subject_mismatch'; end if;
  return new;
end;
$$;
create trigger guard_manual_b2b_expense_subject before insert or update on public.business_expenses
  for each row execute function public.guard_manual_b2b_expense_subject();

create function public.reopen_manual_b2b_cost_coverage() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' and old.payment_status is distinct from new.payment_status
     and (to_jsonb(old)-array['payment_status','updated_at'])=(to_jsonb(new)-array['payment_status','updated_at'])
  then return new; end if;
  if tg_op<>'INSERT' then
    delete from public.direct_cost_coverage where manual_b2b_delivery_id=old.manual_b2b_delivery_id and cost_class=old.category;
  end if;
  if tg_op<>'DELETE' then
    delete from public.direct_cost_coverage where manual_b2b_delivery_id=new.manual_b2b_delivery_id and cost_class=new.category;
    return new;
  end if;
  return old;
end;
$$;
create trigger reopen_manual_b2b_cost_coverage before insert or update or delete on public.business_expenses
  for each row execute function public.reopen_manual_b2b_cost_coverage();

create function public.admin_link_manual_b2b_expense(p_actor uuid,p_delivery uuid,p_expense uuid,p_operation uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare delivery public.manual_b2b_deliveries; expense public.business_expenses;
begin
  if not exists(select 1 from public.admin_users where user_id=p_actor and is_active and role in ('owner','admin'))
    then raise exception 'forbidden' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(820820);
  select * into strict delivery from public.manual_b2b_deliveries where id=p_delivery;
  select * into strict expense from public.business_expenses where id=p_expense for update;
  if expense.order_id is distinct from delivery.order_id or expense.category in ('general','payment_fee')
    or expense.b2b_delivery_id is not null or public.accounting_is_cancelled_v1('business_expense',expense.id)
    or (expense.manual_b2b_delivery_id is not null and expense.manual_b2b_delivery_id<>p_delivery)
  then raise exception 'manual_b2b_cost_subject_mismatch'; end if;
  if expense.manual_b2b_delivery_id=p_delivery then return p_expense; end if;
  update public.business_expenses set manual_b2b_delivery_id=p_delivery where id=p_expense;
  perform public.record_admin_activity(p_actor,'finance','manual_b2b_delivery_cost_linked','business_expense',p_expense::text,
    'Ausgabe einer manuellen B2B-Lieferung zugeordnet',coalesce(p_operation,gen_random_uuid()),jsonb_build_object('delivery',p_delivery));
  return p_expense;
end;
$$;
revoke all on function public.guard_manual_b2b_expense_subject(),public.reopen_manual_b2b_cost_coverage(),
  public.admin_link_manual_b2b_expense(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.admin_link_manual_b2b_expense(uuid,uuid,uuid,uuid) to service_role;


create or replace function public.admin_set_direct_cost_coverage_v1(
 p_actor_user_id uuid,p_subject_kind text,p_subject_id uuid,p_cost_class text,
 p_status text,p_expense_id uuid,p_reason text,p_operation_id uuid
) returns jsonb language plpgsql security definer set search_path='' as $$
declare e public.business_expenses; c public.direct_cost_coverage; oid uuid; did uuid; delivery_order uuid; mid uuid; op uuid;
begin
 if not exists(select 1 from public.admin_users where user_id=p_actor_user_id and is_active and role in ('owner','admin')) then raise exception 'forbidden' using errcode='42501'; end if;
 if p_subject_id is null or p_subject_kind is null or p_subject_kind not in ('order','b2b_delivery','manual_b2b_delivery') or p_cost_class is null or p_cost_class not in ('matcha_cogs','packaging','shipping') or p_status is null or p_status not in ('captured','confirmed_zero','not_applicable','open') or p_reason is null or char_length(btrim(p_reason)) not between 1 and 500 then raise exception 'invalid_coverage' using errcode='22023'; end if;
 perform pg_catalog.pg_advisory_xact_lock(820820);
 if p_subject_kind='order' then
  perform 1 from public.orders where id=p_subject_id;
  if not found then raise exception 'subject_missing'; end if;
  if exists(select 1 from public.b2b_deliveries where order_id=p_subject_id) then raise exception 'use_b2b_delivery_subject'; end if;
  if exists(select 1 from public.manual_b2b_deliveries where order_id=p_subject_id) then raise exception 'use_b2b_delivery_subject'; end if;
  oid:=p_subject_id;
 elsif p_subject_kind='manual_b2b_delivery' then
  select id into mid from public.manual_b2b_deliveries where id=p_subject_id;
  if not found then raise exception 'subject_missing'; end if;
 else
  select order_id into delivery_order from public.b2b_deliveries where id=p_subject_id;
  if not found then raise exception 'subject_missing'; end if;
  did:=p_subject_id;
 end if;
 select * into c from public.direct_cost_coverage where cost_class=p_cost_class and (order_id=oid or b2b_delivery_id=did or manual_b2b_delivery_id=mid);
 if p_status='captured' then
  select * into e from public.business_expenses where id=p_expense_id;
  if not found or e.gross_cents<=0 or public.accounting_is_cancelled_v1('business_expense',e.id) or e.category<>p_cost_class or not coalesce((
   (oid is not null and e.order_id=oid and e.b2b_delivery_id is null) or
   (mid is not null and e.manual_b2b_delivery_id=mid) or
   (did is not null and (e.b2b_delivery_id=did or (delivery_order is not null and e.order_id=delivery_order)))),false) then raise exception 'expense_subject_or_category_mismatch'; end if;
 else
  if p_expense_id is not null then raise exception 'unexpected_expense'; end if;
  if p_status<>'open' and exists(select 1 from public.business_expenses where category=p_cost_class and (order_id=oid or b2b_delivery_id=did or manual_b2b_delivery_id=mid or (did is not null and order_id=delivery_order)) and not public.accounting_is_cancelled_v1('business_expense',id)) then raise exception 'positive_expense_conflicts_with_zero'; end if;
 end if;
 if (p_status='open' and c.id is null) or (c.coverage_status=p_status and c.business_expense_id is not distinct from p_expense_id and c.reason=btrim(p_reason)) then return pg_catalog.jsonb_build_object('result','unchanged'); end if;
 op:=coalesce(p_operation_id,pg_catalog.gen_random_uuid());
 delete from public.direct_cost_coverage where id=c.id;
 if p_status<>'open' then
  insert into public.direct_cost_coverage(order_id,b2b_delivery_id,manual_b2b_delivery_id,cost_class,coverage_status,business_expense_id,confirmed_by,operation_id,reason)
  values(oid,did,mid,p_cost_class,p_status,p_expense_id,p_actor_user_id,op,btrim(p_reason));
 end if;
 perform public.record_admin_activity(p_actor_user_id,'finance','direct_cost_coverage_set','fulfilment',p_subject_id::text,'Kostenabdeckung geprüft',op,pg_catalog.jsonb_build_object('subject_kind',p_subject_kind,'cost_class',p_cost_class,'status',p_status,'business_expense_id',p_expense_id,'reason',btrim(p_reason)));
 return pg_catalog.jsonb_build_object('result','recorded');
end;
$$;

create or replace function public.read_cost_finance_basis_v1(p_from date,p_to date) returns jsonb
language sql stable security definer set search_path='' as $$
with expenses as(select * from public.business_expenses where occurred_on>=p_from and occurred_on<p_to and not public.accounting_is_cancelled_v1('business_expense',id)),
events as(select e.* from public.financial_events e where e.occurred_on>=p_from and e.occurred_on<p_to
 and not public.accounting_is_cancelled_v1('financial_event',e.id)
 and (e.kind<>'manual_income' or not exists(select 1 from public.financial_events newer where newer.kind='manual_income' and newer.reverses_event_id=e.id))),
subjects as(
 select 'order'::text kind,o.id,o.order_number reference,o.shipped_at occurred_at,null::uuid order_id from public.orders o
 where not exists(select 1 from public.b2b_deliveries d where d.order_id=o.id)
 and not exists(select 1 from public.manual_b2b_deliveries d where d.order_id=o.id) and
 ((o.shipped_at at time zone 'Europe/Berlin')::date>=p_from and (o.shipped_at at time zone 'Europe/Berlin')::date<p_to
 or exists(select 1 from expenses e where e.order_id=o.id and e.category in ('matcha_cogs','packaging','shipping','other_direct')))
 union all
 select 'b2b_delivery',d.id,'B2B Lieferung '||d.delivery_number::text,d.dispatched_at,d.order_id from public.b2b_deliveries d
 where ((d.dispatched_at at time zone 'Europe/Berlin')::date>=p_from and (d.dispatched_at at time zone 'Europe/Berlin')::date<p_to
 or exists(select 1 from expenses e where (e.b2b_delivery_id=d.id or e.order_id=d.order_id) and e.category in ('matcha_cogs','packaging','shipping','other_direct')))
 union all
 select 'manual_b2b_delivery',d.id,o.order_number||' · '||d.reference,
   d.occurred_on::timestamp at time zone 'Europe/Berlin',d.order_id
 from public.manual_b2b_deliveries d join public.orders o on o.id=d.order_id
 where (d.occurred_on>=p_from and d.occurred_on<p_to)
   or exists(select 1 from expenses e where e.manual_b2b_delivery_id=d.id)
), manual_orders as (
 select o.id,o.status,o.total_net_cents,o.tax_total_cents,o.total_gross_cents,
   o.status='confirmed'
   and exists(select 1 from public.order_items l where l.order_id=o.id)
   and not exists(select 1 from public.order_items l where l.order_id=o.id and l.quantity<>(
     select coalesce(sum(d.units),0) from public.manual_b2b_deliveries d
     where d.order_item_id=l.id and d.occurred_on>=p_from and d.occurred_on<p_to))
   and o.total_gross_cents=(select coalesce(sum(e.gross_cents),0) from events e where e.order_id=o.id and e.kind='manual_b2b_payment')
   and not exists(select 1 from public.financial_events e where e.order_id=o.id and
     (e.kind='refund' or (e.kind='manual_b2b_payment' and (e.occurred_on is null or e.occurred_on<p_from or e.occurred_on>=p_to))))
   and not exists(select 1 from public.business_expenses e where e.order_id=o.id
     and not public.accounting_is_cancelled_v1('business_expense',e.id)
     and (e.occurred_on is null or e.occurred_on<p_from or e.occurred_on>=p_to or e.category='payment_fee'
       or not exists(select 1 from public.document_links l join public.documents d on d.id=l.document_id
         where l.subject_type='business_expense' and l.subject_id=e.id and d.kind='expense_receipt'
           and d.cleanup_operation_id is null and d.file_sha256 is not null and d.currency=e.currency
           and d.gross_cents=e.gross_cents and d.tax_cents=e.vat_cents
           and exists(select 1 from storage.buckets b join storage.objects f on f.bucket_id=b.id
             where b.id='gloa-finance-documents' and not b.public and f.name=d.storage_path))))
   as period_reconciled
 from public.orders o where o.manual_b2b is not null and
   (exists(select 1 from events e where e.order_id=o.id)
    or exists(select 1 from subjects s where s.order_id=o.id)
    or exists(select 1 from expenses e where e.order_id=o.id))
), months as(select g::date period_start from pg_catalog.generate_series(pg_catalog.date_trunc('month',p_from::timestamp),pg_catalog.date_trunc('month',(p_to-1)::timestamp),interval '1 month') g)
select pg_catalog.jsonb_build_object(
 'events',coalesce((select pg_catalog.jsonb_agg(to_jsonb(e)) from events e),'[]'::jsonb),
 'expenses',coalesce((select pg_catalog.jsonb_agg(to_jsonb(e)) from expenses e),'[]'::jsonb),
 'providerEvidence',coalesce((select pg_catalog.jsonb_agg(to_jsonb(e)) from public.provider_fee_evidence e where exists(select 1 from events f where f.id=e.income_event_id or f.id=e.fee_event_id)),'[]'::jsonb),
 'providerFeeEvents',coalesce((select pg_catalog.jsonb_agg(to_jsonb(f)) from public.financial_events f join public.provider_fee_evidence e on e.fee_event_id=f.id where exists(select 1 from events x where x.id=e.income_event_id or x.id=e.fee_event_id)),'[]'::jsonb),
 'subjects',coalesce((select pg_catalog.jsonb_agg(to_jsonb(s)) from subjects s),'[]'::jsonb),
 'coverage',coalesce((select pg_catalog.jsonb_agg(to_jsonb(c)) from public.direct_cost_coverage c where exists(select 1 from subjects s where s.id=coalesce(c.order_id,c.b2b_delivery_id,c.manual_b2b_delivery_id))),'[]'::jsonb),
 'coverageExpenses',coalesce((select pg_catalog.jsonb_agg(to_jsonb(e)) from public.business_expenses e where not public.accounting_is_cancelled_v1('business_expense',e.id) and exists(select 1 from subjects s where (s.kind='order' and e.order_id=s.id) or (s.kind='manual_b2b_delivery' and e.order_id=s.order_id) or (s.kind='b2b_delivery' and (e.b2b_delivery_id=s.id or e.order_id=s.order_id)))),'[]'::jsonb),
 'generalCoverage',coalesce((select pg_catalog.jsonb_agg(to_jsonb(c)) from public.general_cost_period_coverage c join months m using(period_start)),'[]'::jsonb),
 'months',coalesce((select pg_catalog.jsonb_agg(period_start) from months),'[]'::jsonb),
 'manualOrders',coalesce((select pg_catalog.jsonb_agg(to_jsonb(o)) from manual_orders o),'[]'::jsonb),
 'undatedEvents',(select count(*) from public.financial_events where occurred_on is null),
 'undatedFulfilments',(select count(*) from public.orders o where o.fulfillment_status in ('shipped','delivered') and o.shipped_at is null and not exists(select 1 from public.b2b_deliveries d where d.order_id=o.id))+
 (select count(*) from public.b2b_deliveries where status in ('dispatched','delivered') and dispatched_at is null)
);
$$;

commit;
