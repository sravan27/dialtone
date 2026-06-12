-- 0054_tap_to_pay_mvp.sql
--
-- Tap to Pay Phase 3 MVP schema foundation (issue #285):
--   * orders.source gains 'terminal' value (in-person POS orders)
--   * orders.terminal_reader_id text (audit: which Stripe Terminal device)
--   * locations.stripe_terminal_location_id text (Terminal Location on connected account)
--   * restaurants.tap_to_pay_enabled boolean (per-restaurant opt-in, gated on plan_tier)
--
-- Fee rule (canonical, locked June 11, 2026):
--   * source='terminal' (all cases: walk-in or voice-order paid in-person) → flat 1.5% (150 bps) fee
--   * Rationale: Monthly subscription raised to keep transaction rates flat and predictable.
--     Restaurants prefer month + constant rate over per-order tier variation.

-- ===========================================================================
-- 1. Add 'terminal' to orders.source enum
-- ===========================================================================
alter table orders
  drop constraint orders_source_check,
  add constraint orders_source_check
    check (source in ('voice', 'web', 'manual', 'terminal'));

comment on constraint orders_source_check on orders is
  'source values: voice (Vapi), web (future), manual (admin walk-up), terminal (POS in-person)';

-- ===========================================================================
-- 2. Terminal reader audit trail
-- ===========================================================================
alter table orders add column terminal_reader_id text;

comment on column orders.terminal_reader_id is
  'Stripe Terminal device id (tmr_...) that processed the payment. Null unless source=terminal.';

-- ===========================================================================
-- 3. Stripe Terminal Location per physical site
-- ===========================================================================
alter table locations add column stripe_terminal_location_id text;

comment on column locations.stripe_terminal_location_id is
  'Stripe Terminal Location id for this physical site. Created on the connected account (Connect Direct Charge). Null if Terminal not set up for this location.';

-- ===========================================================================
-- 4. Per-restaurant Tap to Pay opt-in
-- ===========================================================================
alter table restaurants add column tap_to_pay_enabled boolean not null default false;

comment on column restaurants.tap_to_pay_enabled is
  'Tap to Pay opt-in flag (admin Settings → Payments). Plan-tier gating is intended in #303 but not enforced by this migration. Enables the companion POS app to create terminal orders and collect payments.';
