-- 0026_orders_dine_in_metadata.sql
--
-- #149 — three nullable columns on orders to support dine-in pacing,
-- table tracking, and pre-orders without building a full reservation
-- foreign key. All three default null so existing rows backfill safely
-- to ASAP-pickup-no-table behavior (no regression on the current order
-- shape).
--
-- The original #149 scope included a `reservation_id` FK + lookup-by-
-- phone tool + cascade-on-cancel; scoped down (May 11) to just these
-- three columns. Adding `reservation_id` later is non-breaking.

alter table orders
  add column if not exists table_number text,
  add column if not exists target_serve_time timestamptz,
  add column if not exists dine_in_arrive_at timestamptz;

-- Partial index — only orders with a scheduled serve time matter for
-- the kitchen "Scheduled" section + the 30-min promotion timer. Keeps
-- the index small (vast majority of orders are ASAP / null).
create index if not exists orders_target_serve_time_idx
  on orders(target_serve_time)
  where target_serve_time is not null;

comment on column orders.table_number is
  'Table identifier for dine-in orders. Set by staff at seating, or by the customer on the call ("I''m at table 4"). Free-text — most restaurants number tables, some use letters or zone names. Surfaced on the kitchen card and admin order detail panel.';

comment on column orders.target_serve_time is
  'Wall-clock time the order should be ready, stored in UTC. Set when the caller pre-orders for a known time (e.g. their reservation at 7pm). Kitchen surfaces these as scheduled (not urgent) and promotes to urgent ~30 min before this time. NULL for ASAP orders — preserves existing behavior. Voice agent validates: must be > now() and < now() + 14 days.';

comment on column orders.dine_in_arrive_at is
  'Set when the dine-in party arrives at the restaurant, stored in UTC. Used for ops metrics (arrival-to-served time) and kitchen pacing. Set by staff via admin (customer-facing "I''m here" button is out of scope for v1).';
