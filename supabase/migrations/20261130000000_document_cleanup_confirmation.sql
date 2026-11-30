begin;

-- A confirmation is consent to delete, not a statement about the provenance of a file.
create function public.admin_document_cleanup_confirmed_v1(actor uuid,target uuid,step text,operation uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  doc public.documents;
begin
  if not exists(select 1 from public.admin_users where user_id=actor and is_active and role='owner') then
    raise exception 'document_cleanup_forbidden' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(820820);
  select * into strict doc from public.documents where id=target for update;

  -- The existing cleanup validates the recorded authorization and owns Storage recovery.
  if doc.cleanup_operation_id is not null then
    return public.admin_document_cleanup_v1(actor,target,step,null,operation);
  end if;
  if step is distinct from 'start' or operation is not null then
    raise exception 'document_cleanup_operation_mismatch' using errcode='55000';
  end if;
  if public.document_cleanup_retained_v1(target) then
    raise exception 'document_cleanup_retained_original' using errcode='55000';
  end if;
  if doc.kind not in ('other','expense_receipt') or doc.external_reference is not null
    or exists(select 1 from public.gloa_invoice_register where document_id=target)
    or exists(select 1 from public.creator_payout_events where evidence_document_id=target)
    or exists(select 1 from public.manual_b2b_deliveries where proof_id=target)
  then raise exception 'document_cleanup_protected_evidence' using errcode='55000'; end if;
  if exists(select 1 from public.document_links where document_id=target)
    or exists(select 1 from public.document_owned_expenses where document_id=target)
  then raise exception 'document_cleanup_draft_linked' using errcode='55000'; end if;

  -- An empty registration with no original or business data is the only fresh
  -- case with positive, machine-verifiable evidence in the existing data model.
  if doc.kind <> 'other'
    or doc.storage_path is distinct from target::text||'/original.pdf'
      and doc.storage_path is distinct from target::text||'/original.jpg'
      and doc.storage_path is distinct from target::text||'/original.png'
    or num_nonnulls(doc.file_sha256,doc.mime_type,doc.byte_size,
    doc.currency,doc.issued_on,doc.issuer,doc.invoice_number,doc.gross_cents,doc.net_cents,doc.tax_cents,
    doc.payment_status,doc.note)>0
    or exists(select 1 from storage.objects where bucket_id='gloa-finance-documents'
      and starts_with(name,target::text||'/'))
    or not exists(select 1 from public.admin_activity_log a where a.module='documents'
      and a.action='document_registered' and a.entity_type='document' and a.entity_id=target::text)
    or exists(select 1 from public.admin_activity_log a where a.module='documents'
      and a.action in ('document_uploaded','document_metadata_updated','document_linked')
      and a.entity_type='document' and a.entity_id=target::text)
  then raise exception 'document_cleanup_review_required' using errcode='55000'; end if;

  delete from public.documents where id=target;
  perform public.record_admin_activity(actor,'documents','document_cleanup_completed','document',target::text,
    'Leere Dokumentregistrierung entfernt',gen_random_uuid(),
    jsonb_build_object('basis','empty_registration_without_original_or_business_data'));
  return jsonb_build_object('completed',true,'expense_removed',false);
end;
$$;
revoke all on function public.admin_document_cleanup_confirmed_v1(uuid,uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.admin_document_cleanup_confirmed_v1(uuid,uuid,text,uuid) to service_role;
commit;
