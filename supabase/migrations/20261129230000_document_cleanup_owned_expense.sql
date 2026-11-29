begin;

-- Only the create path can prove that an expense belongs to a receipt.
-- Existing links deliberately receive no inferred ownership.
create table public.document_owned_expenses (
  document_id uuid primary key references public.documents(id) on delete cascade,
  expense_id uuid not null unique references public.business_expenses(id),
  original_expense jsonb not null
);
alter table public.document_owned_expenses enable row level security;
revoke all on public.document_owned_expenses from public,anon,authenticated,service_role;

alter function public.admin_assign_expense_receipt_v1(uuid,uuid,uuid,text,uuid,jsonb)
  rename to admin_assign_expense_receipt_untracked_v1;
revoke execute on function public.admin_assign_expense_receipt_untracked_v1(uuid,uuid,uuid,text,uuid,jsonb)
  from public,anon,authenticated,service_role;

create function public.admin_assign_expense_receipt_v1(
  p_actor uuid,p_document uuid,p_expense uuid,p_category text,p_order uuid,p_expected jsonb
) returns uuid language plpgsql security definer set search_path='' as $$
declare linked boolean; expense uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(820820);
  perform 1 from public.documents where id=p_document for update;
  select exists(select 1 from public.document_links where document_id=p_document and subject_type='business_expense') into linked;
  expense:=public.admin_assign_expense_receipt_untracked_v1(p_actor,p_document,p_expense,p_category,p_order,p_expected);
  if p_expense is null and not linked then
    insert into public.document_owned_expenses
      select p_document,e.id,to_jsonb(e) from public.business_expenses e where e.id=expense;
  end if;
  return expense;
