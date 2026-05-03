-- M9 — Reservation RPC functions
-- =====================================================================
-- The reservation schema (dining_tables, reservation_rules, reservations,
-- reservation_status enum, sms_purpose values) was included in
-- 0001_initial.sql as part of the full v1 schema. Realtime publication
-- for the reservations table was added in 0002_realtime.sql.
--
-- This migration:
--   1. Adds seating_preference text to reservations so overlap counts can
--      be scoped to the requested section when a preference is given.
--   2. Adds check_reservation_availability RPC — availability check with
--      up to 3 alternative time slots on failure.
--   3. Adds vapi_create_reservation RPC — transactional insert with anti-
--      double-booking lock on the reservation_rules row.
--
-- Both RPCs are SECURITY DEFINER so they can bypass RLS when called from
-- service_role Edge Function contexts, matching the pattern established
-- by finalize_voice_order (migration 0005).
-- =====================================================================

-- Add seating_preference to reservations (nullable — voice calls that did
-- not specify a section store null, which means "any table is fine").
alter table reservations add column if not exists seating_preference text;


-- ---------------------------------------------------------------------
-- check_reservation_availability
-- ---------------------------------------------------------------------
-- Returns:
--   { "available": true }
--   { "available": false, "reason": "reservations_disabled" }
--   { "available": false, "reason": "party_too_large", "max_party_size": N }
--   { "available": false, "reason": "too_soon" }
--   { "available": false, "reason": "too_far_ahead" }
--   { "available": false, "reason": "no_suitable_tables" }
--   { "available": false, "alternatives": ["HH:MM", ...] }  ← up to 3
--
-- Availability logic:
--   1. Count active tables with capacity >= party_size (and optional
--      seating_preference tag match).
--   2. Count existing non-cancelled / non-no_show reservations that
--      overlap the requested window [requested_for, requested_for +
--      default_duration_minutes).
--   3. Available if: overlapping_count < suitable_table_count.
--   4. If max_covers_per_slot is configured, also require that
--      existing covers in the window + party_size <= cap.
--
-- Timezone note: p_requested_for must be a UTC timestamptz. The Edge
-- Function is responsible for converting the caller's local date+time
-- to UTC using the restaurant's timezone (via packages/shared hours.ts)
-- before calling this function.
-- ---------------------------------------------------------------------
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
  v_suitable_cnt  integer;
  v_overlap_cnt   integer;
  v_covers        integer;
  v_slot_ok       boolean;
  v_alternatives  text[]      := '{}';
  v_candidate     timestamptz;
  v_offset        integer;
