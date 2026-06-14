-- 0056 — reservations.customer_phone nullable for walk-ups (#457)
-- =====================================================================
-- Admin-created walk-up reservations need no phone (and no name). This
-- migration makes customer_phone nullable so a host can book a party
-- without contact info. Paired with #458 manual-orders work using the
-- same pattern.
--
-- customer_name is already nullable per the schema.
-- customer_id is already nullable.
--
-- The RPC admin_create_reservation is updated (in situ in migration 0038,
-- or via a new version here if needed) to skip the customer upsert when
-- phone is blank and insert the reservation with phone/name/customer_id
-- all null. SMS dispatch is gated on phone presence.

alter table reservations
  alter column customer_phone drop not null;

comment on column reservations.customer_phone is
  'E.164 phone number for the customer (or null for walk-up reservations with no contact info).';

-- Ensure the check constraint on customer_phone still allows null.
alter table reservations
  drop constraint if exists reservations_customer_phone_e164_chk,
  add constraint reservations_customer_phone_e164_chk
    check (customer_phone is null or customer_phone ~ '^\+\d{8,15}$');

-- Update admin_create_reservation RPC to handle walk-ups with no phone (#457).
-- When phone is blank, skip customer upsert (leave customer_id null) and
-- insert reservation with phone/name/customer_id all null. Mirrors #458 approach.
drop function if exists admin_create_reservation(
  uuid, uuid, timestamptz, integer, text, text, text, text
);

create function admin_create_reservation(
  p_restaurant_id        uuid,
  p_location_id          uuid,
  p_requested_for        timestamptz,
  p_party_size           integer,
  p_customer_name        text,
  p_customer_phone       text,
  p_seating_preference   text default null,
  p_special_requests     text default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reservation_id  uuid;
  v_customer_id     uuid;
  v_rules           reservation_rules%rowtype;
  v_table_id        uuid;
  v_table_duration  smallint;
  v_availability    jsonb;
  v_has_phone       boolean;
  v_final_phone     text;
  v_final_name      text;
begin
  if p_restaurant_id is null then
    raise exception 'p_restaurant_id is required';
  end if;
  if p_location_id is null then
    raise exception 'p_location_id is required';
  end if;

  -- Walk-ups may have no phone; only required for certain paths (card,
  -- delivery) but those checks are admin/form-side per #457 + #458.
  v_has_phone := p_customer_phone is not null and btrim(p_customer_phone) != '';

  select * into v_rules
  from reservation_rules
  where location_id = p_location_id
  for update;

  if not found or not v_rules.reservations_enabled then
    raise exception 'Reservations are not enabled for this location';
  end if;

  v_availability := check_reservation_availability(
    p_location_id,
    p_requested_for,
    p_party_size,
    p_seating_preference
  );

  if not (v_availability->>'available')::boolean then
    raise exception 'Slot no longer available: %', v_availability::text;
  end if;

  v_table_id := find_available_table(
    p_location_id, p_requested_for, p_party_size, p_seating_preference
  );
  if v_table_id is null then
    raise exception 'No table available for the requested slot';
  end if;
  select duration_minutes into v_table_duration
  from dining_tables where id = v_table_id;

  -- Upsert customer only if phone is present (walk-in path: skip).
  v_final_phone := null;
  v_final_name := nullif(btrim(p_customer_name), '');
  if v_has_phone then
    insert into customers (restaurant_id, phone, name, last_seen_at)
    values (p_restaurant_id, p_customer_phone, v_final_name, now())
    on conflict (restaurant_id, phone) do update
      set name         = coalesce(customers.name, excluded.name),
          last_seen_at = excluded.last_seen_at
    returning id into v_customer_id;
    v_final_phone := p_customer_phone;
  else
    v_customer_id := null;
  end if;

  insert into reservations (
    restaurant_id, location_id,
    customer_id, customer_phone, customer_name,
    party_size, requested_for, duration_minutes,
    status, seating_preference, special_requests,
    table_id
  )
  values (
    p_restaurant_id, p_location_id,
    v_customer_id, v_final_phone, v_final_name,
    p_party_size, p_requested_for, v_table_duration,
    'confirmed', p_seating_preference, p_special_requests,
    v_table_id
  )
  returning id into v_reservation_id;

  return v_reservation_id;
end;
$$;

revoke all on function admin_create_reservation(uuid, uuid, timestamptz, integer, text, text, text, text) from public;
grant  execute on function admin_create_reservation(uuid, uuid, timestamptz, integer, text, text, text, text) to service_role;
