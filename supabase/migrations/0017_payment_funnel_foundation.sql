-- 0017_payment_funnel_foundation.sql
--
-- Foundation for the payment funnel (issue #89):
--
--   * orders.payment_short_code — 6-char branded short code used in the
--                                 SMS link (e.g. dialtone.menu/p/k3m9xz)
--   * generate_payment_short_code() — collision-safe allocator
--
--   * finalize_voice_order, finalize_cash_order, create_pending_card_order
--     all gain `p_tip_cents int default 0` and recompute total_cents
--     server-side as subtotal + tax + delivery_fee + tip. Card paths
--     (voice + manual-card) also generate a payment_short_code.
--
-- Note: orders.tip_cents already exists (added in 0001_initial.sql) — the
-- finalize RPCs gain a new parameter to write it, no schema change needed.
--
-- Backward compatibility: `p_total_cents` is retained in each RPC's
-- signature so existing callers (vapi_finalize_order, admin_create_manual_order)
-- don't break. The value is now informational — the RPC always computes
-- and writes the canonical total. Issue #90 cleans up the call sites.

-- ===========================================================================
-- 1. payment_short_code column + partial unique index
-- ===========================================================================
alter table public.orders
  add column payment_short_code text;

-- Partial unique index — null short_codes (cash orders, legacy rows) coexist.
create unique index orders_payment_short_code_uniq
  on public.orders(payment_short_code)
  where payment_short_code is not null;

comment on column public.orders.payment_short_code is
  '6-char URL-safe slug used in the SMS payment link (e.g. /p/k3m9xz). Null for cash orders. Generated atomically by generate_payment_short_code().';

-- ===========================================================================
-- 2. Short-code allocator
--
-- Why hand-rolled rather than nanoid: this runs server-side as part of
-- the same finalize transaction; staying in plpgsql avoids an extension
-- dep and keeps the allocation atomic with the order INSERT.
--
-- Collision retry: 6 base62 chars give ~57e9 keyspace; collisions only
-- become probable at >50M orders per restaurant. The 10-attempt cap is
-- a hard guard against pathological collision storms (raises rather than
-- silently looping).
-- ===========================================================================
create or replace function public.generate_payment_short_code()
  returns text
  language plpgsql
  security definer
  -- pgcrypto lives in the `extensions` schema on Supabase; include it on
  -- the search path so `gen_random_bytes` resolves without qualification.
  set search_path = public, extensions
as $function$
declare
  candidate text;
  attempts  int := 0;
begin
  loop
    -- gen_random_bytes is from pgcrypto (already enabled by 0001).
    -- base64-encode → strip non-alphanum → lowercase → take 6 chars.
    candidate := substr(
      lower(translate(encode(gen_random_bytes(8), 'base64'), '+/=', '___')),
      1,
      6
    );

    if not exists (
      select 1 from public.orders where payment_short_code = candidate
    ) then
      return candidate;
    end if;

    attempts := attempts + 1;
    if attempts > 10 then
      raise exception 'short_code generation exhausted after 10 attempts';
    end if;
  end loop;
end;
$function$;

revoke all on function public.generate_payment_short_code() from public, anon, authenticated;
grant execute on function public.generate_payment_short_code() to service_role;

comment on function public.generate_payment_short_code() is
  'Returns a unique 6-char lowercase URL-safe slug for orders.payment_short_code. Service-role only.';

-- ===========================================================================
-- 3. finalize_voice_order — voice/Vapi path (always card)
--
-- The new p_tip_cents parameter has a default, but PostgreSQL treats
-- "add a parameter" as a new overload rather than a redefinition — the
-- old signature stays alive next to the new one and PostgREST sees both
-- as ambiguous matches when a caller omits p_tip_cents (PGRST203). Drop
-- the old signature explicitly before recreating.
-- ===========================================================================
drop function if exists public.finalize_voice_order(
  text, fulfillment_type, text, integer, integer, integer, integer, jsonb, jsonb
);

create or replace function public.finalize_voice_order(
  p_vapi_call_id       text,
  p_fulfillment        fulfillment_type,
  p_customer_name      text,
  p_subtotal_cents     integer,
  p_tax_cents          integer,
  p_delivery_fee_cents integer,
  p_total_cents        integer,
  p_delivery_address   jsonb,
  p_items              jsonb,
  p_tip_cents          integer default 0
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id        uuid;
  v_order_number    int;
  v_short_code      text;
  v_total_cents     integer;
  v_restaurant_id   uuid;
  v_location_id     uuid;
  v_customer_phone  text;
  v_customer_id     uuid;
  v_item            jsonb;
  v_order_item_id   uuid;
  v_modifier        jsonb;
begin
  -- Pull the call's persisted context.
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

  -- Allocate the per-restaurant order number atomically.
  v_order_number := public.next_order_number(v_restaurant_id);

  -- Allocate a short code for the SMS payment link.
  v_short_code := public.generate_payment_short_code();

  -- Server-side authoritative total. p_total_cents is retained for
  -- backward compat but ignored — the canonical total always equals
  -- subtotal + tax + delivery_fee + tip so a tip update later via
  -- create_payment_session can simply patch tip_cents and recompute.
  v_total_cents := p_subtotal_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;

  -- Upsert the customer row (Level-3 profile schema).
  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (v_restaurant_id, v_customer_phone, p_customer_name, now())
  on conflict (restaurant_id, phone) do update
    set name = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  -- Create the order row.
  insert into orders (
    restaurant_id, location_id, customer_id,
    customer_phone, customer_name,
    fulfillment, status,
    delivery_address_line1, delivery_address_line2,
    delivery_city, delivery_state, delivery_postal_code, delivery_instructions,
    subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents,
    vapi_call_id, source, order_number, payment_short_code
  )
  values (
    v_restaurant_id, v_location_id, v_customer_id,
    v_customer_phone, p_customer_name,
    p_fulfillment, 'pending_payment',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
    p_vapi_call_id, 'voice', v_order_number, v_short_code
  )
  returning id into v_order_id;

  -- Expand cart items.
  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into order_items (
      restaurant_id, order_id, menu_item_id,
      name, base_price_cents, quantity, line_total_cents, notes, sort_order
    )
    values (
      v_restaurant_id, v_order_id, (v_item->>'menu_item_id')::uuid,
      v_item->>'name', (v_item->>'base_price_cents')::int,
      (v_item->>'quantity')::int, (v_item->>'line_total_cents')::int,
      nullif(v_item->>'notes', ''),
      coalesce((v_item->>'sort_order')::int, 0)
    )
    returning id into v_order_item_id;

    -- Per-line modifiers (optional).
    for v_modifier in
      select * from jsonb_array_elements(coalesce(v_item->'modifiers', '[]'::jsonb))
    loop
      insert into order_item_modifiers (
        restaurant_id, order_item_id,
        modifier_option_id, modifier_group_id,
        group_name, option_name, price_delta_cents
      )
      values (
        v_restaurant_id, v_order_item_id,
        (v_modifier->>'modifier_option_id')::uuid,
        (v_modifier->>'modifier_group_id')::uuid,
        v_modifier->>'group_name',
        v_modifier->>'option_name',
        (v_modifier->>'price_delta_cents')::int
      );
    end loop;
  end loop;

  -- Link the voice_calls row to the order so post-call handlers can join.
  update voice_calls set order_id = v_order_id where vapi_call_id = p_vapi_call_id;

  return v_order_id;
end;
$function$;

-- ===========================================================================
-- 4. finalize_cash_order — admin manual cash path (no short_code)
-- ===========================================================================
drop function if exists public.finalize_cash_order(
  uuid, uuid, uuid, text, text, fulfillment_type,
  integer, integer, integer, integer, jsonb, jsonb, text
);

create or replace function public.finalize_cash_order(
  p_restaurant_id        uuid,
  p_location_id          uuid,
  p_created_by_staff_id  uuid,
  p_customer_phone       text,
  p_customer_name        text,
  p_fulfillment          fulfillment_type,
  p_subtotal_cents       integer,
  p_tax_cents            integer,
  p_delivery_fee_cents   integer,
  p_total_cents          integer,
  p_delivery_address     jsonb,
  p_items                jsonb,
  p_notes                text,
  p_tip_cents            integer default 0
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id       uuid;
  v_order_number   int;
  v_total_cents    integer;
  v_customer_id    uuid;
  v_item           jsonb;
  v_order_item_id  uuid;
  v_modifier       jsonb;
begin
  v_order_number := public.next_order_number(p_restaurant_id);

  -- Server-side authoritative total (see finalize_voice_order rationale).
  v_total_cents := p_subtotal_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;

  -- Customer upsert (Level-3 profile schema).
  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (p_restaurant_id, p_customer_phone, nullif(p_customer_name, ''), now())
  on conflict (restaurant_id, phone) do update
    set name = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  -- Order row — cash means it's already paid. No payment_short_code.
  insert into orders (
    restaurant_id, location_id, customer_id,
    customer_phone, customer_name,
    fulfillment, status, payment_method, paid_at,
    delivery_address_line1, delivery_address_line2,
    delivery_city, delivery_state, delivery_postal_code, delivery_instructions,
    subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents,
    source, created_by_staff_id, notes, order_number
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    p_customer_phone, nullif(p_customer_name, ''),
    p_fulfillment, 'paid', 'cash', now(),
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
    'manual', p_created_by_staff_id, nullif(p_notes, ''), v_order_number
  )
  returning id into v_order_id;

  -- Expand cart items.
  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into order_items (
      restaurant_id, order_id, menu_item_id,
      name, base_price_cents, quantity, line_total_cents, notes, sort_order
    )
    values (
      p_restaurant_id, v_order_id, (v_item->>'menu_item_id')::uuid,
      v_item->>'name', (v_item->>'base_price_cents')::int,
      (v_item->>'quantity')::int, (v_item->>'line_total_cents')::int,
      nullif(v_item->>'notes', ''),
      coalesce((v_item->>'sort_order')::int, 0)
    )
    returning id into v_order_item_id;

    for v_modifier in
      select * from jsonb_array_elements(coalesce(v_item->'modifiers', '[]'::jsonb))
    loop
      insert into order_item_modifiers (
        restaurant_id, order_item_id,
        modifier_option_id, modifier_group_id,
        group_name, option_name, price_delta_cents
      )
      values (
        p_restaurant_id, v_order_item_id,
        (v_modifier->>'modifier_option_id')::uuid,
        (v_modifier->>'modifier_group_id')::uuid,
        v_modifier->>'group_name',
        v_modifier->>'option_name',
        (v_modifier->>'price_delta_cents')::int
      );
    end loop;
  end loop;

  -- Cash audit row. No Stripe event id; kind='cash_at_counter'.
  insert into payment_events (
    restaurant_id, order_id, kind, amount_cents, raw_payload
  )
  values (
    p_restaurant_id, v_order_id, 'cash_at_counter', v_total_cents,
    jsonb_build_object(
      'collected_by_staff_id', p_created_by_staff_id,
      'collected_at', now()
    )
  );

  return v_order_id;
end;
$function$;

-- ===========================================================================
-- 5. create_pending_card_order — admin manual card-link path
-- ===========================================================================
drop function if exists public.create_pending_card_order(
  uuid, uuid, uuid, text, text, fulfillment_type,
  integer, integer, integer, integer, jsonb, jsonb, text
);

create or replace function public.create_pending_card_order(
  p_restaurant_id        uuid,
  p_location_id          uuid,
  p_created_by_staff_id  uuid,
  p_customer_phone       text,
  p_customer_name        text,
  p_fulfillment          fulfillment_type,
  p_subtotal_cents       integer,
  p_tax_cents            integer,
  p_delivery_fee_cents   integer,
  p_total_cents          integer,
  p_delivery_address     jsonb,
  p_items                jsonb,
  p_notes                text,
  p_tip_cents            integer default 0
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id       uuid;
  v_order_number   int;
  v_short_code     text;
  v_total_cents    integer;
  v_customer_id    uuid;
  v_item           jsonb;
  v_order_item_id  uuid;
  v_modifier       jsonb;
begin
  v_order_number := public.next_order_number(p_restaurant_id);
  v_short_code   := public.generate_payment_short_code();
  v_total_cents  := p_subtotal_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;

  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (p_restaurant_id, p_customer_phone, nullif(p_customer_name, ''), now())
  on conflict (restaurant_id, phone) do update
    set name = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  insert into orders (
    restaurant_id, location_id, customer_id,
    customer_phone, customer_name,
    fulfillment, status, payment_method,
    delivery_address_line1, delivery_address_line2,
    delivery_city, delivery_state, delivery_postal_code, delivery_instructions,
    subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents,
    source, created_by_staff_id, notes, order_number, payment_short_code
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    p_customer_phone, nullif(p_customer_name, ''),
    p_fulfillment, 'pending_payment', 'card',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
    'manual', p_created_by_staff_id, nullif(p_notes, ''), v_order_number, v_short_code
  )
  returning id into v_order_id;

  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into order_items (
      restaurant_id, order_id, menu_item_id,
      name, base_price_cents, quantity, line_total_cents, notes, sort_order
    )
    values (
      p_restaurant_id, v_order_id, (v_item->>'menu_item_id')::uuid,
      v_item->>'name', (v_item->>'base_price_cents')::int,
      (v_item->>'quantity')::int, (v_item->>'line_total_cents')::int,
      nullif(v_item->>'notes', ''),
      coalesce((v_item->>'sort_order')::int, 0)
    )
    returning id into v_order_item_id;

    for v_modifier in
      select * from jsonb_array_elements(coalesce(v_item->'modifiers', '[]'::jsonb))
    loop
      insert into order_item_modifiers (
        restaurant_id, order_item_id,
        modifier_option_id, modifier_group_id,
        group_name, option_name, price_delta_cents
      )
      values (
        p_restaurant_id, v_order_item_id,
        (v_modifier->>'modifier_option_id')::uuid,
        (v_modifier->>'modifier_group_id')::uuid,
        v_modifier->>'group_name',
        v_modifier->>'option_name',
        (v_modifier->>'price_delta_cents')::int
      );
    end loop;
  end loop;

  return v_order_id;
end;
$function$;
