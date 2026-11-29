begin;

-- Only the create path can prove that an expense belongs to a receipt.
-- Historical ownership is usable only when original audit evidence proves it.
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
declare old_target uuid; new_target uuid; target uuid;
begin
  if tg_table_name='business_expenses' then
    old_target:=old.id;
    if tg_op='UPDATE' then new_target:=new.id; end if;
  elsif tg_table_name='document_links' then
    if tg_op<>'INSERT' and old.subject_type='business_expense' then old_target:=old.subject_id; end if;
    if tg_op<>'DELETE' and new.subject_type='business_expense' then new_target:=new.subject_id; end if;
  elsif tg_table_name='direct_cost_coverage' then
    if tg_op<>'INSERT' then old_target:=old.business_expense_id; end if;
    if tg_op<>'DELETE' then new_target:=new.business_expense_id; end if;
  elsif tg_table_name='finance_sync_sources' then
    if tg_op<>'INSERT' then old_target:=old.expense_id; end if;
    if tg_op<>'DELETE' then new_target:=new.expense_id; end if;
  elsif tg_table_name='admin_activity_log' then
    if new.action='manual_position_cancelled' and new.entity_type='business_expense' then
      new_target:=new.entity_id::uuid;
    end if;
  end if;
  for target in select distinct id from unnest(array[old_target,new_target]) as refs(id) where id is not null order by id loop
    perform 1 from public.business_expenses where id=target for update;
    if exists(select 1 from public.document_owned_expenses o join public.documents d on d.id=o.document_id
      where o.expense_id=target and d.cleanup_operation_id is not null)
      or exists(select 1 from public.admin_activity_log a join public.documents d on d.id::text=a.entity_id
        where a.module='documents' and a.action='document_cleanup_authorized'
          and a.metadata->>'operation'=d.cleanup_operation_id::text
          and a.metadata->>'retained_expense_id'=target::text) then
      raise exception 'document_cleanup_pending' using errcode='55000';
    end if;
  end loop;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.guard_owned_expense_cleanup_v1() from public,anon,authenticated,service_role;
create trigger owned_expense_pending before update or delete on public.business_expenses
for each row execute function public.guard_owned_expense_cleanup_v1();
create trigger owned_expense_pending before insert or update or delete on public.document_links
for each row execute function public.guard_owned_expense_cleanup_v1();
create trigger owned_expense_pending before insert or update of business_expense_id or delete on public.direct_cost_coverage
for each row execute function public.guard_owned_expense_cleanup_v1();
create trigger owned_expense_pending before insert or update of expense_id or delete on public.finance_sync_sources
for each row execute function public.guard_owned_expense_cleanup_v1();
create trigger owned_expense_pending before insert on public.admin_activity_log
for each row when (new.action='manual_position_cancelled')
execute function public.guard_owned_expense_cleanup_v1();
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

create function public.document_cleanup_retained_v1(target uuid) returns boolean
language sql security definer set search_path='' as $$
  select exists(select 1 from public.admin_activity_log a join public.documents d on d.id::text=a.entity_id
    where a.module='documents' and a.action='document_cleanup_authorized'
      and a.metadata->>'operation'=d.cleanup_operation_id::text and a.metadata->>'retained_document_id'=target::text)
$$;
revoke all on function public.document_cleanup_retained_v1(uuid) from public,anon,authenticated,service_role;

-- Existing invoice and payout guards share this function. Lock both ends of a
-- move before checking the pending state, just as cleanup does for the originals.
create or replace function public.guard_document_cleanup_reference() returns trigger
language plpgsql security definer set search_path='' as $$
declare old_doc uuid; new_doc uuid; target uuid; pending uuid;
begin
  if tg_op<>'INSERT' then old_doc:=(to_jsonb(old)->>tg_argv[0])::uuid; end if;
  if tg_op<>'DELETE' then new_doc:=(to_jsonb(new)->>tg_argv[0])::uuid; end if;
  for target in select distinct id from unnest(array[old_doc,new_doc]) as refs(id) where id is not null order by id loop
    select d.cleanup_operation_id into pending from public.documents d where d.id=target for update;
    if pending is not null or public.document_cleanup_retained_v1(target) then
      raise exception 'document_cleanup_pending' using errcode='55000';
    end if;
  end loop;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.guard_document_cleanup_reference() from public,anon,authenticated,service_role;
drop trigger document_links_cleanup_guard on public.document_links;
create trigger document_links_cleanup_guard before insert or update or delete on public.document_links
for each row execute function public.guard_document_cleanup_reference('document_id');
create trigger delivery_proof_cleanup_guard before insert or update of proof_id on public.manual_b2b_deliveries
for each row execute function public.guard_document_cleanup_reference('proof_id');

create function public.guard_retained_document_cleanup_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if public.document_cleanup_retained_v1(old.id) then
    raise exception 'document_cleanup_retained_original' using errcode='55000';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_retained_document_cleanup_v1() from public,anon,authenticated,service_role;
