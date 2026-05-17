-- =====================================================================
-- 0029 — restaurants.sms_from_number
-- =====================================================================
-- Per-restaurant outbound SMS sender DID (E.164). Required for any
-- multi-tenant deploy: without this column, every restaurant on the
-- same Supabase project shares the env-level TELNYX_FROM_NUMBER, so
-- Shorty's customers receive payment links signed from Sui's DID
-- (or whichever restaurant the env was last configured for). See #218.
--
-- When null, `dispatchSms` falls back to env TELNYX_FROM_NUMBER —
-- preserves single-tenant dev/staging configurations and the current
-- behavior on freshly-migrated databases until each restaurant's
-- owner sets a DID in the admin Settings UI.
--
-- Why a per-row column and not a Telnyx Messaging Profile pool: see
-- [[telnyx-routing-per-env-dids]] — pool routing is a 10DLC compliance
-- shape we deliberately do not use. One DID per restaurant gives the
-- caller a stable, recognizable sender number across every text they
-- receive (payment link, order confirmation, status updates,
-- reservation confirmation + reminder).

alter table restaurants
  add column sms_from_number text
    check (
      sms_from_number is null
      or sms_from_number ~ '^\+[1-9]\d{1,14}$'
    );

comment on column restaurants.sms_from_number is
  'E.164 outbound SMS sender DID for this restaurant (e.g. +19013331451). When null, dispatchSms falls back to env TELNYX_FROM_NUMBER — fine for single-tenant projects but breaks SMS attribution under multi-tenancy. Required-in-practice for prod.';
