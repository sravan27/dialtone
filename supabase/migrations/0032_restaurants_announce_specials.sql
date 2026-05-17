-- =====================================================================
-- 0032 — restaurants.announce_specials_in_greeting
-- =====================================================================
-- Opt-in toggle controlling whether the voice agent announces today's
-- specials in the opening greeting (#137 / #245 follow-up). Default
-- false preserves the pre-#137 behavior: specials only play on the
-- order_only greeting variant (i.e. when reservations are disabled),
-- because mentioning specials before "order or reserve?" pre-frames
-- the call as an order and historically hurt the booking path.
--
-- When true, the renderer adds the specials line to the
-- with-reservations greeting as well, letting operators who run light
-- on reservations (or who actively want to merchandise specials)
-- override the default.
--
-- Per-restaurant toggle; no global setting. Settled via the Settings
-- admin page (#137).

alter table restaurants
  add column announce_specials_in_greeting boolean not null default false;

comment on column restaurants.announce_specials_in_greeting is
  'When true, the opening greeting always mentions today''s specials (when any exist), regardless of whether reservations are enabled. When false (default), specials only appear on the reservations-disabled greeting variant — the historical behavior since #184. Per-restaurant; set via Settings page.';
