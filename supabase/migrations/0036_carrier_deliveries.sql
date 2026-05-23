-- 0036 — carrier_deliveries + webhook audit + markup/tip columns (#310)
-- =====================================================================
-- Phase 3 PR A — schema foundation for DoorDash Drive integration
-- (with Uber Direct slotted in as a future enum sibling). Three pieces:
--
--   1. `carrier_provider` enum — doordash / uber_direct / self_delivery
--   2. `carrier_deliveries` table — 1:1 with orders for delivery
--      fulfillment, populated by `carrier_accept_quote` and mutated by
--      `carrier_webhook`. Two fee columns (raw + marked-up) so we can
--      reconcile DoorDash's charge against what the customer paid.
--   3. `carrier_webhook_events` audit table — idempotency on the
--      synthesized key (provider, external_delivery_id, event_name,
--      event_at). DoorDash payloads have no `event_id` of their own.
--   4. `restaurants.carrier_markup_bps` (default 1000 = 10%, per Phase 0).
--   5. `orders.carrier_tip_cents` — captured on /p/<short_code> alongside
--      restaurant tip and passed through to DoorDash at accept time.
--
-- Webhook auth (DOORDASH_WEBHOOK_AUTHORIZATION) is single-token Basic;
-- there is NO HMAC on the payload, so the audit table is the trust
-- anchor for idempotency. See AGENTS.md note (added in PR #313).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Provider enum
-- ---------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_type where typname = 'carrier_provider') then
    create type carrier_provider as enum ('doordash', 'uber_direct', 'self_delivery');
  end if;
end
$$;

-- ---------------------------------------------------------------------
-- 2. carrier_deliveries
-- ---------------------------------------------------------------------
create table if not exists carrier_deliveries (
  id                    uuid primary key default gen_random_uuid(),
  order_id              uuid not null references orders(id) on delete cascade,
  provider              carrier_provider not null,
  external_delivery_id  text not null,
  -- DoorDash's delivery_status verbatim ("quote" -> "accepted" ->
  -- "DASHER_CONFIRMED" -> ... -> "DASHER_DROPPED_OFF" / "DELIVERY_CANCELLED").
  -- Stored as text rather than enum because the carrier's set of values
  -- evolves; we don't want a migration every time DoorDash adds a state.
  status                text not null,
  -- Raw DoorDash quoted fee at accept time, in cents. Authoritative for
  -- DialTone-to-DoorDash reconciliation.
  actual_fee_cents      integer,
  -- Marked-up fee actually charged to the customer (food_subtotal-style
  -- math handled in the Edge Function: round(actual * (10000+bps) / 10000)).
  marked_up_fee_cents   integer,
  -- Driver tip captured on /p/<short_code> alongside restaurant tip.
  -- Mirrors orders.carrier_tip_cents at accept time (we keep both so
  -- accounting queries on this table stand alone without an orders join).
  tip_cents             integer,
  currency              text not null default 'usd',
  -- Populated as DoorDash webhook events arrive.
  dasher_name           text,
  dasher_phone          text,
  tracking_url          text,
  pickup_eta            timestamptz,
  dropoff_eta           timestamptz,
  raw_payload           jsonb,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  -- DoorDash treats external_delivery_id as the idempotency key on
  -- POST /quotes/{id}/accept. We mirror that contract on our side.
  unique (provider, external_delivery_id)
);

create index if not exists carrier_deliveries_order_idx
  on carrier_deliveries(order_id);

comment on table carrier_deliveries is
  '1:1 with orders for delivery fulfillment routed through a carrier (DoorDash Drive v1, Uber Direct future). Service-role writes only; admins read via the SELECT policy that joins to orders + staff.';

alter table carrier_deliveries enable row level security;

-- SELECT policy: active staff of the order's restaurant can read.
-- Service_role bypasses RLS for writes (carrier_accept_quote +
-- carrier_webhook both run as service_role).
create policy "carrier_deliveries_select_own_restaurant"
  on carrier_deliveries for select
  to authenticated
  using (
    exists (
      select 1
      from orders o
      join staff s on s.restaurant_id = o.restaurant_id
      where o.id = carrier_deliveries.order_id
        and s.user_id = auth.uid()
        and s.is_active = true
    )
  );

-- ---------------------------------------------------------------------
-- 3. carrier_webhook_events — audit + idempotency
-- ---------------------------------------------------------------------
-- DoorDash sends each webhook event up to 3 times on non-2xx; events
-- can also arrive out of order. The unique constraint on
-- (provider, external_delivery_id, event_name, event_at) deduplicates
-- replays. event_at is the payload's `updated_at` — what DoorDash
-- considers the event timestamp — NOT received_at.
-- ---------------------------------------------------------------------
create table if not exists carrier_webhook_events (
  id                    bigserial primary key,
  provider              carrier_provider not null,
  external_delivery_id  text not null,
  event_name            text not null,
  event_at              timestamptz not null,
  payload               jsonb not null,
  received_at           timestamptz not null default now(),
  unique (provider, external_delivery_id, event_name, event_at)
);

create index if not exists carrier_webhook_events_lookup_idx
  on carrier_webhook_events(provider, external_delivery_id, event_at desc);

comment on table carrier_webhook_events is
  'Audit + idempotency trail for inbound carrier webhooks. Synthesized idempotency key (provider, external_delivery_id, event_name, event_at) since DoorDash payloads carry no event_id.';

alter table carrier_webhook_events enable row level security;
-- No policies — service_role only. Admins do not need raw event access.

-- ---------------------------------------------------------------------
-- 4. restaurants.carrier_markup_bps
-- ---------------------------------------------------------------------
-- Per Phase 0 decision 2 (markup model, 10% default, per-restaurant
-- override). Customer-facing delivery_fee_cents = round(actual_fee_cents
-- * (10000 + carrier_markup_bps) / 10000).
-- ---------------------------------------------------------------------
alter table restaurants
  add column if not exists carrier_markup_bps integer not null default 1000;

comment on column restaurants.carrier_markup_bps is
  'Basis-points markup applied to the carrier''s quoted delivery fee. 1000 = 10% (DialTone default). Per-restaurant override (no per-tier default fallback per Phase 0).';

-- ---------------------------------------------------------------------
-- 5. orders.carrier_tip_cents
-- ---------------------------------------------------------------------
-- Captured on /p/<short_code> alongside the restaurant tip. Single
-- Stripe Checkout Session includes this; DoorDash accept call uses it.
-- Per the Phase 0 amendment (2026-05-23): no two-step charge, no
-- driver_tip_capture payment_event_kind.
-- ---------------------------------------------------------------------
alter table orders
  add column if not exists carrier_tip_cents integer;

comment on column orders.carrier_tip_cents is
  'Driver tip in cents captured at payment time on /p/<short_code>. Passed to carrier_accept_quote at acceptance; locked thereafter per DoorDash Drive contract.';
