begin;

-- Keep originals and recorded associations in the existing archive. Only
-- active documents claim a file hash or invoice identity for intake.
alter table public.documents drop constraint if exists documents_file_sha256_key;
drop index public.documents_invoice_identity;
create unique index documents_active_file_sha256
  on public.documents(file_sha256) where archived_at is null and file_sha256 is not null;
create unique index documents_invoice_identity
  on public.documents(lower(btrim(issuer)),lower(btrim(invoice_number)))
  where archived_at is null and issuer is not null and invoice_number is not null;

drop function public.admin_restore_document_v1(uuid,uuid);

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
  -- The legacy byte-copy proof identifies its retained original by hash alone.
  if verified_sha256 is not null and (select count(*) from public.documents
      where file_sha256=verified_sha256 and id<>target)>1 then
    verified_sha256:=null;
  end if;
  return public.admin_document_cleanup_confirmed_v1(actor,target,step,operation,verified_sha256);
end;
$$;

create or replace function public.admin_assign_expense_receipt_v1(
  p_actor uuid,p_document uuid,p_expense uuid,p_category text,p_order uuid,p_expected jsonb
) returns uuid language plpgsql security definer set search_path='' as $$
declare linked boolean; expense uuid; receipt public.documents;
begin
  perform pg_catalog.pg_advisory_xact_lock(820820);
  if not exists(select 1 from public.admin_users where user_id=p_actor and is_active and role in ('owner','admin'))
    then raise exception 'expense_receipt_forbidden' using errcode='42501'; end if;
  select * into receipt from public.documents where id=p_document for update;
  if receipt.archived_at is not null then
    raise exception 'expense_receipt_unavailable' using errcode='22023';
  end if;
  select exists(select 1 from public.document_links where document_id=p_document and subject_type='business_expense') into linked;
  -- Re-entry can coexist with retained evidence. Only a still-effective
  -- expense for that same invoice requires the existing-expense workflow.
  if p_expense is null and not linked and exists(
    select 1 from public.documents historical
    join public.document_links l on l.document_id=historical.id and l.subject_type='business_expense'
    join public.business_expenses e on e.id=l.subject_id
    where historical.archived_at is not null
      and (historical.file_sha256=receipt.file_sha256 or
        (lower(btrim(historical.issuer)),lower(btrim(historical.invoice_number)))=
        (lower(btrim(receipt.issuer)),lower(btrim(receipt.invoice_number))))
      and not public.accounting_is_cancelled_v1('business_expense',e.id)
  ) then raise exception 'expense_receipt_historical_expense_active' using errcode='23505'; end if;
  expense:=public.admin_assign_expense_receipt_untracked_v1(p_actor,p_document,p_expense,p_category,p_order,p_expected);
  if p_expense is null and not linked then
    insert into public.document_owned_expenses
      select p_document,e.id,to_jsonb(e) from public.business_expenses e where e.id=expense;
  end if;
  return expense;
end;
$$;

commit;
