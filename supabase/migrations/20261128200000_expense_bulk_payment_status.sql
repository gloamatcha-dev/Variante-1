begin;

create or replace function public.cost_coverage_expense_changed_v1() returns trigger language plpgsql security definer set search_path='' as $$
declare month_start date; linked_delivery uuid;
begin
 if tg_op='UPDATE' and old.payment_status is distinct from new.payment_status
    and (to_jsonb(old)-array['payment_status','updated_at'])=(to_jsonb(new)-array['payment_status','updated_at'])
 then return new; end if;
 if tg_op<>'INSERT' then
  -- Every correction reopens captured evidence, even an amount-only correction.
  delete from public.direct_cost_coverage where business_expense_id=old.id;
  if old.category in ('matcha_cogs','packaging','shipping') then
   select id into linked_delivery from public.b2b_deliveries where order_id=old.order_id;
   delete from public.direct_cost_coverage where cost_class=old.category and
    (order_id=old.order_id or b2b_delivery_id=old.b2b_delivery_id or b2b_delivery_id=linked_delivery);
  end if;
  if old.category='general' then
   month_start:=pg_catalog.date_trunc('month',old.occurred_on::timestamp)::date;
   delete from public.general_cost_period_coverage where period_start=month_start;
  end if;
 end if;
 if tg_op<>'DELETE' and new.category='general' then
  month_start:=pg_catalog.date_trunc('month',new.occurred_on::timestamp)::date;
  delete from public.general_cost_period_coverage where period_start=month_start;
 end if;
 if tg_op<>'DELETE' and new.category in ('matcha_cogs','packaging','shipping') then
  select id into linked_delivery from public.b2b_deliveries where order_id=new.order_id;
  delete from public.direct_cost_coverage where cost_class=new.category and
   (order_id=new.order_id or b2b_delivery_id=new.b2b_delivery_id or b2b_delivery_id=linked_delivery);
 end if;
 if tg_op='DELETE' then return old; end if;
 return new;
end;
$$;

-- Set payment status without replaying fields from an earlier UI snapshot.
create function public.admin_set_expense_payment_status_v1(p_actor uuid,p_ids uuid[],p_status text)
returns uuid[]
language plpgsql security definer set search_path='' as $$
declare
  expense public.business_expenses;
  matched int := 0;
begin
  if not exists(select 1 from public.admin_users where user_id=p_actor and is_active and role in ('owner','admin'))
    then raise exception 'expense_payment_status_forbidden' using errcode='42501'; end if;
  if coalesce(cardinality(p_ids),0) not between 1 and 50 or p_status is null or p_status not in ('open','paid')
    or cardinality(p_ids)<>(select count(distinct id) from unnest(p_ids) ids(id))
    then raise exception 'expense_payment_status_invalid' using errcode='22023'; end if;

  for expense in select e.* from public.business_expenses e where e.id=any(p_ids) order by e.id for update loop
    if expense.category='payment_fee' or public.accounting_is_cancelled_v1('business_expense',expense.id)
      or exists(select 1 from public.finance_sync_sources where expense_id=expense.id)
      then raise exception 'expense_payment_status_protected' using errcode='55000'; end if;
    matched := matched+1;
    if expense.payment_status is distinct from p_status then
      update public.business_expenses set payment_status=p_status,updated_at=now() where id=expense.id;
      perform public.record_admin_activity(
        p_actor,'finance','expense_payment_status_changed','business_expense',expense.id::text,
        'Zahlungsstatus angepasst',gen_random_uuid(),
        jsonb_build_object('before',expense.payment_status,'after',p_status)
      );
    end if;
  end loop;
  if matched<>cardinality(p_ids) then raise exception 'expense_payment_status_missing' using errcode='P0002'; end if;
  return p_ids;
end;
$$;

revoke all on function public.admin_set_expense_payment_status_v1(uuid,uuid[],text) from public,anon,authenticated;
grant execute on function public.admin_set_expense_payment_status_v1(uuid,uuid[],text) to service_role;
commit;
