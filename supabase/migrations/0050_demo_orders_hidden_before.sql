-- Demo data hygiene (#428): a per-restaurant, non-destructive cutoff for
-- hiding existing orders from the admin orders list + kitchen board during
-- demos. When set, both surfaces hide orders created strictly before this
-- instant. It is a VIEW filter only — no order rows are deleted, and clearing
-- it (set null) restores full visibility. Set/cleared from admin
-- Settings -> Demo controls (owner-only; gated by the existing owner-only
-- restaurants UPDATE RLS policy).

ALTER TABLE restaurants
  ADD COLUMN demo_orders_hidden_before timestamptz;

COMMENT ON COLUMN restaurants.demo_orders_hidden_before IS
  'Demo hygiene (#428): when set, admin orders + kitchen board hide orders created before this instant. Non-destructive view filter; null = show all.';
