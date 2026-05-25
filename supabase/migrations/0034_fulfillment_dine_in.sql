-- 0034_fulfillment_dine_in.sql
--
-- #148 — dine_in fulfillment type + per-item eligibility flags.
--
-- 1. Widen the fulfillment_type enum with `dine_in`.
-- 2. Add three boolean eligibility columns to menu_items so operators
--    can gate items to specific fulfillment paths (e.g. raw-fish platters
--    that only make sense for dine-in, or catering trays that are
--    pickup/delivery-only). All default true so existing rows backfill
--    to "eligible for everything" — no regression on current behavior.
--
-- The SQL check constraint ensuring at least one eligibility flag is
-- true is enforced at the application layer (Zod .refine() in
-- MenuItemSchema) rather than here, to avoid a CHECK that blocks
-- potential future bulk-import scripts. The Zod gate is the user-facing
-- protection; a DB-level constraint can be added later once the
-- zero-eligibility case is confirmed to be an app-only invariant.

-- Step 1: widen the enum.
-- `add value if not exists` is idempotent — safe to re-run on db reset.
alter type fulfillment_type add value if not exists 'dine_in';

-- Step 2: per-item fulfillment eligibility.
alter table public.menu_items
  add column if not exists dine_in_eligible  boolean not null default true,
  add column if not exists pickup_eligible   boolean not null default true,
  add column if not exists delivery_eligible boolean not null default true;

comment on column public.menu_items.dine_in_eligible is
  'Item appears in get_menu results when the call fulfillment is dine_in. '
  'False marks the item as pickup/delivery-only. Filtered by normalizeMenu '
  'when fulfillment is passed; also checked belt-and-suspenders in '
  'vapi_add_item and admin Manual Order picker.';

comment on column public.menu_items.pickup_eligible is
  'Item appears in get_menu results when the call fulfillment is pickup. '
  'False marks the item as dine-in-only or delivery-only.';

comment on column public.menu_items.delivery_eligible is
  'Item appears in get_menu results when the call fulfillment is delivery. '
  'False marks the item as dine-in-only or pickup-only.';
