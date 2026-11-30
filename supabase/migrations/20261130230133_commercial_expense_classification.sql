begin;

create table public.expense_classifications (
  expense_id uuid primary key references public.business_expenses(id) on delete cascade,
  business_area text not null check (business_area in ('internal','b2c','b2b','event','catering','creator','purchasing')),
  cost_category text not null check (cost_category in (
    'matcha_cogs','ingredients','packaging','shipping','customs','event_expenses','catering_expenses',
    'b2b_expenses','b2c_expenses','marketing','creator_fees','software','payment_fee','equipment',
    'travel','personnel','warehouse','administration','insurance','general'
  ))
);
alter table public.expense_classifications enable row level security;
revoke all on public.expense_classifications from public,anon,authenticated,service_role;
grant select on public.expense_classifications to service_role;

create function public.admin_save_classified_expense_v1(p_actor uuid,p jsonb)
returns public.business_expenses language plpgsql security definer set search_path='' as $$
declare
  expense public.business_expenses;
  op uuid:=coalesce((p->>'p_operation_id')::uuid,gen_random_uuid());
  target uuid:=(p->>'p_expense_id')::uuid;
  expense_action text:=case when target is null then 'expense_recorded' else 'expense_updated' end;
  already_processed boolean;
begin
  if not exists(select 1 from public.admin_users where user_id=p_actor and is_active and role in ('owner','admin'))
    then raise exception 'Active writing administrator required' using errcode='42501'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('finance:'||expense_action||':'||op::text,0));
  select exists(select 1 from public.admin_activity_log where module='finance' and admin_activity_log.action=expense_action and operation_id=op)
    into already_processed;
  if p ? 'p_ugc_assignment_id' then
    expense:=public.admin_save_ugc_business_expense(p_actor,target,(p->>'p_ugc_assignment_id')::uuid,
      (p->>'p_occurred_on')::date,p->>'p_category',(p->>'p_gross_cents')::integer,p->>'p_description',p->>'p_channel',
      p->>'p_payment_status',(p->>'p_vat_cents')::integer,(p->>'p_order_id')::uuid,p->>'p_vendor',p->>'p_note',op);
  elsif target is null then
    expense:=public.admin_record_business_expense(p_actor,(p->>'p_occurred_on')::date,p->>'p_category',
      (p->>'p_gross_cents')::integer,p->>'p_description',p->>'p_channel',p->>'p_payment_status',
      (p->>'p_vat_cents')::integer,(p->>'p_order_id')::uuid,p->>'p_vendor',p->>'p_note',op);
  else
    expense:=public.admin_update_business_expense(p_actor,target,(p->>'p_occurred_on')::date,p->>'p_category',
      (p->>'p_gross_cents')::integer,p->>'p_description',p->>'p_channel',p->>'p_payment_status',
      (p->>'p_vat_cents')::integer,(p->>'p_order_id')::uuid,p->>'p_vendor',p->>'p_note',op);
  end if;
  if expense.id is not null and not already_processed then
    insert into public.expense_classifications values(expense.id,p->>'businessArea',p->>'costCategory')
      on conflict(expense_id) do update set business_area=excluded.business_area,cost_category=excluded.cost_category;
    perform public.record_admin_activity(p_actor,'finance','expense_classified','business_expense',expense.id::text,
      'Ausgabe klassifiziert',op,jsonb_build_object('businessArea',p->>'businessArea','costCategory',p->>'costCategory'));
  end if;
  return expense;
end;
$$;

create function public.admin_assign_classified_receipt_v1(
  p_actor uuid,p_document uuid,p_category text,p_order uuid,p_expected jsonb,p_area text,p_cost_category text
) returns uuid language plpgsql security definer set search_path='' as $$
declare expense uuid; linked boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(820820);
  select exists(select 1 from public.document_links where document_id=p_document and subject_type='business_expense') into linked;
  expense:=public.admin_assign_expense_receipt_v1(p_actor,p_document,null,p_category,p_order,p_expected);
  if not linked then
    insert into public.expense_classifications values(expense,p_area,p_cost_category);
    perform public.record_admin_activity(p_actor,'finance','expense_classified','business_expense',expense::text,
      'Ausgabe klassifiziert',gen_random_uuid(),jsonb_build_object('businessArea',p_area,'costCategory',p_cost_category));
  end if;
  return expense;
end;
$$;
revoke all on function public.admin_save_classified_expense_v1(uuid,jsonb),
  public.admin_assign_classified_receipt_v1(uuid,uuid,text,uuid,jsonb,text,text) from public,anon,authenticated;
grant execute on function public.admin_save_classified_expense_v1(uuid,jsonb),
  public.admin_assign_classified_receipt_v1(uuid,uuid,text,uuid,jsonb,text,text) to service_role;

commit;
