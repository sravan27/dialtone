-- =====================================================================
-- M7 — Stripe + SMS wiring support
-- =====================================================================
-- Schema additions that back the M7 payment paths:
--
--   1. orders.payment_method — 'cash' | 'card'. Voice orders are always
--      'card'; admin manual orders choose per order.
--   2. orders.created_by_staff_id — audit trail for manual orders
--      (nullable for voice + web orders).
--   3. payment_events.kind — 'stripe_webhook' (existing Stripe flow) or
--      'cash_at_counter' (new manual-cash audit rows). Stripe fields
--      become nullable so cash rows can skip them; a check constraint
--      keeps the two shapes from mixing.
--   4. finalize_cash_order() — atomic customer upsert + orders write +
--      order_items/order_item_modifiers expansion + payment_events cash
--      row. Mirrors finalize_voice_order()'s transactional shape so
--      both ordering paths share the same correctness story.
-- =====================================================================


-- ---------------------------------------------------------------------
-- orders: payment_method + created_by_staff_id
-- ---------------------------------------------------------------------
-- NOTE: 0001_initial.sql was later updated to fold in the enums, columns,
-- index, and constraint below. All DDL is therefore guarded as idempotent
-- so this migration still parses cleanly on environments where 0001
-- already has them, while preserving historical semantics for the
-- original M7-era apply order.
do $$ begin
  create type payment_method as enum ('cash', 'card');
exception when duplicate_object then null; end $$;

alter table orders
  add column if not exists payment_method        payment_method not null default 'card',
  add column if not exists created_by_staff_id   uuid references staff(id) on delete set null,
  add column if not exists stripe_payment_url    text;

comment on column orders.payment_method      is 'cash = paid at counter (manual only); card = Stripe-mediated (voice or manual).';
comment on column orders.created_by_staff_id is 'Staff member who entered the order in admin. Null for voice/web orders.';
comment on column orders.stripe_payment_url  is 'Hosted Stripe Checkout Session URL sent to the customer via SMS. Persisted so call-end + retry paths can resend without re-hitting Stripe.';

create index if not exists orders_created_by_idx on orders(created_by_staff_id);


-- ---------------------------------------------------------------------
-- payment_events: kind enum + nullable Stripe fields + shape guard
-- ---------------------------------------------------------------------
do $$ begin
  create type payment_event_kind as enum ('stripe_webhook', 'cash_at_counter');
exception when duplicate_object then null; end $$;

alter table payment_events
  add column if not exists kind payment_event_kind not null default 'stripe_webhook';

-- Cash rows have no Stripe event to dedupe on; relax the NOT NULLs and
-- let the partial unique index handle Stripe-side idempotency alone.
-- (No-op when 0001 already declared these columns without NOT NULL.)
alter table payment_events
  alter column stripe_event_id   drop not null,
  alter column stripe_event_type drop not null;

-- The existing `stripe_event_id UNIQUE` stays in place — Postgres treats
-- NULLs as distinct, so cash rows (NULL stripe_event_id) don't collide.
-- Shape guard prevents future code from half-populating a row. Drop
-- first so the constraint re-creates cleanly whether it came from 0001
-- or from this migration.
alter table payment_events
  drop constraint if exists payment_events_shape_chk;
alter table payment_events
  add constraint payment_events_shape_chk check (
    (kind = 'stripe_webhook'  and stripe_event_id is not null and stripe_event_type is not null) or
    (kind = 'cash_at_counter' and stripe_event_id is null     and stripe_event_type is null)
  );

comment on column payment_events.kind is
  'stripe_webhook = created by stripe_webhook Edge Function on an inbound webhook; cash_at_counter = manual admin order where staff collected cash.';


-- ---------------------------------------------------------------------
-- finalize_cash_order — atomic manual-cash order creation
-- ---------------------------------------------------------------------
-- Payload shape mirrors finalize_voice_order(). The admin manual-entry
-- flow calls this after the staff member hits "Save cash order". The
-- function:
--   * upserts the customer by (restaurant_id, phone)
--   * inserts the order at status='paid', payment_method='cash',
--     paid_at=now(), created_by_staff_id=p_created_by_staff_id
--   * expands cart items and modifiers
--   * writes a cash audit row to payment_events
-- All in one transaction — a mid-way failure rolls back cleanly.
-- Service role only; revoked from public so authenticated staff must
-- go through the admin app's auth boundary.
-- ---------------------------------------------------------------------
create or replace function finalize_cash_order(
  p_restaurant_id         uuid,
  p_location_id           uuid,
  p_created_by_staff_id   uuid,
  p_customer_phone        text,
  p_customer_name         text,
  p_fulfillment           fulfillment_type,
  p_subtotal_cents        integer,
  p_tax_cents             integer,
  p_delivery_fee_cents    integer,
  p_total_cents           integer,
  p_delivery_address      jsonb,
  p_items                 jsonb,
  p_notes                 text
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order_id       uuid;
  v_customer_id    uuid;
  v_item           jsonb;
  v_order_item_id  uuid;
  v_modifier       jsonb;
begin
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
    source, created_by_staff_id, notes
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    p_customer_phone, nullif(p_customer_name, ''),
    p_fulfillment, 'paid', 'cash', now(),
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_total_cents,
    'manual', p_created_by_staff_id, nullif(p_notes, '')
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
$$;

revoke all on function finalize_cash_order(uuid, uuid, uuid, text, text, fulfillment_type, integer, integer, integer, integer, jsonb, jsonb, text) from public;
grant execute on function finalize_cash_order(uuid, uuid, uuid, text, text, fulfillment_type, integer, integer, integer, integer, jsonb, jsonb, text) to service_role;


-- ---------------------------------------------------------------------
-- create_pending_card_order — atomic manual-card order creation
-- ---------------------------------------------------------------------
-- Parallel to finalize_cash_order but for the Stripe-link path. Leaves
-- the order at status='pending_payment'; the Edge Function creates the
-- Stripe Checkout Session next and patches the returned URL +
-- session_id. The webhook flips status -> 'paid' on
-- checkout.session.completed. No payment_events row is written here —
-- that comes from stripe_webhook when the event arrives.
-- ---------------------------------------------------------------------
create or replace function create_pending_card_order(
  p_restaurant_id         uuid,
  p_location_id           uuid,
  p_created_by_staff_id   uuid,
  p_customer_phone        text,
  p_customer_name         text,
  p_fulfillment           fulfillment_type,
  p_subtotal_cents        integer,
  p_tax_cents             integer,
  p_delivery_fee_cents    integer,
  p_total_cents           integer,
  p_delivery_address      jsonb,
  p_items                 jsonb,
  p_notes                 text
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order_id       uuid;
  v_customer_id    uuid;
  v_item           jsonb;
  v_order_item_id  uuid;
  v_modifier       jsonb;
begin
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
    source, created_by_staff_id, notes
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    p_customer_phone, nullif(p_customer_name, ''),
    p_fulfillment, 'pending_payment', 'card',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_total_cents,
    'manual', p_created_by_staff_id, nullif(p_notes, '')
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
$$;

revoke all on function create_pending_card_order(uuid, uuid, uuid, text, text, fulfillment_type, integer, integer, integer, integer, jsonb, jsonb, text) from public;
grant execute on function create_pending_card_order(uuid, uuid, uuid, text, text, fulfillment_type, integer, integer, integer, integer, jsonb, jsonb, text) to service_role;