create trigger retained_original_cleanup_guard before update on public.documents
for each row execute function public.guard_retained_document_cleanup_v1();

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
  retained public.documents;
  retained_id uuid;
  duplicate_prefix text;
  no_payment boolean;
  historical_expense uuid;
  retained_expense uuid;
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

  if public.document_cleanup_retained_v1(target)
  then raise exception 'document_cleanup_retained_original' using errcode='55000'; end if;
  if doc.kind not in ('other','expense_receipt') or doc.external_reference is not null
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

  if op is null then
    reason:=btrim(review);
  else
    select a.metadata->>'review' into reason from public.admin_activity_log a
      where a.module='documents' and a.action='document_cleanup_authorized' and a.entity_id=target::text
        and a.metadata->>'operation'=op::text;
  end if;
  no_payment:=coalesce(starts_with(reason,'no-separate-payment | '),false);
  if no_payment then reason:=substr(reason,length('no-separate-payment | ')+1); end if;
  if reason is null or length(reason) not between 15 and 500 then
    raise exception 'document_cleanup_review_required' using errcode='22023';
  end if;
  proof_prefix:='synthetic-original:'||doc.file_sha256||' | ';
  duplicate_prefix:='duplicate-original:'||doc.file_sha256||':';
  if starts_with(reason,duplicate_prefix) then
    if doc.kind<>'expense_receipt' or not no_payment or
      substr(reason,length(duplicate_prefix)+1,39) !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12} [|] $'
    then raise exception 'document_cleanup_duplicate_unverified' using errcode='55000'; end if;
    retained_id:=substr(reason,length(duplicate_prefix)+1,36)::uuid;
    select * into retained from public.documents where id=retained_id for update;
    if retained.id is null or retained.id=target or retained.kind<>'expense_receipt'
      or retained.cleanup_operation_id is not null or retained.file_sha256 is null
      or not exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=retained.storage_path)
      or doc.invoice_number is null or btrim(doc.invoice_number)='' or doc.issuer is null or btrim(doc.issuer)=''
      or doc.issued_on is null or doc.currency is null or doc.gross_cents is null
      or (lower(btrim(retained.issuer)),retained.invoice_number,retained.issued_on,retained.currency,retained.gross_cents,retained.net_cents,retained.tax_cents)
         is distinct from (lower(btrim(doc.issuer)),doc.invoice_number,doc.issued_on,doc.currency,doc.gross_cents,doc.net_cents,doc.tax_cents)
    then raise exception 'document_cleanup_duplicate_unverified' using errcode='55000'; end if;
  elsif doc.kind='expense_receipt' and not (
    starts_with(reason,proof_prefix) or starts_with(reason,'draft-original:'||doc.file_sha256||' | ')
  ) then raise exception 'document_cleanup_review_required' using errcode='22023'; end if;
  if doc.kind='expense_receipt' and length(btrim(substr(reason,position(' | ' in reason)+3))) not between 15 and 400
  then raise exception 'document_cleanup_review_required' using errcode='22023'; end if;
  if doc.payment_status is not null and doc.payment_status<>'unpaid' and not no_payment
  then raise exception 'document_cleanup_payment_review_required' using errcode='55000'; end if;

  select * into origin from public.document_owned_expenses where document_id=target;
  if exists(select 1 from public.document_links l where l.document_id=target and l.subject_type<>'business_expense')
  then raise exception 'document_cleanup_protected_evidence' using errcode='55000'; end if;
  if origin.expense_id is null and op is null and doc.kind='expense_receipt' then
    select l.subject_id into historical_expense from public.document_links l
    where l.document_id=target and l.subject_type='business_expense'
      and not exists(select 1 from public.document_links other where other.document_id=target and other.subject_id<>l.subject_id);
    select * into expense from public.business_expenses where id=historical_expense for update;
    if expense.id is not null and exists(
      select 1 from public.admin_activity_log a join public.admin_activity_log b
        on a.xmin=b.xmin and a.created_at=b.created_at
      where a.xmin::text not in ('0','1','2')
        and a.module='finance' and a.action='expense_recorded' and a.entity_type='business_expense' and a.entity_id=expense.id::text
        and b.module='documents' and b.action='document_linked' and b.entity_type='document' and b.entity_id=target::text
        and b.metadata->>'subject_type'='business_expense' and b.metadata->>'subject_id'=expense.id::text
        and a.metadata->>'paymentStatus'='open'
        and a.metadata-'paymentStatus'=jsonb_build_object('occurredOn',expense.occurred_on,'category',expense.category,
          'description',expense.description,'grossCents',expense.gross_cents,'vatCents',expense.vat_cents,
          'channel',expense.channel,'orderId',expense.order_id,'vendor',expense.vendor,'note',expense.note,'recordedBy',expense.created_by)
    ) then
      origin.document_id:=target;
      origin.expense_id:=expense.id;
      origin.original_expense:=to_jsonb(expense);
    end if;
  end if;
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
    if expense.payment_status<>'open' and not no_payment
    then raise exception 'document_cleanup_payment_review_required' using errcode='55000'; end if;
    if (to_jsonb(expense)-'payment_status'-'updated_at') is distinct from (origin.original_expense-'payment_status'-'updated_at')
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
    if retained_id is not null then
      select e.id into retained_expense from public.document_links l join public.business_expenses e on e.id=l.subject_id
        where l.document_id=retained_id and l.subject_type='business_expense' and e.id<>expense.id and e.gross_cents=retained.gross_cents
          and not public.accounting_is_cancelled_v1('business_expense',e.id) for update of e;
      if retained_expense is null then
        raise exception 'document_cleanup_duplicate_expense_unverified' using errcode='55000';
      end if;
    end if;
  end if;

  if step='start' then
    if op is null then
      if origin.expense_id is not null then
        insert into public.document_owned_expenses values(origin.document_id,origin.expense_id,origin.original_expense)
          on conflict(document_id) do nothing;
      end if;
      op:=gen_random_uuid();
      update public.documents set cleanup_operation_id=op where id=target;
      perform public.record_admin_activity(actor,'documents','document_cleanup_authorized','document',target::text,
        'Aufbewahrungsfreiheit vom Owner geprüft',gen_random_uuid(),
        jsonb_build_object('operation',op,'review',btrim(review),'expense_id',expense.id,
          'retained_document_id',retained_id,'retained_expense_id',retained_expense));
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
