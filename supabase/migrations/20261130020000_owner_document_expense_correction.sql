begin;

-- This decision must run under the same locks as cleanup and expense assignment.
create function public.admin_remove_document_only_v1(actor uuid,target uuid,step text,operation uuid,verified_sha256 text)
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
  return public.admin_document_cleanup_confirmed_v1(actor,target,step,operation,verified_sha256);
end;
$$;
revoke all on function public.admin_remove_document_only_v1(uuid,uuid,text,uuid,text) from public,anon,authenticated;
grant execute on function public.admin_remove_document_only_v1(uuid,uuid,text,uuid,text) to service_role;

create function public.admin_correct_document_expense_v1(actor uuid,target uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  doc public.documents;
  expense public.business_expenses;
  origin public.document_owned_expenses;
  linked_expense uuid;
  month_start date;
begin
  if not exists(select 1 from public.admin_users where user_id=actor and is_active and role='owner') then
    raise exception 'document_cleanup_forbidden' using errcode='42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(820820);
  select * into strict doc from public.documents where id=target for update;
  if doc.cleanup_operation_id is not null or public.document_cleanup_retained_v1(target) then
    raise exception 'document_cleanup_pending' using errcode='55000';
  end if;
  if doc.archived_at is not null and exists(select 1 from public.admin_activity_log a
    where a.module='documents' and a.action='document_expense_corrected' and a.entity_type='document' and a.entity_id=target::text) then
    return jsonb_build_object('archived',true,'expense_cancelled',true);
  end if;
  if doc.kind<>'expense_receipt' or doc.external_reference is not null
    or exists(select 1 from public.document_links where document_id=target and subject_type<>'business_expense')
    or exists(select 1 from public.gloa_invoice_register where document_id=target)
    or exists(select 1 from public.creator_payout_events where evidence_document_id=target)
    or exists(select 1 from public.manual_b2b_deliveries where proof_id=target)
  then raise exception 'document_correction_protected_evidence' using errcode='55000'; end if;
  select subject_id into linked_expense from public.document_links
    where document_id=target and subject_type='business_expense';
  select * into expense from public.business_expenses where id=linked_expense for update;
  if expense.id is null or exists(select 1 from public.document_links l where
    (l.document_id=target and l.subject_id<>expense.id)
    or (l.subject_type='business_expense' and l.subject_id=expense.id and l.document_id<>target))
  then raise exception 'document_correction_independent_expense' using errcode='55000'; end if;
  select * into origin from public.document_owned_expenses where document_id=target;
  if origin.expense_id is not null then
    if origin.expense_id<>expense.id or
       (origin.original_expense-array['payment_status','channel','updated_at'])
         is distinct from (to_jsonb(expense)-array['payment_status','channel','updated_at'])
    then raise exception 'document_correction_independent_expense' using errcode='55000'; end if;
  elsif not exists(
    select 1 from public.admin_activity_log a join public.admin_activity_log b on a.xmin=b.xmin and a.created_at=b.created_at
    where a.xmin::text not in ('0','1','2') and a.module='finance' and a.action='expense_recorded'
      and a.entity_type='business_expense' and a.entity_id=expense.id::text
      and b.module='documents' and b.action='document_linked' and b.entity_type='document' and b.entity_id=target::text
      and b.metadata->>'subject_type'='business_expense' and b.metadata->>'subject_id'=expense.id::text
      and a.metadata-array['paymentStatus','channel']=jsonb_build_object('occurredOn',expense.occurred_on,'category',expense.category,
        'description',expense.description,'grossCents',expense.gross_cents,'vatCents',expense.vat_cents,
        'orderId',expense.order_id,'vendor',expense.vendor,'note',expense.note,'recordedBy',expense.created_by)
  ) then raise exception 'document_correction_independent_expense' using errcode='55000'; end if;
  if expense.category<>'general'
    or num_nonnulls(expense.order_id,expense.b2b_delivery_id,expense.creator_commission_id,expense.ugc_assignment_id)>0
    or exists(select 1 from public.finance_sync_sources where expense_id=expense.id)
    or exists(select 1 from public.direct_cost_coverage where business_expense_id=expense.id)
  then raise exception 'document_correction_protected_evidence' using errcode='55000'; end if;
  month_start:=date_trunc('month',expense.occurred_on::timestamp)::date;
  if exists(select 1 from public.general_cost_period_coverage where period_start=month_start)
    or exists(select 1 from public.finance_sync_periods where month=month_start and status='closed')
  then raise exception 'document_cleanup_period_protected' using errcode='55000'; end if;
  if public.accounting_is_cancelled_v1('business_expense',expense.id) then
    raise exception 'document_correction_expense_already_cancelled' using errcode='55000';
  end if;

  perform public.admin_cancel_manual_position_v1(actor,'business_expense',expense.id,
    'Owner hat die zugehörige manuelle GLOA-Ausgabenerfassung ausdrücklich als fehlerhaft bestätigt.');
  perform public.admin_archive_document_v1(actor,target,null);
  perform public.record_admin_activity(actor,'documents','document_expense_corrected','document',target::text,
    'Owner-Entscheidung zur fehlerhaften Ausgabenerfassung',gen_random_uuid(),
    jsonb_build_object('expense_id',expense.id,'previous_payment_status',expense.payment_status,
      'decision','owner_confirmed_erroneous_expense'));
  return jsonb_build_object('archived',true,'expense_cancelled',true);
end;
$$;
revoke all on function public.admin_correct_document_expense_v1(uuid,uuid) from public,anon,authenticated;
grant execute on function public.admin_correct_document_expense_v1(uuid,uuid) to service_role;
commit;
