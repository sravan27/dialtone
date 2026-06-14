-- 0055_beverage_console_enabled.sql
--
-- #454: Some restaurants do not run a separate beverage KDS display.
-- Without an explicit per-restaurant signal, beverage-only tickets can
-- disappear from the kitchen board. This flag makes ownership explicit.
--
-- Default false preserves safe single-console behavior: kitchen owns
-- beverage lines unless the operator explicitly enables a separate
-- beverage console in Settings.

alter table restaurants
  add column if not exists beverage_console_enabled boolean not null default false;

comment on column restaurants.beverage_console_enabled is
  'Whether this restaurant runs a separate beverage KDS console. false = kitchen owns beverage lines; true = beverage console owns beverage lines.';
