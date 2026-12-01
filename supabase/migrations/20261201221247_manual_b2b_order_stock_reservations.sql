begin;


create table public.manual_b2b_stock_holds (
  order_item_id uuid primary key references public.order_items(id) on delete restrict,
  item_id uuid not null references public.inventory_items(id) on delete restrict,
  reserved_units integer not null check (reserved_units > 0),
  remaining_units integer not null check (remaining_units between 0 and reserved_units)
);

create index manual_b2b_stock_holds_item on public.manual_b2b_stock_holds(item_id) where remaining_units > 0;
alter table public.manual_b2b_stock_holds enable row level security;
revoke all on public.manual_b2b_stock_holds from public, anon, authenticated, service_role;
grant select on public.manual_b2b_stock_holds to service_role;

create function public.matcha_reserved_units(p_item uuid) returns bigint
language sql stable security definer set search_path='' as $$
  select coalesce(sum(r.units),0)::bigint from (
    select units from public.matcha_checkout_reservations where item_id=p_item and state='held'
    union all
    select units from public.matcha_b2b_delivery_reservations where item_id=p_item and state='held'
    union all
    select remaining_units from public.manual_b2b_stock_holds where item_id=p_item and remaining_units>0
  ) r
$$;

revoke all on function public.matcha_reserved_units(uuid) from public, anon, authenticated, service_role;

create function public.sync_manual_b2b_stock_hold() returns trigger
language plpgsql security definer set search_path='' as $$
declare position record;
begin
  if new.manual_b2b is null then return new; end if;
  if new.status = 'cancelled' then
    if old.status='cancelled' then return new; end if;
    perform 1 from public.inventory_items i where i.id in (
      select h.item_id from public.manual_b2b_stock_holds h
      join public.order_items l on l.id=h.order_item_id where l.order_id=new.id and h.remaining_units>0
    ) order by i.id for update;
    update public.manual_b2b_stock_holds h set remaining_units=0
      from public.order_items l where l.id=h.order_item_id and l.order_id=new.id and h.remaining_units>0;
    return new;
  end if;
  if new.status <> 'confirmed' then return new; end if;
  perform public.require_release_writes_v1('matcha_lot_release_writes_enabled');
  perform 1 from public.inventory_items i where i.sku in (
    select l.sku from public.order_items l where l.order_id=new.id
      and l.sku in ('GLOA-MATCHA-30G','GLOA-MATCHA-50G','GLOA-MATCHA-100G','GLOA-MATCHA-B2B-500G')
  ) order by i.id for update;
  for position in
    select l.id, l.quantity-sent.units as quantity, i.id as item_id, i.current_quantity, i.unit, i.is_active
    from public.order_items l left join public.inventory_items i on i.sku=l.sku
    cross join lateral (select coalesce(sum(d.units),0)::integer units
      from public.manual_b2b_deliveries d where d.order_item_id=l.id) sent
    where l.order_id=new.id and l.sku in
      ('GLOA-MATCHA-30G','GLOA-MATCHA-50G','GLOA-MATCHA-100G','GLOA-MATCHA-B2B-500G')
      and l.quantity>sent.units
      and not exists(select 1 from public.manual_b2b_stock_holds h where h.order_item_id=l.id)
    order by l.id
  loop
    if position.item_id is null or not position.is_active or lower(position.unit) not in ('stück','stueck')
      or position.current_quantity is null or position.current_quantity<>trunc(position.current_quantity)
      or position.current_quantity < position.quantity+public.matcha_reserved_units(position.item_id)
    then raise exception 'manual_b2b_stock_unavailable'; end if;
    insert into public.manual_b2b_stock_holds(order_item_id,item_id,reserved_units,remaining_units)
      values(position.id,position.item_id,position.quantity,position.quantity);
  end loop;
  return new;
end;
$$;

revoke all on function public.sync_manual_b2b_stock_hold() from public, anon, authenticated, service_role;
create trigger sync_manual_b2b_stock_hold after update of status on public.orders
  for each row when (new.manual_b2b is not null) execute function public.sync_manual_b2b_stock_hold();

