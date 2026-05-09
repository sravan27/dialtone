-- 0016_per_restaurant_order_number.sql
--
-- Adds a per-restaurant human-readable order_number used by the kitchen
-- display ("#047" instead of a UUID tail). The number is allocated by an
-- atomic SECURITY DEFINER RPC and consumed inside the existing finalize
-- transactions, so the value is committed atomically with the order row.
--
-- Why a counter table instead of a Postgres sequence?
--   Sequences are global, can gap on rollback, and can't be partitioned
--   per tenant. The counter row's row-level lock serializes concurrent
--   callers per restaurant without locking unrelated tenants.

-- ===========================================================================
-- 1. Counter table — one row per restaurant
-- ===========================================================================
create table public.restaurant_order_counters (
  restaurant_id     uuid primary key references public.restaurants(id) on delete cascade,
  next_order_number int  not null default 1,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

alter table public.restaurant_order_counters enable row level security;
-- No policies: service-role only via the SECURITY DEFINER RPC below.

comment on table public.restaurant_order_counters is
  'Per-restaurant monotonic order_number sequence. Mutate only via next_order_number(uuid).';

-- ===========================================================================
-- 2. orders.order_number — add column, backfill, then enforce
-- ===========================================================================
alter table public.orders add column order_number int;

-- Stable backfill: existing orders are numbered 1..N per restaurant, oldest first.
with numbered as (
  select id,
         row_number() over (partition by restaurant_id order by created_at, id) as n
  from public.orders
)
update public.orders o
set order_number = numbered.n
from numbered
where o.id = numbered.id;

-- Seed the counter for each restaurant that already has orders.
-- Restaurants without orders lazy-create on the first next_order_number() call.
insert into public.restaurant_order_counters (restaurant_id, next_order_number)
select restaurant_id, max(order_number) + 1
from public.orders
group by restaurant_id;

alter table public.orders alter column order_number set not null;

alter table public.orders
  add constraint orders_restaurant_order_number_uniq
  unique (restaurant_id, order_number);

comment on column public.orders.order_number is
  'Per-restaurant short integer for kitchen display. Allocated via next_order_number(uuid).';

-- ===========================================================================
-- 3. next_order_number(uuid) — atomic increment-and-return
-- ===========================================================================
create or replace function public.next_order_number(p_restaurant_id uuid)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_next int;
begin
  -- Lazy-create on first call for this restaurant.
  insert into public.restaurant_order_counters (restaurant_id)
  values (p_restaurant_id)
  on conflict (restaurant_id) do nothing;

  -- The UPDATE takes a row-level lock; concurrent callers serialize here
  -- and each sees the post-commit value of the previous winner.
  update public.restaurant_order_counters
  set next_order_number = next_order_number + 1,
      updated_at = now()
  where restaurant_id = p_restaurant_id
  returning next_order_number - 1 into v_next;

  return v_next;
end;
$$;

revoke all on function public.next_order_number(uuid) from public, anon, authenticated;
grant execute on function public.next_order_number(uuid) to service_role;

comment on function public.next_order_number(uuid) is
  'Atomically returns the next per-restaurant order_number and increments the counter. Service-role only.';

-- ===========================================================================
-- 4. Refresh the three finalize RPCs to write order_number
-- ===========================================================================

-- 4a. finalize_voice_order — voice/Vapi path
create or replace function public.finalize_voice_order(
  p_vapi_call_id       text,
  p_fulfillment        fulfillment_type,
  p_customer_name      text,
  p_subtotal_cents     integer,
  p_tax_cents          integer,
  p_delivery_fee_cents integer,
  p_total_cents        integer,
  p_delivery_address   jsonb,
  p_items              jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id        uuid;
  v_order_number    int;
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
    subtotal_cents, tax_cents, delivery_fee_cents, total_cents,
    vapi_call_id, source, order_number
  )
  values (
    v_restaurant_id, v_location_id, v_customer_id,
    v_customer_phone, p_customer_name,
    p_fulfillment, 'pending_payment',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_total_cents,
    p_vapi_call_id, 'voice', v_order_number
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

-- 4b. finalize_cash_order — admin manual cash path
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
  p_notes                text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id       uuid;
  v_order_number   int;
  v_customer_id    uuid;
  v_item           jsonb;
  v_order_item_id  uuid;
  v_modifier       jsonb;
begin
  v_order_number := public.next_order_number(p_restaurant_id);

  -- Customer upsert (Level-3 profile schema; matches finalize_voice_order).
  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (p_restaurant_id, p_customer_phone, nullif(p_customer_name, ''), now())
  on conflict (restaurant_id, phone) do update
    set name = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  -- Order row — cash means it's already paid.
  insert into orders (
    restaurant_id, location_id, customer_id,
    customer_phone, customer_name,
    fulfillment, status, payment_method, paid_at,
    delivery_address_line1, delivery_address_line2,
    delivery_city, delivery_state, delivery_postal_code, delivery_instructions,
    subtotal_cents, tax_cents, delivery_fee_cents, total_cents,
    source, created_by_staff_id, notes, order_number
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    p_customer_phone, nullif(p_customer_name, ''),
    p_fulfillment, 'paid', 'cash', now(),
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_total_cents,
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
    p_restaurant_id, v_order_id, 'cash_at_counter', p_total_cents,
    jsonb_build_object(
      'collected_by_staff_id', p_created_by_staff_id,
      'collected_at', now()
    )
  );

  return v_order_id;
end;
$function$;

-- 4c. create_pending_card_order — admin manual card-link path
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
  p_notes                text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id       uuid;
  v_order_number   int;
  v_customer_id    uuid;
  v_item           jsonb;
  v_order_item_id  uuid;
  v_modifier       jsonb;
begin
  v_order_number := public.next_order_number(p_restaurant_id);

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
    subtotal_cents, tax_cents, delivery_fee_cents, total_cents,
    source, created_by_staff_id, notes, order_number
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    p_customer_phone, nullif(p_customer_name, ''),
    p_fulfillment, 'pending_payment', 'card',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_total_cents,
    'manual', p_created_by_staff_id, nullif(p_notes, ''), v_order_number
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
