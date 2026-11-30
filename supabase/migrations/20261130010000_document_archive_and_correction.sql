begin;

alter table public.documents add column archived_at timestamptz;

create function public.guard_archived_document_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare reference_id uuid; archived timestamptz;
begin
  if tg_table_name='documents' then
    if old.archived_at is not null then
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
revoke all on function public.guard_archived_document_v1() from public,anon,authenticated,service_role;
create trigger archived_document_read_only before update or delete on public.documents
for each row execute function public.guard_archived_document_v1();
create trigger archived_document_link_read_only before insert or update or delete on public.document_links
for each row execute function public.guard_archived_document_v1();

create function public.admin_archive_document_v1(actor uuid,target uuid,verified_sha256 text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  doc public.documents;
  retained public.documents;
  origin public.document_owned_expenses;
  expense public.business_expenses;
  retained_expense uuid;
  correction boolean:=false;
  month_start date;
begin
  if not exists(select 1 from public.admin_users where user_id=actor and is_active and role='owner') then
    raise exception 'document_cleanup_forbidden' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(820820);
  select * into strict doc from public.documents where id=target for update;
  if doc.archived_at is not null then
    return jsonb_build_object('archived',true,'expense_cancelled',exists(
      select 1 from public.admin_activity_log a where a.module='documents' and a.action='document_archived'
        and a.entity_id=target::text and a.metadata->>'expense_cancelled'='true'));
  end if;
  if doc.cleanup_operation_id is not null or public.document_cleanup_retained_v1(target) then
    raise exception 'document_cleanup_pending' using errcode='55000';
  end if;

  -- Archiving preserves the original and every association. An accounting
  -- correction additionally needs positive evidence of a duplicate posting.
  if verified_sha256 ~ '^[0-9a-f]{64}$' and doc.kind='expense_receipt'
    and doc.file_sha256 is null and doc.external_reference is null
    and doc.storage_path=target::text||'/original.pdf' and doc.mime_type='application/pdf'
    and (doc.payment_status is null or doc.payment_status='unpaid')
    and not exists(select 1 from public.gloa_invoice_register where document_id=target)
    and not exists(select 1 from public.creator_payout_events where evidence_document_id=target)
    and not exists(select 1 from public.manual_b2b_deliveries where proof_id=target)
    and not exists(select 1 from public.document_links where document_id=target and subject_type<>'business_expense')
    and not exists(select 1 from public.admin_activity_log where module='documents' and action='document_metadata_updated'
      and entity_id=target::text and (metadata->'changed') ? 'payment_status')
  then
    select * into retained from public.documents where file_sha256=verified_sha256 and id<>target for update;
    select * into origin from public.document_owned_expenses where document_id=target;
    select * into expense from public.business_expenses where id=origin.expense_id for update;
    if retained.kind='expense_receipt' and retained.archived_at is null and retained.cleanup_operation_id is null
      and retained.external_reference is null and retained.storage_path=retained.id::text||'/original.pdf'
      and retained.mime_type='application/pdf' and retained.byte_size=doc.byte_size
      and exists(select 1 from storage.buckets where id='gloa-finance-documents' and not public)
      and exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=doc.storage_path)
      and exists(select 1 from storage.objects where bucket_id='gloa-finance-documents' and name=retained.storage_path)
      and num_nonnulls(retained.issuer,retained.invoice_number,retained.issued_on,retained.currency,retained.gross_cents)=5
      and (doc.issuer is null or lower(btrim(doc.issuer))=lower(btrim(retained.issuer)))
      and (doc.invoice_number is null or doc.invoice_number=retained.invoice_number)
      and (doc.issued_on is null or doc.issued_on=retained.issued_on)
      and (doc.net_cents is null or doc.net_cents=retained.net_cents)
      and (doc.tax_cents is null or doc.tax_cents=retained.tax_cents)
      and doc.currency='EUR' and retained.currency=doc.currency and expense.gross_cents=retained.gross_cents
      and doc.gross_cents=expense.gross_cents
      and expense.category='general' and expense.payment_status='open'
      and num_nonnulls(expense.order_id,expense.b2b_delivery_id,expense.creator_commission_id,expense.ugc_assignment_id)=0
      and (to_jsonb(expense)-'updated_at')=(origin.original_expense-'updated_at')
      and not public.accounting_is_cancelled_v1('business_expense',expense.id)
      and exists(select 1 from public.document_links where document_id=target and subject_type='business_expense' and subject_id=expense.id)
      and not exists(select 1 from public.document_links where (document_id=target and subject_id<>expense.id)
        or (subject_type='business_expense' and subject_id=expense.id and document_id<>target))
      and not exists(select 1 from public.finance_sync_sources where expense_id=expense.id)
      and not exists(select 1 from public.direct_cost_coverage where business_expense_id=expense.id)
      and not exists(select 1 from public.admin_activity_log where module='finance' and entity_type='business_expense'
        and entity_id=expense.id::text and action in ('expense_payment_status_changed','expense_updated'))
    then
      month_start:=date_trunc('month',expense.occurred_on::timestamp)::date;
      if not exists(select 1 from public.general_cost_period_coverage where period_start=month_start)
        and not exists(select 1 from public.finance_sync_periods where month=month_start and status='closed') then
        select e.id into retained_expense from public.document_links l join public.business_expenses e on e.id=l.subject_id
          where l.document_id=retained.id and l.subject_type='business_expense' and e.id<>expense.id
          and (e.occurred_on,e.gross_cents,e.vat_cents) is not distinct from (expense.occurred_on,expense.gross_cents,expense.vat_cents)
          and not public.accounting_is_cancelled_v1('business_expense',e.id) for update of e;
        if retained_expense is not null then
          correction:=public.admin_cancel_manual_position_v1(actor,'business_expense',expense.id,
            'Doppelte Ausgabenerfassung zu archiviertem PDF '||target::text||'; Originalbeleg '||retained.id::text||' bleibt erhalten.');
        end if;
      end if;
    end if;
  end if;

  update public.documents set archived_at=clock_timestamp() where id=target;
  perform public.record_admin_activity(actor,'documents','document_archived','document',target::text,
    'Dokument aus aktiver Verwaltung archiviert',gen_random_uuid(),
    jsonb_build_object('expense_cancelled',correction,'expense_id',case when correction then expense.id end,
      'retained_document_id',case when correction then retained.id end));
  return jsonb_build_object('archived',true,'expense_cancelled',correction);
end;
$$;
revoke all on function public.admin_archive_document_v1(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.admin_archive_document_v1(uuid,uuid,text) to service_role;
commit;