-- A repeated confirmation also allows an already confirmed pre-release
-- order to reserve its undelivered units without changing its identity.
do $$
declare definition text:=pg_get_functiondef('public.admin_manual_b2b_order_v1(uuid,uuid,text,jsonb)'::regprocedure);
  previous constant text:='if (action=''confirm'' and existing.status=''confirmed'') or (action=''cancel'' and existing.status=''cancelled'') then return target; end if;';
  amended constant text:='if action=''confirm'' and existing.status=''confirmed'' then
      if exists(select 1 from public.order_items l where l.order_id=target and l.sku in
        (''GLOA-MATCHA-30G'',''GLOA-MATCHA-50G'',''GLOA-MATCHA-100G'',''GLOA-MATCHA-B2B-500G'')
        and l.quantity>(select coalesce(sum(d.units),0) from public.manual_b2b_deliveries d where d.order_item_id=l.id)
        and not exists(select 1 from public.manual_b2b_stock_holds h where h.order_item_id=l.id))
      then update public.orders set status=''confirmed'' where id=target; end if;
      return target;
    end if;
    if action=''cancel'' and existing.status=''cancelled'' then return target; end if;';
begin
  if cardinality(string_to_array(definition,previous))<>2 then raise exception 'manual_b2b_order_contract_changed'; end if;
  execute replace(definition,previous,amended);
end;
$$;


