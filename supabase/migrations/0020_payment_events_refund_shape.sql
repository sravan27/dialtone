-- ---------------------------------------------------------------------
-- 0020 — payment_events: extend shape constraint for stripe_refund
-- ---------------------------------------------------------------------
-- Companion to 0019 (enum value addition). The shape guard must allow
-- stripe_refund rows: stripe_event_id and stripe_event_type are NULL
-- (no webhook involved), matching the cash_at_counter pattern.
--
-- stripe_payment_intent_id carries the refunded PI (same column the
-- webhook row uses), amount_cents carries the refund amount, and
-- raw_payload carries the full Stripe refund response object (re_xxx,
-- amount, status, etc.) for audit.
-- ---------------------------------------------------------------------

alter table payment_events
  drop constraint if exists payment_events_shape_chk;

alter table payment_events
  add constraint payment_events_shape_chk check (
    (kind = 'stripe_webhook'  and stripe_event_id is not null and stripe_event_type is not null) or
    (kind = 'stripe_refund'   and stripe_event_id is null     and stripe_event_type is null) or
    (kind = 'cash_at_counter' and stripe_event_id is null     and stripe_event_type is null)
  );

comment on column payment_events.kind is
  'stripe_webhook = created by stripe_webhook Edge Function on an inbound webhook; cash_at_counter = manual admin order where staff collected cash; stripe_refund = admin-initiated refund issued by admin_cancel_order.';
