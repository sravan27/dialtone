-- 0040_sms_status_updates.sql
--
-- Operator opt-out for customer order-status SMS (#262). When the
-- kitchen advances an order to preparing/ready, kitchen_advance_order
-- fires a status text to the customer. Some operators (counter service,
-- high-volume pickup) don't want these. This column gates that dispatch.
--
-- Default true preserves the current behavior for every existing
-- restaurant — no behavior change until an operator opts out via
-- Settings.

alter table restaurants
  add column if not exists sms_status_updates boolean not null default true;

comment on column restaurants.sms_status_updates is
  'Whether to send customer SMS when the kitchen advances an order to preparing/ready (kitchen_advance_order). Default true. Operator opt-out via Settings.';