end;
$$;
revoke all on function public.admin_assign_expense_receipt_v1(uuid,uuid,uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.admin_assign_expense_receipt_v1(uuid,uuid,uuid,text,uuid,jsonb) to service_role;

-- Keep the expense and its proof relationships frozen while Storage is handled.
create function public.guard_owned_expense_cleanup_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare target uuid;
begin
  if tg_table_name='business_expenses' then
    target:=old.id;
  elsif tg_table_name='document_links' then
    if tg_op='DELETE' then
      perform 1 from public.documents where id=old.document_id and cleanup_operation_id is not null for update;
      if found then raise exception 'document_cleanup_pending' using errcode='55000'; end if;
      return old;
    end if;
    if new.subject_type='business_expense' then target:=new.subject_id; end if;
  elsif tg_table_name='direct_cost_coverage' then
    target:=new.business_expense_id;
  elsif tg_table_name='finance_sync_sources' then
    target:=new.expense_id;
  elsif tg_table_name='admin_activity_log' then
    if new.action='manual_position_cancelled' and new.entity_type='business_expense' then target:=new.entity_id::uuid; end if;
  end if;
  if target is not null then
    perform 1 from public.business_expenses where id=target for update;
    if exists(select 1 from public.document_owned_expenses o join public.documents d on d.id=o.document_id
      where o.expense_id=target and d.cleanup_operation_id is not null) then
      raise exception 'document_cleanup_pending' using errcode='55000';
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.guard_owned_expense_cleanup_v1() from public,anon,authenticated,service_role;
create trigger owned_expense_pending before update or delete on public.business_expenses
for each row execute function public.guard_owned_expense_cleanup_v1();
create trigger owned_expense_pending before insert or update or delete on public.document_links
for each row execute function public.guard_owned_expense_cleanup_v1();
create trigger owned_expense_pending before insert or update of business_expense_id on public.direct_cost_coverage
for each row execute function public.guard_owned_expense_cleanup_v1();
create trigger owned_expense_pending before insert or update of expense_id on public.finance_sync_sources
for each row execute function public.guard_owned_expense_cleanup_v1();
create trigger owned_expense_pending before insert on public.admin_activity_log
for each row when (new.action='manual_position_cancelled')
execute function public.guard_owned_expense_cleanup_v1();
create trigger delivery_proof_cleanup_guard before insert or update of proof_id on public.manual_b2b_deliveries
for each row execute function public.guard_document_cleanup_reference('proof_id');

create function public.guard_owned_expense_period_cleanup_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare period_month date;
begin
  if tg_table_name='finance_sync_periods' then
    if new.status<>'closed' then return new; end if;
    period_month:=new.month;
  else
    period_month:=new.period_start;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(820820);
  if exists(select 1 from public.document_owned_expenses o join public.documents d on d.id=o.document_id
    join public.business_expenses e on e.id=o.expense_id
    where d.cleanup_operation_id is not null
      and e.occurred_on>=period_month and e.occurred_on<(period_month+interval '1 month')::date) then
    raise exception 'document_cleanup_pending' using errcode='55000';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_owned_expense_period_cleanup_v1() from public,anon,authenticated,service_role;
create trigger owned_expense_pending before insert or update on public.general_cost_period_coverage
for each row execute function public.guard_owned_expense_period_cleanup_v1();
create trigger owned_expense_pending before insert or update on public.finance_sync_periods
for each row execute function public.guard_owned_expense_period_cleanup_v1();

create or replace function public.admin_document_cleanup_v1(actor uuid,target uuid,step text,review text,operation uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  doc public.documents;
  expense public.business_expenses;
  origin public.document_owned_expenses;
  op uuid;
  reason text;
  proof_prefix text;
  month_start date;
begin
  if not exists(select 1 from public.admin_users where user_id=actor and is_active and role='owner') then
    raise exception 'document_cleanup_forbidden' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(820820);
  select * into strict doc from public.documents where id=target for update;
  op:=doc.cleanup_operation_id;
  if step in ('failed','finish') and (op is null or operation is distinct from op) then
    raise exception 'document_cleanup_operation_mismatch' using errcode='55000';
  end if;
  if step='failed' then
    perform public.record_admin_activity(actor,'documents','document_cleanup_failed','document',target::text,
      'Löschung offen; Wiederaufnahme möglich',gen_random_uuid(),jsonb_build_object('operation',op,'step',step));
    return jsonb_build_object('completed',false);
  end if;
  if step not in ('start','finish') then
    raise exception 'document_cleanup_unknown_step' using errcode='22023';
  end if;

  if doc.kind not in ('other','expense_receipt') or doc.external_reference is not null
    or doc.payment_status is not null and doc.payment_status<>'unpaid'
    or exists(select 1 from public.gloa_invoice_register where document_id=target)
    or exists(select 1 from public.creator_payout_events where evidence_document_id=target)
    or exists(select 1 from public.manual_b2b_deliveries where proof_id=target)
  then raise exception 'document_cleanup_protected_evidence' using errcode='55000'; end if;
  if doc.kind='other' and num_nonnulls(doc.currency,doc.issued_on,doc.issuer,doc.invoice_number,
    doc.gross_cents,doc.net_cents,doc.tax_cents,doc.payment_status,doc.note)>0
  then raise exception 'document_cleanup_protected_evidence' using errcode='55000'; end if;
  if doc.file_sha256 is null or doc.storage_path is null
    or doc.storage_path !~ ('^'||target::text||'/original[.](pdf|jpg|png)$')
    or not exists(select 1 from storage.buckets where id='gloa-finance-documents' and not public)
  then raise exception 'document_cleanup_original_unverified' using errcode='55000'; end if;

  select * into origin from public.document_owned_expenses where document_id=target;
  if exists(select 1 from public.document_links l where l.document_id=target and l.subject_type<>'business_expense')
  then raise exception 'document_cleanup_protected_evidence' using errcode='55000'; end if;
  if origin.expense_id is null then
    if exists(select 1 from public.document_links where document_id=target) then
      raise exception 'document_cleanup_expense_origin_unknown' using errcode='55000';
    end if;
  else
    select * into strict expense from public.business_expenses where id=origin.expense_id for update;
    if not exists(select 1 from public.document_links where document_id=target and subject_type='business_expense' and subject_id=expense.id)
      or exists(select 1 from public.document_links l where
        (l.subject_type='business_expense' and l.subject_id=expense.id and l.document_id<>target)
        or (l.document_id=target and l.subject_id<>expense.id))
    then raise exception 'document_cleanup_expense_shared' using errcode='55000'; end if;
    if to_jsonb(expense) is distinct from origin.original_expense or expense.payment_status<>'open'
      or expense.category<>'general' or expense.order_id is not null or expense.b2b_delivery_id is not null
      or expense.creator_commission_id is not null or expense.ugc_assignment_id is not null
      or public.accounting_is_cancelled_v1('business_expense',expense.id)
      or exists(select 1 from public.finance_sync_sources where expense_id=expense.id)
      or exists(select 1 from public.direct_cost_coverage where business_expense_id=expense.id)
    then raise exception 'document_cleanup_expense_protected' using errcode='55000'; end if;
    month_start:=date_trunc('month',expense.occurred_on::timestamp)::date;
    if exists(select 1 from public.general_cost_period_coverage where period_start=month_start)
      or exists(select 1 from public.finance_sync_periods where month=month_start and status='closed')
    then raise exception 'document_cleanup_period_protected' using errcode='55000'; end if;
  end if;

  if step='start' then
    if op is null then
      reason:=btrim(review);
      if reason is null or length(reason) not between 15 and 500 then
        raise exception 'document_cleanup_review_required' using errcode='22023';
      end if;
      proof_prefix:='synthetic-original:'||doc.file_sha256||' | ';
      if doc.kind='expense_receipt' and not (
        (starts_with(reason,proof_prefix) or starts_with(reason,'draft-original:'||doc.file_sha256||' | '))
        and length(btrim(substr(reason,position(' | ' in reason)+3))) between 15 and 400
      ) then raise exception 'document_cleanup_review_required' using errcode='22023'; end if;
      op:=gen_random_uuid();
      update public.documents set cleanup_operation_id=op where id=target;
      perform public.record_admin_activity(actor,'documents','document_cleanup_authorized','document',target::text,
        'Aufbewahrungsfreiheit vom Owner geprüft',gen_random_uuid(),jsonb_build_object('operation',op,'review',reason,'expense_id',expense.id));
    end if;
    perform public.record_admin_activity(actor,'documents','document_cleanup_attempt','document',target::text,
      'Dateilöschung begonnen',gen_random_uuid(),jsonb_build_object('operation',op));
    return jsonb_build_object('path',doc.storage_path,'operation',op,'object_present',
      exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=doc.storage_path));
  end if;

  if exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=doc.storage_path) then
    return jsonb_build_object('completed',false);
  end if;
  delete from public.documents where id=target;
  if expense.id is not null then
    delete from public.business_expenses where id=expense.id;
  end if;
  perform public.record_admin_activity(actor,'documents','document_cleanup_completed','document',target::text,
    'Datei und Metadaten entfernt',gen_random_uuid(),jsonb_build_object('operation',op,'expense_id',expense.id));
  return jsonb_build_object('completed',true,'expense_removed',expense.id is not null);
end;
$$;
revoke all on function public.admin_document_cleanup_v1(uuid,uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.admin_document_cleanup_v1(uuid,uuid,text,text,uuid) to service_role;
commit;
