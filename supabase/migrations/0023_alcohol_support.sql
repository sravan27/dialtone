-- 0023_alcohol_support.sql
--
-- Foundation for #146 (alcohol support). Three nullable-with-default
-- boolean columns; no enum, no shape constraint, no data migration.
-- All defaults are `false`, so existing rows backfill safely (no
-- historical alcohol items existed).
--
-- Downstream PRs wire the columns into actual behavior:
--   PR2 — voice menu filter + cart-state flag + age-verification line
--   PR3 — kitchen badge (reads order_items.is_alcohol)
--   PR4 — customer SMS annotation
--   PR5 — admin item toggle + settings toggle + state-law deny list
--
-- The finalize RPCs (`finalize_voice_order`, `finalize_cash_order`,
-- `create_pending_card_order`) are NOT updated here. They continue to
-- INSERT order_items rows without specifying is_alcohol, which lands
-- the column default (`false`). PR2/PR5 update each RPC as that flow
-- learns to pass the snapshot through.

alter table restaurants
  add column alcohol_enabled boolean not null default false;

comment on column restaurants.alcohol_enabled is
  'Master gate for alcohol sales. When false the voice agent never offers alcohol items and admin Manual Order picker filters is_alcohol=true items out. Per-state legal restrictions are enforced at the admin settings toggle, not in runtime app logic — the column trusts the operator has verified their license.';

alter table menu_items
  add column is_alcohol boolean not null default false;

comment on column menu_items.is_alcohol is
  'True if this item is alcoholic. Filtered from voice menu and admin Manual Order picker when restaurants.alcohol_enabled is false. Triggers age-verification language in voice + alcohol indicator on kitchen tablet + alcohol annotation on customer SMS. Snapshotted to order_items.is_alcohol at finalize time so historical orders survive menu edits.';

alter table order_items
  add column is_alcohol boolean not null default false;

comment on column order_items.is_alcohol is
  'Snapshot of menu_items.is_alcohol at finalize time. Snapshot pattern matches order_items.name and order_items.base_price_cents — historical orders survive menu edits. Read by kitchen badge, customer SMS annotation, and any reporting that needs to count alcohol revenue.';
