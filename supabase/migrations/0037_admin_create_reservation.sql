-- 0037 — admin_create_reservation RPC (#344)
-- =====================================================================
-- Mirrors vapi_create_reservation (migration 0010) but with explicit
-- context params instead of pulling restaurant_id / location_id /
-- customer_phone from a voice_calls row. Lets the admin manual-entry
-- Edge Function (admin_create_manual_reservation) create a confirmed
-- reservation directly from staff input, parallel to how
-- admin_create_manual_order parallels finalize_voice_order.
--
-- Same SECURITY DEFINER + service-role-only grant + lock + customer
-- upsert + availability re-check pattern as the voice path. Diverges
-- only in the input shape — `vapi_call_id` is left null on the inserted
-- row to mark this as admin-created (not voice-created).
--
-- No `created_by_staff_id` arg: there's no column on `reservations` to
-- persist it today, and the YAGNI rule (CLAUDE.md "Don't add features
-- for hypothetical future requirements") says don't ship dead
-- parameters. If a real audit need emerges, add the column + the
-- param together in one coherent migration. The Edge Function logs
-- the operating staff_id via its existing console paths in the
-- meantime.
-- =====================================================================

create or replace function admin_create_reservation(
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
  v_availability    jsonb;
begin
  if p_restaurant_id is null then
    raise exception 'p_restaurant_id is required';
  end if;
  if p_location_id is null then
    raise exception 'p_location_id is required';
  end if;
  if p_customer_phone is null or btrim(p_customer_phone) = '' then
    raise exception 'p_customer_phone is required';
  end if;

  -- Anti-double-booking lock — same as the voice path. Serializes
  -- concurrent booking attempts for this location through the
  -- single reservation_rules row.
  select * into v_rules
  from reservation_rules
  where location_id = p_location_id
  for update;

  if not found or not v_rules.reservations_enabled then
    raise exception 'Reservations are not enabled for this location';
  end if;

  -- Re-check availability inside the lock (preference-scoped so the
  -- same lock window can't book two parties into the only patio
  -- table). Returns the same jsonb shape as the voice path uses.
  v_availability := check_reservation_availability(
    p_location_id,
    p_requested_for,
    p_party_size,
    p_seating_preference
  );

  if not (v_availability->>'available')::boolean then
    raise exception 'Slot no longer available: %', v_availability::text;
  end if;

  -- Upsert the customer (mirrors finalize_voice_order +
  -- vapi_create_reservation patterns — same conflict target on
  -- restaurant_id + phone).
  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (p_restaurant_id, p_customer_phone, p_customer_name, now())
  on conflict (restaurant_id, phone) do update
    set name         = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  insert into reservations (
    restaurant_id, location_id,
    customer_id, customer_phone, customer_name,
    party_size, requested_for, duration_minutes,
    status, seating_preference, special_requests
  )
  values (
    p_restaurant_id, p_location_id,
    v_customer_id, p_customer_phone, p_customer_name,
    p_party_size, p_requested_for, v_rules.default_duration_minutes,
    'confirmed', p_seating_preference, p_special_requests
  )
  returning id into v_reservation_id;

  return v_reservation_id;
end;
$$;

comment on function admin_create_reservation(uuid, uuid, timestamptz, integer, text, text, text, text) is
  'Admin manual-entry parallel to vapi_create_reservation. Same lock + availability + customer-upsert semantics; takes explicit context params instead of pulling from voice_calls. Returns the new reservation_id.';

revoke all on function admin_create_reservation(uuid, uuid, timestamptz, integer, text, text, text, text) from public;
grant  execute on function admin_create_reservation(uuid, uuid, timestamptz, integer, text, text, text, text) to service_role;
