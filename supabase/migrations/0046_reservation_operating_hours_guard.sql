-- 0046_reservation_operating_hours_guard.sql
--
-- Guard rail: reservations must start while the restaurant is open.
--
-- Until now `check_reservation_availability` validated party size, lead
-- time, table fit, and the covers-per-slot cap — but never consulted
-- `operating_hours`. A 2 AM booking (or a booking on an `is_closed` day)
-- sailed straight through on every surface: voice (`vapi_check_availability`
-- / `vapi_create_reservation`), admin manual (`admin_create_reservation`),
-- all of which route through this one function. Adding the check here
-- closes the gap everywhere at once.
--
-- Rule (product decision): the START time must fall within the day's
-- open/close window. A party seated near close is allowed to finish after
-- close (we do NOT require start + duration to fit) — matching how
-- restaurants actually seat last tables. Cross-midnight windows
-- (close_time <= open_time) are handled.

-- ---------------------------------------------------------------------
-- Helper: is the requested instant inside the location's open window?
-- SECURITY DEFINER (bypasses RLS as owner) — same trust model as the
-- availability function that calls it. Restaurant timezone drives the
-- wall-clock projection so "Tuesday 9 PM" is judged in the restaurant's
-- local day, not UTC.
-- ---------------------------------------------------------------------
create or replace function reservation_within_operating_hours(
  p_location_id    uuid,
  p_requested_for  timestamptz
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tz       text;
  v_local    timestamp;   -- wall clock in the restaurant's zone
  v_dow      integer;     -- 0=Sun .. 6=Sat (matches operating_hours)
  v_time     time;
  v_hours    operating_hours%rowtype;
begin
  select r.timezone into v_tz
  from locations l
  join restaurants r on r.id = l.restaurant_id
  where l.id = p_location_id;

  if v_tz is null then
    v_tz := 'UTC';
  end if;

  v_local := p_requested_for at time zone v_tz;
  v_dow   := extract(dow from v_local)::integer;
  v_time  := v_local::time;

  select * into v_hours
  from operating_hours
  where location_id = p_location_id
    and day_of_week = v_dow
  limit 1;

  -- No hours row configured for that weekday, or explicitly closed.
  if not found or v_hours.is_closed then
    return false;
  end if;

  if v_hours.close_time > v_hours.open_time then
    -- Normal same-day window.
    return v_time >= v_hours.open_time and v_time < v_hours.close_time;
  else
    -- Crosses midnight: open from open_time through end-of-day, and from
    -- 00:00 until close_time.
    return v_time >= v_hours.open_time or v_time < v_hours.close_time;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- check_reservation_availability — re-defined from 0038 with the hours
-- guard inserted after the lead-time checks, and out-of-hours candidates
-- skipped in the alternatives walk.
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

  -- Operating-hours guard (0046): the requested start must be inside the
  -- day's open window. No same-day alternatives are offered when closed —
  -- the alternatives walk below already skips out-of-hours candidates, so
  -- a request just after close still surfaces earlier in-hours slots.
  if not reservation_within_operating_hours(p_location_id, p_requested_for) then
    return jsonb_build_object('available', false, 'reason', 'outside_hours');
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
    -- Don't offer alternatives outside operating hours (0046).
    continue when not reservation_within_operating_hours(p_location_id, v_candidate);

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
