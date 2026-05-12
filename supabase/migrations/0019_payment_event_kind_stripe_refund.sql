-- ---------------------------------------------------------------------
-- 0019 — payment_event_kind: add 'stripe_refund' value
-- ---------------------------------------------------------------------
-- Companion to 0020 (shape constraint update). Split into two
-- migrations because PostgreSQL forbids referencing a newly-added enum
-- value within the same transaction (SQLSTATE 55P04: "unsafe use of
-- new value"). 0020 picks up after this commits.
--
-- The admin cancel-order flow (#86) refunds paid card orders via Stripe
-- and logs the refund as a payment_events row for audit. Existing
-- values: 'stripe_webhook' (inbound webhook), 'cash_at_counter'
-- (manual order with cash). 'stripe_refund' is the new
-- admin-initiated outbound refund event.
-- ---------------------------------------------------------------------

alter type payment_event_kind add value if not exists 'stripe_refund';
