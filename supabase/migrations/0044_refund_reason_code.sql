-- 0044_refund_reason_code.sql
--
-- Staged cancel/refund flow (#380). Records WHY a refund was issued on
-- the audit row — required when an operator refunds a `ready` order
-- ("Refund anyway"), optional otherwise. Free-text column; the allowed
-- set is enforced at the Edge Function (admin_cancel_order) so adding a
-- code later doesn't need a migration.

alter table payment_events
  add column if not exists refund_reason_code text;

comment on column payment_events.refund_reason_code is
  'Reason an admin-initiated refund was issued (#380), e.g. customer_request / restaurant_error / quality_issue / out_of_stock / other. Set on kind=stripe_refund rows; null otherwise. Required by admin_cancel_order when refunding a ready-stage order.';
