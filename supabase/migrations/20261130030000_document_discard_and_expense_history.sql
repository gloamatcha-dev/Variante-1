begin;

create function public.document_discardable_upload_v1(target uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(
    select 1 from public.documents d where d.id=target
      and d.kind in ('other','expense_receipt') and d.external_reference is null
      and d.file_sha256 ~ '^[0-9a-f]{64}$'
      and d.storage_path ~ ('^'||d.id::text||'/original[.](pdf|jpg|png)$')
      and exists(select 1 from storage.buckets where id='gloa-finance-documents' and not public)
      and exists(select 1 from public.admin_activity_log a where a.module='documents'
        and a.entity_type='document' and a.entity_id=d.id::text and a.action='document_uploaded')
      and not exists(select 1 from public.admin_activity_log a where a.module='documents'
        and a.entity_type='document' and a.entity_id=d.id::text and a.action='document_linked')
      and not exists(select 1 from public.documents x where x.id<>d.id and x.storage_path=d.storage_path)
      and not exists(select 1 from public.document_links where document_id=d.id)
      and not exists(select 1 from public.document_owned_expenses where document_id=d.id)
      and not exists(select 1 from public.gloa_invoice_register where document_id=d.id)
      and not exists(select 1 from public.creator_payout_events where evidence_document_id=d.id)
      and not exists(select 1 from public.manual_b2b_deliveries where proof_id=d.id)
      and not public.document_cleanup_retained_v1(d.id)
  );
$$;
revoke all on function public.document_discardable_upload_v1(uuid) from public,anon,authenticated,service_role;

create function public.admin_discardable_archived_documents_v1(ids uuid[]) returns uuid[]
language sql stable security definer set search_path='' as $$
  select coalesce(array_agg(d.id),'{}'::uuid[]) from public.documents d
    where d.id=any(ids) and d.archived_at is not null and public.document_discardable_upload_v1(d.id)
      and (d.cleanup_operation_id is not null or exists(select 1 from storage.objects
        where bucket_id='gloa-finance-documents' and name=d.storage_path));
$$;
revoke all on function public.admin_discardable_archived_documents_v1(uuid[]) from public,anon,authenticated;
grant execute on function public.admin_discardable_archived_documents_v1(uuid[]) to service_role;

create function public.admin_expense_cancellation_dates_v1(ids uuid[]) returns table(id uuid,cancelled_at timestamptz)
language sql stable security definer set search_path='' as $$
  select ids.id,min(a.created_at) from (select distinct id from unnest(ids) as refs(id)) ids
    join public.admin_activity_log a on a.entity_id=ids.id::text
    where a.module='finance' and a.action='manual_position_cancelled' and a.entity_type='business_expense'
    group by ids.id;
$$;
revoke all on function public.admin_expense_cancellation_dates_v1(uuid[]) from public,anon,authenticated;
grant execute on function public.admin_expense_cancellation_dates_v1(uuid[]) to service_role;

-- Serialize path claims with cleanup, including imports that reuse a path.
create function public.guard_document_storage_claim_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.storage_path is null or (tg_op='UPDATE' and new.storage_path is not distinct from old.storage_path) then
    return new;
  end if;
  perform pg_catalog.pg_advisory_xact_lock(820820);
  if exists(select 1 from public.documents d where d.storage_path=new.storage_path
    and d.id<>new.id and d.cleanup_operation_id is not null) then
    raise exception 'document_cleanup_pending' using errcode='55000';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_document_storage_claim_v1() from public,anon,authenticated,service_role;
create trigger document_storage_claim_guard before insert or update of storage_path on public.documents
for each row execute function public.guard_document_storage_claim_v1();


-- Keep the existing Storage start, finish and retry protocol.
create or replace function public.guard_archived_document_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare reference_id uuid; archived timestamptz;
begin
  if tg_table_name='documents' then
    if old.archived_at is not null then
      if tg_op='UPDATE' then
        if old.cleanup_operation_id is null and new.cleanup_operation_id is not null
          and (to_jsonb(old)-'cleanup_operation_id')=(to_jsonb(new)-'cleanup_operation_id')
          and exists(select 1 from public.admin_activity_log a where a.module='documents' and a.action='document_cleanup_authorized'
            and a.entity_id=old.id::text and a.metadata->>'operation'=new.cleanup_operation_id::text
            and a.metadata->>'review'='owner-confirmed-unused-upload')
        then return new; end if;
      elsif old.cleanup_operation_id is not null
        and exists(select 1 from public.admin_activity_log a where a.module='documents' and a.action='document_cleanup_authorized'
          and a.entity_id=old.id::text and a.metadata->>'operation'=old.cleanup_operation_id::text
          and a.metadata->>'review'='owner-confirmed-unused-upload')
        and not exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=old.storage_path)
      then return old; end if;
      raise exception 'document_archived_read_only' using errcode='55000';
    end if;
  else
    for reference_id in
      select distinct id from unnest(array[
        case when tg_op<>'INSERT' then old.document_id end,
        case when tg_op<>'DELETE' then new.document_id end
      ]) as refs(id) where id is not null order by id
    loop
      select archived_at into archived from public.documents where id=reference_id for update;
      if archived is not null then
        raise exception 'document_archived_read_only' using errcode='55000';
      end if;
    end loop;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;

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
  identical_hash text;
  verified_copy boolean;
  discard_upload boolean;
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

  if op is null then
    reason:=btrim(review);
  else
    select a.metadata->>'review' into reason from public.admin_activity_log a
      where a.module='documents' and a.action='document_cleanup_authorized' and a.entity_id=target::text
        and a.metadata->>'operation'=op::text;
  end if;
  discard_upload:=coalesce(reason='owner-confirmed-unused-upload',false);
  if exists(select 1 from public.documents d where d.id<>target and d.storage_path=doc.storage_path)
  then raise exception 'document_cleanup_shared_file' using errcode='55000'; end if;
  if discard_upload and (not public.document_discardable_upload_v1(target)
    or (op is null and not exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=doc.storage_path)))
  then raise exception 'document_cleanup_review_required' using errcode='55000'; end if;
  if not discard_upload and doc.kind='other' and num_nonnulls(doc.currency,doc.issued_on,doc.issuer,doc.invoice_number,
    doc.gross_cents,doc.net_cents,doc.tax_cents,doc.payment_status,doc.note)>0
  then raise exception 'document_cleanup_protected_evidence' using errcode='55000'; end if;
  verified_copy:=coalesce(reason ~ '^byte-duplicate:[0-9a-f]{64}$',false);
  if (doc.file_sha256 is null and not verified_copy) or doc.storage_path is null
    or doc.storage_path !~ ('^'||target::text||'/original[.](pdf|jpg|png)$')
    or not exists(select 1 from storage.buckets where id='gloa-finance-documents' and not public)
  then raise exception 'document_cleanup_original_unverified' using errcode='55000'; end if;
  no_payment:=coalesce(starts_with(reason,'no-separate-payment | '),false);
  if no_payment then reason:=substr(reason,length('no-separate-payment | ')+1); end if;
  if reason is null or length(reason) not between 15 and 500 then
    raise exception 'document_cleanup_review_required' using errcode='22023';
  end if;
  proof_prefix:='synthetic-original:'||doc.file_sha256||' | ';
  duplicate_prefix:='duplicate-original:'||doc.file_sha256||':';
  if verified_copy then
    identical_hash:=substr(reason,length('byte-duplicate:')+1);
    select * into retained from public.documents where file_sha256=identical_hash and id<>target for update;
    retained_id:=retained.id;
    if doc.file_sha256 is not null or doc.mime_type is distinct from 'application/pdf' or doc.byte_size is null
      or doc.note is not null or retained.id is null or retained.kind<>doc.kind
      or retained.external_reference is not null or retained.cleanup_operation_id is not null
      or retained.mime_type is distinct from doc.mime_type or retained.byte_size is distinct from doc.byte_size
      or retained.storage_path is null or retained.storage_path<>retained.id::text||'/original.pdf'
      or doc.storage_path<>target::text||'/original.pdf'
      or not exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=retained.storage_path)
      or (op is null and not exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=doc.storage_path))
      or (doc.issuer is not null and lower(btrim(doc.issuer)) is distinct from lower(btrim(retained.issuer)))
      or (doc.invoice_number is not null and doc.invoice_number is distinct from retained.invoice_number)
      or (doc.issued_on is not null and doc.issued_on is distinct from retained.issued_on)
      or (doc.currency is not null and doc.currency is distinct from retained.currency)
      or (doc.gross_cents is not null and doc.gross_cents is distinct from retained.gross_cents)
      or (doc.net_cents is not null and doc.net_cents is distinct from retained.net_cents)
      or (doc.tax_cents is not null and doc.tax_cents is distinct from retained.tax_cents)
      or (doc.kind='expense_receipt' and num_nonnulls(retained.issuer,retained.invoice_number,
          retained.issued_on,retained.currency,retained.gross_cents)<5)
    then raise exception 'document_cleanup_duplicate_unverified' using errcode='55000'; end if;
  elsif starts_with(reason,duplicate_prefix) then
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
  elsif doc.kind='expense_receipt' and not discard_upload and not (
    starts_with(reason,proof_prefix) or starts_with(reason,'draft-original:'||doc.file_sha256||' | ')
  ) then raise exception 'document_cleanup_review_required' using errcode='22023'; end if;
  if doc.kind='expense_receipt' and not discard_upload and not verified_copy and length(btrim(substr(reason,position(' | ' in reason)+3))) not between 15 and 400
  then raise exception 'document_cleanup_review_required' using errcode='22023'; end if;
  if not discard_upload and doc.payment_status is not null and doc.payment_status<>'unpaid' and not no_payment
  then raise exception 'document_cleanup_payment_review_required' using errcode='55000'; end if;
  if verified_copy and exists(select 1 from public.admin_activity_log a where a.module='documents'
    and a.action='document_metadata_updated' and a.entity_type='document' and a.entity_id=target::text
    and (a.metadata->'changed') ? 'payment_status')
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
    if verified_copy and exists(select 1 from public.admin_activity_log a where a.module='finance'
      and a.entity_type='business_expense' and a.entity_id=expense.id::text and (
        a.action='expense_payment_status_changed'
        or (a.action='expense_updated' and ('paid' in (a.metadata#>>'{before,paymentStatus}',a.metadata#>>'{after,paymentStatus}')))
      ))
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
          and (not verified_copy or (e.occurred_on,e.gross_cents,e.vat_cents)
            is not distinct from (expense.occurred_on,expense.gross_cents,expense.vat_cents))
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
      perform public.record_admin_activity(actor,'documents','document_cleanup_authorized','document',target::text,
        case when discard_upload then 'Owner hat ungenutzten Upload zur Entfernung bestätigt' when verified_copy then 'Byte-identisches Original bleibt erhalten' else 'Aufbewahrungsfreiheit vom Owner geprüft' end,gen_random_uuid(),
        jsonb_build_object('operation',op,'review',btrim(review),'expense_id',expense.id,
          'retained_document_id',retained_id,'retained_expense_id',retained_expense));
      update public.documents set cleanup_operation_id=op where id=target;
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

create or replace function public.admin_remove_document_only_v1(actor uuid,target uuid,step text,operation uuid,verified_sha256 text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare doc public.documents;
begin
  if not exists(select 1 from public.admin_users where user_id=actor and is_active and role='owner') then
    raise exception 'document_cleanup_forbidden' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(820820);
  select * into strict doc from public.documents where id=target for update;
  if exists(select 1 from public.document_links where document_id=target)
    or exists(select 1 from public.document_owned_expenses where document_id=target) then
    if doc.cleanup_operation_id is not null or step is distinct from 'start' or operation is not null then
      raise exception 'document_cleanup_pending' using errcode='55000';
    end if;
    return public.admin_archive_document_v1(actor,target,null);
  end if;
  if doc.cleanup_operation_id is not null or public.document_discardable_upload_v1(target) then
    return public.admin_document_cleanup_v1(actor,target,step,
      case when doc.cleanup_operation_id is null then 'owner-confirmed-unused-upload' end,operation);
  end if;
  return public.admin_document_cleanup_confirmed_v1(actor,target,step,operation,verified_sha256);
end;
$$;
commit;
