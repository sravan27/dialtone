-- Beverage KDS (#441) — Phase 1: per-item station classification.
--
-- `menu_items.station` routes an item to a KDS station: 'beverage' → the bar
-- KDS, 'kitchen' → the kitchen KDS. `order_items.station` is the historical
-- snapshot, auto-copied from the menu item at insert time by a trigger so every
-- order path (finalize_voice_order / create_pending_card_order /
-- finalize_cash_order / admin manual) gets it WITHOUT modifying those RPCs.
--
-- Per-station completion state (station_status, ready_at, …) is intentionally
-- deferred to Phase 2 — this migration is inert: with every item defaulting to
-- 'kitchen', behavior is identical to today until an owner classifies an item.

create type kds_station as enum ('kitchen', 'beverage');

alter table menu_items  add column station kds_station not null default 'kitchen';
alter table order_items add column station kds_station not null default 'kitchen';

comment on column menu_items.station is
  'KDS routing (#441): which station prepares this item. beverage → bar KDS; kitchen → kitchen KDS. Owner-set in the menu editor. Default kitchen.';
comment on column order_items.station is
  'Historical snapshot of the menu item''s station at order time, set by the order_items_set_station trigger. Drives which KDS the line appears on.';

-- Snapshot station from the menu item on insert. SECURITY DEFINER so the
-- menu_items read is unaffected by the inserting role's RLS context (the
-- finalize RPCs run elevated; this guarantees the lookup regardless).
-- menu_item_id is always present + valid at insert time (it is only SET NULL
-- later, if the menu item is deleted). A line with no menu item (custom)
-- falls back to 'kitchen'.
create or replace function set_order_item_station()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.station := coalesce(
    (select mi.station from menu_items mi where mi.id = new.menu_item_id),
    'kitchen'
  );
  return new;
end;
$$;

create trigger order_items_set_station
  before insert on order_items
  for each row
  execute function set_order_item_station();
