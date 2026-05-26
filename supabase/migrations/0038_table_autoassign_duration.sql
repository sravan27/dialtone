-- 0038 — table auto-assignment + per-table duration (#345)
-- =====================================================================
-- Reverses the M9-era design decision that left reservations.table_id
-- null until host-seating. New reservations are now assigned a specific
-- table at booking time, picked inside the existing
-- reservation_rules FOR UPDATE lock.
--
-- Per-table duration replaces the single
-- reservation_rules.default_duration_minutes — restaurants can fast-
-- turn a 4-top vs run a leisurely 6-top. Defaults at table creation
-- are derived from capacity:
--
--   capacity 1     →  30 min
--   capacity 2     →  60 min
--   capacity 3–4   →  90 min
--   capacity 5+    → 120 min
--
-- Existing reservations.table_id stays null for rows booked under the
-- old model (host-assigns-at-seating) — explicitly out of scope per
-- #345. New bookings get table_id at insert.
--
-- Five pieces:
--
--   1. dining_tables.duration_minutes column + backfill from capacity
--   2. find_available_table(location_id, requested_for, party_size,
--      seating_preference) — picks the smallest fitting active table
--      with no overlapping reservation in its own window
--   3. check_reservation_availability rewritten to use
--      find_available_table for the per-slot existence check; keeps
--      max_covers_per_slot as a separate constraint
--   4. vapi_create_reservation updated to call find_available_table
--      inside the lock and snapshot the picked table's duration onto
--      the reservation row
--   5. admin_create_reservation (shipped in #346) gets the same update
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. dining_tables.duration_minutes — add + backfill + lock NOT NULL
-- ---------------------------------------------------------------------
alter table dining_tables
  add column if not exists duration_minutes smallint
    check (duration_minutes >= 15);

update dining_tables
set duration_minutes = case
  when capacity <= 1 then 30
  when capacity <= 2 then 60
  when capacity <= 4 then 90
  else 120
end
where duration_minutes is null;

alter table dining_tables alter column duration_minutes set not null;

-- Safety-net default so a direct SQL insert without specifying the
-- column still produces a valid row. Admin form computes a capacity-
-- based override on the client before submit.
alter table dining_tables alter column duration_minutes set default 60;

comment on column dining_tables.duration_minutes is
  'Time slot length (minutes) a reservation holds this table. Defaults at row creation are derived from capacity (1→30, 2→60, 3-4→90, 5+→120). Snapshot-copied onto reservations.duration_minutes at booking time so editing this value does not retroactively change existing reservations.';

-- ---------------------------------------------------------------------
-- 2. find_available_table — picks the smallest fitting active table
-- ---------------------------------------------------------------------
-- Returns the uuid of the smallest-capacity active table at the location
-- that:
--   - fits the party size (capacity >= party_size)
--   - matches the seating_preference tag if set
--   - has no overlapping confirmed reservation in ITS OWN window
--     (each table's duration_minutes is independent; overlap is
--     checked per-candidate using that table's duration)
--
-- Returns null if no table fits. Caller (the create-reservation RPCs)
-- raises a structured error which the Edge Function converts to a
-- friendly 409 no_table_available.
--
-- Existing reservations with table_id IS NULL (booked under the M9
-- host-assigns model) do not block this picker — by design, per the
-- #345 not-in-scope list. Backfilling them is a separate concern.
create or replace function find_available_table(
  p_location_id          uuid,
  p_requested_for        timestamptz,
  p_party_size           integer,
  p_seating_preference   text default null
) returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select t.id
  from dining_tables t
  where t.location_id = p_location_id
    and t.is_active
    and t.capacity >= p_party_size
    and (p_seating_preference is null or p_seating_preference = any(t.tags))
    and not exists (
      select 1
      from reservations r
      where r.table_id = t.id
        and r.status not in ('cancelled', 'no_show')
        and r.requested_for < p_requested_for + make_interval(mins => t.duration_minutes)
        and r.requested_for + make_interval(mins => r.duration_minutes) > p_requested_for
    )
  order by t.capacity asc, t.label asc
  limit 1;
$$;

comment on function find_available_table(uuid, timestamptz, integer, text) is
  'Picks the smallest fitting active dining_table at the location with no overlapping confirmed reservation in its own duration window. Returns null when no table fits.';

revoke all on function find_available_table(uuid, timestamptz, integer, text) from public;
grant  execute on function find_available_table(uuid, timestamptz, integer, text) to service_role;

-- ---------------------------------------------------------------------
-- 3. check_reservation_availability — rewritten to use find_available_table
-- ---------------------------------------------------------------------
-- Replaces the M9-era location-wide count-and-compare with a direct
-- "is there a table I can pick?" check via find_available_table.
-- max_covers_per_slot stays as a separate constraint (it's about
-- kitchen/service capacity, not table capacity).
--
-- Alternatives walk: same offsets, but each candidate also routes
-- through find_available_table. More expensive per call (we now do up
-- to 7 find_available_table runs vs 7 count queries) but accurate.
create or replace function check_reservation_availability(
  p_location_id         uuid,
  p_requested_for       timestamptz,
  p_party_size          integer,
  p_seating_preference  text    default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rules         reservation_rules%rowtype;
  v_slot_end      timestamptz;
  v_table_id      uuid;
  v_covers        integer;
  v_slot_ok       boolean;
  v_alternatives  text[]      := '{}';
  v_candidate     timestamptz;
  v_offset        integer;
begin
  -- Rules + lead-time + party-size pre-checks (unchanged from M9).
  select * into v_rules
  from reservation_rules
  where location_id = p_location_id;

  if not found or not v_rules.reservations_enabled then
    return jsonb_build_object('available', false, 'reason', 'reservations_disabled');
  end if;

  if p_party_size > v_rules.max_party_size then
    return jsonb_build_object(
      'available', false,
      'reason', 'party_too_large',
      'max_party_size', v_rules.max_party_size
    );
  end if;

  if p_requested_for < now() + make_interval(mins => v_rules.min_lead_time_minutes) then
    return jsonb_build_object('available', false, 'reason', 'too_soon');
  end if;

  if p_requested_for > now() + make_interval(days => v_rules.max_lead_time_days) then
    return jsonb_build_object('available', false, 'reason', 'too_far_ahead');
  end if;

  -- Quick existence check (replaces the M9 count query).
  if not exists (
    select 1 from dining_tables
    where location_id = p_location_id
      and is_active
      and capacity >= p_party_size
      and (p_seating_preference is null or p_seating_preference = any(tags))
  ) then
    return jsonb_build_object('available', false, 'reason', 'no_suitable_tables');
  end if;

  -- ---- Primary slot — does any table fit? ----
  v_table_id := find_available_table(
    p_location_id, p_requested_for, p_party_size, p_seating_preference
  );

  -- max_covers_per_slot — service-capacity constraint independent of tables.
  -- Slot length here uses the rules default since the slot is bounded by
  -- the requested time, not the (possibly null) table choice.
  v_slot_end := p_requested_for + make_interval(mins => v_rules.default_duration_minutes);

  if v_rules.max_covers_per_slot is not null then
    select coalesce(sum(party_size), 0)::integer into v_covers
    from reservations
    where location_id = p_location_id
      and status not in ('cancelled', 'no_show')
      and requested_for < v_slot_end
      and requested_for + make_interval(mins => duration_minutes) > p_requested_for
      and (p_seating_preference is null
           or seating_preference = p_seating_preference
           or seating_preference is null);

    v_slot_ok := v_table_id is not null
             and v_covers + p_party_size <= v_rules.max_covers_per_slot;
  else
    v_slot_ok := v_table_id is not null;
  end if;

  if v_slot_ok then
    return jsonb_build_object('available', true);
  end if;

  -- ---- Alternatives walk ----
  foreach v_offset in array array[-90, -60, -30, 30, 60, 90] loop
    v_candidate := p_requested_for + make_interval(mins => v_offset);

    continue when date_trunc('day', v_candidate) <> date_trunc('day', p_requested_for);
    continue when v_candidate < now() + make_interval(mins => v_rules.min_lead_time_minutes);

    v_table_id := find_available_table(
      p_location_id, v_candidate, p_party_size, p_seating_preference
    );

    if v_rules.max_covers_per_slot is not null then
      v_slot_end := v_candidate + make_interval(mins => v_rules.default_duration_minutes);
      select coalesce(sum(party_size), 0)::integer into v_covers
      from reservations
      where location_id = p_location_id
        and status not in ('cancelled', 'no_show')
        and requested_for < v_slot_end
        and requested_for + make_interval(mins => duration_minutes) > v_candidate
        and (p_seating_preference is null
             or seating_preference = p_seating_preference
             or seating_preference is null);
      v_slot_ok := v_table_id is not null
               and v_covers + p_party_size <= v_rules.max_covers_per_slot;
    else
      v_slot_ok := v_table_id is not null;
    end if;

    if v_slot_ok then
      v_alternatives := v_alternatives
                     || to_char(v_candidate at time zone 'UTC', 'HH24:MI');
    end if;
  end loop;

  return jsonb_build_object(
    'available', false,
    'alternatives', to_jsonb(v_alternatives)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- 4. vapi_create_reservation — assign table_id + snapshot table duration
-- ---------------------------------------------------------------------
-- Same anti-double-booking lock as before; just adds the find_available_table
-- call inside the lock + snapshots `dining_tables.duration_minutes` onto
-- `reservations.duration_minutes` at insert (replaces the rules-default
-- snapshot).
create or replace function vapi_create_reservation(
  p_vapi_call_id        text,
  p_requested_for       timestamptz,
  p_party_size          integer,
  p_customer_name       text,
  p_seating_preference  text default null,
  p_special_requests    text default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reservation_id  uuid;
  v_restaurant_id   uuid;
  v_location_id     uuid;
  v_customer_phone  text;
  v_customer_id     uuid;
  v_rules           reservation_rules%rowtype;
  v_table_id        uuid;
  v_table_duration  smallint;
  v_availability    jsonb;
begin
  select
    (raw_payload->>'restaurant_id')::uuid,
    (raw_payload->>'location_id')::uuid,
    customer_phone
  into v_restaurant_id, v_location_id, v_customer_phone
  from voice_calls
  where vapi_call_id = p_vapi_call_id;

  if v_restaurant_id is null then
    raise exception 'No active voice_calls row for vapi_call_id %', p_vapi_call_id;
  end if;

  select * into v_rules
  from reservation_rules
  where location_id = v_location_id
  for update;

  if not found or not v_rules.reservations_enabled then
    raise exception 'Reservations are not enabled for this location';
  end if;

  v_availability := check_reservation_availability(
    v_location_id,
    p_requested_for,
    p_party_size,
    p_seating_preference
  );

  if not (v_availability->>'available')::boolean then
    raise exception 'Slot no longer available: %', v_availability::text;
  end if;

  -- Pick the table inside the lock + snapshot its duration.
  v_table_id := find_available_table(
    v_location_id, p_requested_for, p_party_size, p_seating_preference
  );
  if v_table_id is null then
    raise exception 'No table available for the requested slot';
  end if;
  select duration_minutes into v_table_duration
  from dining_tables where id = v_table_id;

  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (v_restaurant_id, v_customer_phone, p_customer_name, now())
  on conflict (restaurant_id, phone) do update
    set name         = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  insert into reservations (
    restaurant_id, location_id,
    customer_id, customer_phone, customer_name,
    party_size, requested_for, duration_minutes,
    status, seating_preference, special_requests, vapi_call_id,
    table_id
  )
  values (
    v_restaurant_id, v_location_id,
    v_customer_id, v_customer_phone, p_customer_name,
    p_party_size, p_requested_for, v_table_duration,
    'confirmed', p_seating_preference, p_special_requests, p_vapi_call_id,
    v_table_id
  )
  returning id into v_reservation_id;

  return v_reservation_id;
end;
$$;

-- ---------------------------------------------------------------------
-- 5. admin_create_reservation — same updates as vapi_create_reservation
-- ---------------------------------------------------------------------
-- Mirrors the voice-path changes. Same explicit context params as the
-- final version shipped in migration 0037 (#346) — no signature change,
-- just the body now assigns table_id + snapshots the table's duration.
--
-- Defensive cleanup of the 9-param overload: an early version of 0037
-- during PR #346 review had a `p_created_by_staff_id uuid default null`
-- parameter that was removed mid-review (it had no effect — the column
-- doesn't exist). If an environment applied the 9-param version via
-- migrate.yml BEFORE the review amend landed, then re-applied after,
-- `CREATE OR REPLACE` only swaps same-signature functions and the
-- 9-param overload survives silently in `pg_proc`. Drop it explicitly
-- so every env converges on the single 8-param signature. No-op where
-- the overload was never present (e.g. fresh `db reset`).
drop function if exists admin_create_reservation(
  uuid, uuid, timestamptz, integer, text, text, text, text, uuid
);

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
  v_table_id        uuid;
  v_table_duration  smallint;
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
    status, seating_preference, special_requests,
    table_id
  )
  values (
    p_restaurant_id, p_location_id,
    v_customer_id, p_customer_phone, p_customer_name,
    p_party_size, p_requested_for, v_table_duration,
    'confirmed', p_seating_preference, p_special_requests,
    v_table_id
  )
  returning id into v_reservation_id;

  return v_reservation_id;
end;
$$;