create or replace function public.hold_matcha_attempt_stock_v1(target uuid, due_delivery boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare a public.checkout_attempts; lines jsonb; item record;
begin
  select * into strict a from public.checkout_attempts where id=target for update;
  -- Stripe idempotency keys have finite retention. Stale attempts cannot start another session.
  if due_delivery then
    if a.status<>'paid' or not coalesce(
      (a.subscription_id is not null and a.stripe_invoice_id is not null)
      or (a.annual_plan_id is not null and a.annual_delivery_number is not null),false)
    then return false; end if;
  elsif a.status not in ('created','stripe_session_created') or a.created_at <= now()-interval '30 minutes'
     or (a.subscription_id is not null and not exists (select 1 from public.matcha_first_checkout where attempt_id=target and kind='subscription')) or a.annual_plan_id is not null
  then return false; end if;
  if exists(select 1 from public.matcha_checkout_reservations where attempt_id=target) then
    return not exists(select 1 from public.matcha_checkout_reservations where attempt_id=target and state<>'held');
  end if;
  if jsonb_typeof(a.items_snapshot) is distinct from 'array' or jsonb_array_length(a.items_snapshot)=0 then return false; end if;
  select jsonb_agg(to_jsonb(x)) into lines from (
    select i.id, sum(l.quantity)::integer units
    from jsonb_to_recordset(a.items_snapshot) l("variantId" uuid,sku text,quantity integer)
    left join public.product_variants v on v.id=l."variantId" and v.sku=l.sku and v.is_active
      and v.sku in ('GLOA-MATCHA-30G','GLOA-MATCHA-50G','GLOA-MATCHA-100G')
    left join public.inventory_items i on i.id=v.inventory_item_id and i.sku=v.sku
    group by i.id
  ) x;
  if exists(select 1 from jsonb_to_recordset(a.items_snapshot) l(quantity integer) where quantity is null or quantity<=0)
     or exists(select 1 from jsonb_to_recordset(lines) l(id uuid,units integer) where id is null or units is null)
  then return false; end if;

  -- All reservations and physical movements serialize on the same item locks.
  perform 1 from public.inventory_items where id in (select l.id from jsonb_to_recordset(lines) l(id uuid))
    order by id for update;
  for item in select i.*,l.units from jsonb_to_recordset(lines) l(id uuid,units integer)
    join public.inventory_items i on i.id=l.id
  loop
    if not item.is_active or lower(item.unit) not in ('stück','stueck')
      or item.current_quantity is null or item.current_quantity<>trunc(item.current_quantity)
      or item.current_quantity < item.units + public.matcha_reserved_units(item.id)
    then return false; end if;
  end loop;
  insert into public.matcha_checkout_reservations(attempt_id,item_id,units)
    select target,l.id,l.units from jsonb_to_recordset(lines) l(id uuid,units integer);
  return true;
end;
$$;

create or replace function public.admin_matcha_b2b_delivery_v1(actor uuid,target uuid,action text) returns text
language plpgsql security definer set search_path='' as $$
declare d public.b2b_deliveries; item public.inventory_items; h public.matcha_b2b_delivery_reservations; agreement uuid;
begin
  if not exists(select 1 from public.admin_users where user_id=actor and is_active and role in ('owner','admin'))
  then raise exception 'inventory_b2b_forbidden' using errcode='42501'; end if;
  if action is null or action not in ('reserve','dispatch') then raise exception 'inventory_b2b_action_invalid'; end if;
  select supply_agreement_id into strict agreement from public.b2b_deliveries where id=target;
  perform 1 from public.b2b_supply_agreements where id=agreement for update;
  select * into strict d from public.b2b_deliveries where id=target for update;
  select * into h from public.matcha_b2b_delivery_reservations where delivery_id=target for update;
  if d.supply_agreement_id<>agreement then raise exception 'inventory_b2b_delivery_changed'; end if;
  if action='dispatch' and h.state='shipped' and d.status in ('dispatched','delivered')
  then return 'already_dispatched'; end if;
  if d.status<>'scheduled' or d.resolved_at is null or d.scheduled_for>now()
      or d.cancelled_at is not null or not public.matcha_b2b_payment_verified_v1(target)
  then raise exception 'inventory_b2b_delivery_not_released'; end if;
  if action='reserve' then
    if h.state='held' and h.units=d.quantity_packs then return 'already_reserved'; end if;
    select * into item from public.inventory_items where sku='GLOA-MATCHA-B2B-500G' for update;
    if item.id is null or not item.is_active or lower(item.unit) not in ('stück','stueck')
      or item.current_quantity is null or item.current_quantity<>trunc(item.current_quantity)
      or item.current_quantity<d.quantity_packs+public.matcha_reserved_units(item.id)
    then raise exception 'inventory_b2b_stock_unavailable'; end if;
    insert into public.matcha_b2b_delivery_reservations(delivery_id,item_id,units)
    values(target,item.id,d.quantity_packs)
    on conflict(delivery_id) do update set item_id=excluded.item_id,units=excluded.units,state='held',dispatch_actor=null
    where matcha_b2b_delivery_reservations.state='released';
    if not found then raise exception 'inventory_b2b_reservation_changed'; end if;
    perform public.record_admin_activity(actor,'inventory','b2b_stock_reserved','b2b_delivery',target::text,
      '500-g-Einheiten für B2B-Lieferung reserviert',gen_random_uuid(),jsonb_build_object('units',d.quantity_packs));
    return 'reserved';
  end if;
  if h.state is distinct from 'held' or h.units<>d.quantity_packs
  then raise exception 'inventory_b2b_reservation_required'; end if;
  update public.matcha_b2b_delivery_reservations set dispatch_actor=actor where delivery_id=target;
  update public.b2b_deliveries set status='dispatched',dispatched_at=now() where id=target;
  perform public.record_admin_activity(actor,'inventory','b2b_stock_dispatched','b2b_delivery',target::text,
    'Tatsächlicher B2B-Versand bestätigt',h.shipment_operation,jsonb_build_object('units',h.units));
  return 'dispatched';
end;
$$;

create or replace function public.reserve_matcha_first_checkout(target uuid, checkout_kind text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  a public.checkout_attempts;
  agreement public.b2b_supply_agreements;
  item public.inventory_items;
begin
  select * into strict a from public.checkout_attempts where id=target for update;
  if checkout_kind is null or checkout_kind not in ('subscription','annual','b2b')
     or a.status not in ('created','stripe_session_created')
     or a.created_at <= now()-interval '30 minutes'
     or a.stripe_invoice_id is not null or a.annual_delivery_number is not null
     or ((checkout_kind='subscription') is distinct from (a.subscription_id is not null))
  then return false; end if;

  insert into public.matcha_first_checkout(attempt_id,kind) values(target,checkout_kind)
  on conflict(attempt_id) do nothing;
  if not exists (select from public.matcha_first_checkout where attempt_id=target
      and kind=checkout_kind and not transferred)
  then return false; end if;

  if checkout_kind='annual' and not exists (select 1 from public.annual_plans where payment_checkout_attempt_id=target)
  then return false; end if;
  if checkout_kind <> 'b2b' then
    return public.hold_matcha_attempt_stock_v1(target,false);
  end if;

  select * into agreement from public.b2b_supply_agreements where checkout_attempt_id=target;
  if agreement.id is null or agreement.status <> 'pending' or agreement.pack_grams <> 500
     or agreement.quantity_packs is null or agreement.quantity_packs <= 0
  then return false; end if;
  if exists(select from public.matcha_checkout_reservations where attempt_id=target) then
    return exists(select from public.matcha_checkout_reservations r
      join public.inventory_items i on i.id=r.item_id
      where r.attempt_id=target and r.state='held' and r.units=agreement.quantity_packs and i.sku='GLOA-MATCHA-B2B-500G');
  end if;

  select * into item from public.inventory_items where sku='GLOA-MATCHA-B2B-500G' for update;
  if item.id is null or not item.is_active or lower(item.unit) not in ('stück','stueck')
     or item.current_quantity is null or item.current_quantity<>trunc(item.current_quantity)
     or item.current_quantity<agreement.quantity_packs
       +public.matcha_reserved_units(item.id)
  then return false; end if;

  insert into public.matcha_checkout_reservations(attempt_id,item_id,units)
  values(target,item.id,agreement.quantity_packs);
  return true;
end;
$$;

create or replace function public.guard_matcha_physical_stock_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.sku in ('GLOA-MATCHA-RAW','GLOA-MATCHA-30G','GLOA-MATCHA-50G','GLOA-MATCHA-100G','GLOA-MATCHA-B2B-500G')
    and (new.current_quantity<0 or
      (new.sku<>'GLOA-MATCHA-RAW' and new.current_quantity<>trunc(new.current_quantity)))
  then raise exception 'inventory_invalid_matcha_balance'; end if;
  if tg_op='UPDATE' and old.sku='GLOA-MATCHA-B2B-500G' and new.current_quantity <
       coalesce((select sum(units) from public.matcha_checkout_reservations where item_id=old.id and state='held'),0)
       +coalesce((select sum(units) from public.matcha_b2b_delivery_reservations where item_id=old.id and state='held'),0)
  then raise exception 'inventory_b2b_stock_is_reserved'; end if;
  if tg_op='UPDATE' and exists(select 1 from public.matcha_checkout_reservations where item_id=old.id and state='held')
    and (not new.is_active or new.current_quantity is null or new.unit is distinct from old.unit
      or new.sku is distinct from old.sku
      or new.current_quantity < (select sum(units) from public.matcha_checkout_reservations where item_id=old.id and state='held'))
  then raise exception 'inventory_stock_is_reserved'; end if;
  if tg_op='UPDATE' and exists(select 1 from public.manual_b2b_stock_holds where item_id=old.id and remaining_units>0)
    and (not new.is_active or new.current_quantity is null or new.unit is distinct from old.unit
      or new.sku is distinct from old.sku or new.current_quantity < public.matcha_reserved_units(old.id))
  then raise exception 'inventory_manual_b2b_stock_is_reserved'; end if;
  return new;
end;
$$;

create or replace function public.read_matcha_checkout_stock_v1(ids uuid[])
returns table (item_id uuid, physical numeric, reserved bigint, available numeric)
language sql stable security definer set search_path='' as $$
  select i.id,i.current_quantity,h.units,i.current_quantity-h.units
  from public.inventory_items i
  cross join lateral (select public.matcha_reserved_units(i.id) units) h
  where i.id=any(ids) and i.sku in ('GLOA-MATCHA-30G','GLOA-MATCHA-50G','GLOA-MATCHA-100G','GLOA-MATCHA-B2B-500G')
$$;

create or replace function public.record_manual_b2b_delivery_v1(actor uuid,target uuid,operation uuid,line_id uuid,lot uuid,proof uuid,
  amount integer,delivered_on date,recipient text,reference text)
returns uuid language plpgsql security definer set search_path='' as $$
declare
  sale public.orders;
  line public.order_items;
  item public.inventory_items;
  evidence public.documents;
  prior public.manual_b2b_deliveries;
  outcome jsonb;
  held integer;
begin
  if not exists(select 1 from public.admin_users where user_id=actor and is_active and role='owner')
  then raise exception 'manual_b2b_delivery_forbidden' using errcode='42501'; end if;
  perform public.require_creator_b2b_release_writes_v1();
  perform public.require_release_writes_v1('matcha_lot_release_writes_enabled');
  if operation is null or amount is null or amount not between 1 and 10000
    or delivered_on is null or delivered_on>(now() at time zone 'Europe/Berlin')::date
    or length(coalesce(btrim(recipient),'')) not between 2 and 80
    or length(coalesce(btrim(reference),'')) not between 3 and 80
  then raise exception 'manual_b2b_delivery_invalid'; end if;
  select * into strict sale from public.orders where id=target for update;
  select * into prior from public.manual_b2b_deliveries where id=operation;
  if found then
    if (prior.order_id,prior.order_item_id,prior.receipt_id,prior.proof_id,prior.units,prior.occurred_on,prior.recipient,prior.reference)
      is distinct from (target,line_id,lot,proof,amount,delivered_on,btrim(recipient),btrim(reference))
    then raise exception 'manual_b2b_delivery_conflict'; end if;
    return operation;
  end if;
  if sale.manual_b2b is null or sale.status<>'confirmed' or sale.cancelled_at is not null
    or coalesce(sale.manual_b2b->>'delivery','') not in ('personal','pickup','carrier')
    or delivered_on < (sale.manual_b2b->'request'->>'orderedOn')::date
    or coalesce((select sum(gross_cents) from public.financial_events
        where order_id=target and kind='manual_b2b_payment'),0)<sale.total_gross_cents
    or exists(select 1 from public.financial_events where order_id=target and kind='refund')
    then raise exception 'manual_b2b_delivery_payment_unconfirmed'; end if;
  select * into strict line from public.order_items where id=line_id and order_id=target;
  if line.sku not in ('GLOA-MATCHA-30G','GLOA-MATCHA-50G','GLOA-MATCHA-100G','GLOA-MATCHA-B2B-500G')
    or amount+coalesce((select sum(units) from public.manual_b2b_deliveries where order_item_id=line_id),0)>line.quantity
  then raise exception 'manual_b2b_delivery_units_invalid'; end if;
  select * into strict evidence from public.documents where id=proof for update;
  if evidence.kind not in ('other','b2b_document') or evidence.cleanup_operation_id is not null
    or evidence.file_sha256 is null or evidence.storage_path !~ ('^'||proof::text||'/original[.](pdf|jpg|png)$')
    or not exists(select 1 from storage.buckets b join storage.objects o on o.bucket_id=b.id
        where b.id='gloa-finance-documents' and not b.public and o.name=evidence.storage_path)
    or exists(select 1 from public.document_links where document_id=proof and not(subject_type='order' and subject_id=target))
  then raise exception 'manual_b2b_delivery_document_invalid'; end if;
  select * into item from public.inventory_items where sku=line.sku and is_active for update;
  select remaining_units into held from public.manual_b2b_stock_holds where order_item_id=line_id and item_id=item.id for update;
  if held is null or held<amount then raise exception 'manual_b2b_delivery_reservation_missing'; end if;
  if item.id is null or item.current_quantity is null or item.current_quantity<>trunc(item.current_quantity)
    or item.current_quantity<public.matcha_reserved_units(item.id)
    or not exists(select 1 from public.matcha_lots l join public.inventory_movements m on m.id=l.receipt_id
              where l.receipt_id=lot and l.lot_kind='packed' and m.inventory_item_id=item.id)
  then raise exception 'manual_b2b_delivery_stock_unavailable'; end if;
  insert into public.manual_b2b_deliveries(id,order_id,order_item_id,inventory_item_id,receipt_id,proof_id,
    occurred_on,units,method,recipient,reference,actor)
    values(operation,target,line_id,item.id,lot,proof,delivered_on,amount,sale.manual_b2b->>'delivery',
           btrim(recipient),btrim(reference),actor);
  insert into public.matcha_lot_picks(movement_operation,actor,receipt_quantities)
    values(operation,actor,jsonb_build_object(lot::text,amount));
  update public.manual_b2b_stock_holds set remaining_units=remaining_units-amount where order_item_id=line_id;
  outcome:=public.record_inventory_movement(operation,item.id,amount,'withdrawal','b2b',
    p_reference=>target::text,p_allow_negative=>false);
  if outcome->>'result' is distinct from 'recorded' then raise exception 'manual_b2b_movement_failed'; end if;
  insert into public.document_links(document_id,subject_type,subject_id) values(proof,'order',target)
    on conflict do nothing;
  perform public.record_admin_activity(actor,'fulfillment','manual_b2b_delivery_recorded','order',target::text,
    'Manual B2B handover documented',operation,jsonb_build_object('units',amount,'line',line_id,'proof',proof));
  return operation;
end;
$$;

commit;
