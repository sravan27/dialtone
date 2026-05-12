-- ---------------------------------------------------------------------
-- 0021 — sms_purpose: add 'order_cancelled' value
-- ---------------------------------------------------------------------
-- Companion to 0019 / 0020 (admin_cancel_order). The cancellation SMS
-- dispatched by admin_cancel_order needs its own audit-distinct purpose
-- so sms_messages.purpose reads correctly. Using 'order_completed' was
-- semantically wrong (Greptile P1 on PR #139) — every cancellation in
-- the log would look like a completion notification.
--
-- No shape constraint changes; the sms_messages table doesn't gate
-- columns on purpose. So this can ship in one statement.
-- ---------------------------------------------------------------------

alter type sms_purpose add value if not exists 'order_cancelled';