begin
  -- Load reservation rules for this location.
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

  -- Count tables that can seat this party (with optional seating preference).
  select count(*)::integer into v_suitable_cnt
  from dining_tables
  where location_id = p_location_id
    and is_active
    and capacity >= p_party_size
    and (p_seating_preference is null or p_seating_preference = any(tags));

  if v_suitable_cnt = 0 then
    return jsonb_build_object('available', false, 'reason', 'no_suitable_tables');
  end if;

  -- ---- Check primary slot ----
  v_slot_end := p_requested_for + make_interval(mins => v_rules.default_duration_minutes);

  -- Count overlapping reservations scoped to the same seating preference.
  -- When a caller requests 'patio', only patio bookings compete for patio
  -- tables — indoor bookings in the same window do not reduce patio capacity.
  -- When no preference is given (null), count all overlapping bookings against
  -- all suitable tables.
  select count(*)::integer into v_overlap_cnt
  from reservations
  where location_id = p_location_id
    and status not in ('cancelled', 'no_show')
    and requested_for < v_slot_end
    and requested_for + make_interval(mins => duration_minutes) > p_requested_for
    and (p_seating_preference is null
         or seating_preference = p_seating_preference
         or seating_preference is null);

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

    v_slot_ok := v_overlap_cnt < v_suitable_cnt
             and v_covers + p_party_size <= v_rules.max_covers_per_slot;
  else
    v_slot_ok := v_overlap_cnt < v_suitable_cnt;
  end if;

  if v_slot_ok then
    return jsonb_build_object('available', true);
  end if;

  -- ---- Generate up to 3 alternative slots ----
  -- Walk offsets [-90, -60, -30, +30, +60, +90] minutes. Results end up
  -- in chronological order since we walk from most-negative to most-positive.
  foreach v_offset in array array[-90, -60, -30, 30, 60, 90] loop
    exit when array_length(v_alternatives, 1) >= 3;

    v_candidate := p_requested_for + make_interval(mins => v_offset);

    -- Skip if on a different calendar day (UTC) or outside lead-time window.
    continue when date_trunc('day', v_candidate) <> date_trunc('day', p_requested_for);
    continue when v_candidate < now() + make_interval(mins => v_rules.min_lead_time_minutes);

    v_slot_end := v_candidate + make_interval(mins => v_rules.default_duration_minutes);

    select count(*)::integer into v_overlap_cnt
    from reservations
    where location_id = p_location_id
      and status not in ('cancelled', 'no_show')
      and requested_for < v_slot_end
      and requested_for + make_interval(mins => duration_minutes) > v_candidate
      and (p_seating_preference is null
           or seating_preference = p_seating_preference
           or seating_preference is null);

    if v_rules.max_covers_per_slot is not null then
      select coalesce(sum(party_size), 0)::integer into v_covers
      from reservations
      where location_id = p_location_id
        and status not in ('cancelled', 'no_show')
        and requested_for < v_slot_end
        and requested_for + make_interval(mins => duration_minutes) > v_candidate
        and (p_seating_preference is null
             or seating_preference = p_seating_preference
             or seating_preference is null);

      v_slot_ok := v_overlap_cnt < v_suitable_cnt
               and v_covers + p_party_size <= v_rules.max_covers_per_slot;
    else
      v_slot_ok := v_overlap_cnt < v_suitable_cnt;
    end if;

    if v_slot_ok then
      -- Format as "HH:MM" in UTC; Edge Function converts to restaurant timezone.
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
-- vapi_create_reservation
-- ---------------------------------------------------------------------
-- Transactional reservation insert with anti-double-booking guarantee.
--
-- Lock strategy: SELECT ... FOR UPDATE on the location's reservation_rules
-- row serializes concurrent booking attempts for the same location.
-- Concurrent calls queue on this lock; each re-checks availability
-- inside the lock before inserting. This is the same pattern recommended
-- in AGENTS.md ("SELECT ... FOR UPDATE inside a transaction over the
-- conflicting slot window").
--
-- Returns the new reservation UUID. Raises an exception (propagated to
-- the caller as a 500 from the Edge Function) if:
--   - No voice_calls row exists for the vapi_call_id
--   - Reservations are disabled for the location
--   - The slot is no longer available when re-checked under the lock
-- ---------------------------------------------------------------------
create or replace function vapi_create_reservation(
  p_vapi_call_id     text,
  p_requested_for    timestamptz,
  p_party_size       integer,
  p_customer_name    text,
  p_seating_preference text default null,
  p_special_requests text default null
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
  v_availability    jsonb;
begin
  -- Pull the call context (restaurant, location, caller phone).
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

  -- Acquire row-level lock on reservation_rules to serialize concurrent
  -- booking attempts for this location. All concurrent requests for the
  -- same location queue here; availability is re-checked inside the lock.
  select * into v_rules
  from reservation_rules
  where location_id = v_location_id
  for update;

  if not found or not v_rules.reservations_enabled then
    raise exception 'Reservations are not enabled for this location';
  end if;

  -- Re-check availability inside the lock, passing seating_preference so the
  -- preference-scoped overlap count is used (prevents double-booking a section
  -- that appeared available without the preference filter).
  v_availability := check_reservation_availability(
    v_location_id,
    p_requested_for,
    p_party_size,
    p_seating_preference
  );

  if not (v_availability->>'available')::boolean then
    raise exception 'Slot no longer available: %', v_availability::text;
  end if;

  -- Upsert the customer row (mirrors finalize_voice_order pattern).
  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (v_restaurant_id, v_customer_phone, p_customer_name, now())
  on conflict (restaurant_id, phone) do update
    set name         = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  -- Insert confirmed reservation row. table_id stays null until host seats.
  insert into reservations (
    restaurant_id, location_id,
    customer_id, customer_phone, customer_name,
    party_size, requested_for, duration_minutes,
    status, seating_preference, special_requests, vapi_call_id
  )
  values (
    v_restaurant_id, v_location_id,
    v_customer_id, v_customer_phone, p_customer_name,
    p_party_size, p_requested_for, v_rules.default_duration_minutes,
    'confirmed', p_seating_preference, p_special_requests, p_vapi_call_id
  )
  returning id into v_reservation_id;

  return v_reservation_id;
end;
$$;


-- ---------------------------------------------------------------------
-- Grants — service_role only (called by Edge Functions, never directly
-- by browser clients). Matches the finalize_voice_order grant pattern.
-- ---------------------------------------------------------------------
revoke all on function check_reservation_availability(uuid, timestamptz, integer, text) from public;
grant  execute on function check_reservation_availability(uuid, timestamptz, integer, text) to service_role;

revoke all on function vapi_create_reservation(text, timestamptz, integer, text, text, text) from public;
grant  execute on function vapi_create_reservation(text, timestamptz, integer, text, text, text) to service_role;
