-- Beverage KDS (#441) — independent per-station completion.
--
-- 0052 let each station advance its lines new → preparing → ready, but the final
-- ready → completed handoff stayed a single whole-order tap (kitchen_advance_order),
-- so the bar could not clear its finished drinks from the beverage board until the
-- kitchen also finished. The locked V2 model is INDEPENDENT stations: the bar
-- bumps and COMPLETES its own drinks, the kitchen its own food, and the ORDER is
-- completed only once every line is completed.
--
-- This extends station_status with a 'completed' step (per line) and rewrites
-- advance_station_lines to drive ready → completed too, deriving:
--   - orders 'preparing' once any line has started,
--   - orders 'ready'     once every line is ready-or-completed (all cooked),
--   - orders 'completed' once every line is completed (all handed off).
-- The customer SMS still fires exactly once per order-level transition.
--
-- Single-station parity holds: an all-'kitchen' order advances
-- new → preparing → ready → completed on its one portion, deriving exactly the
-- paid → preparing → ready → completed order transitions (+ the same 3 SMS) the
-- whole-order tap produced before.

alter table order_items
  drop constraint order_items_station_status_check;

alter table order_items
  add constraint order_items_station_status_check
    check (station_status in ('new', 'preparing', 'ready', 'completed'));

alter table order_items
  add column completed_at timestamptz;

comment on column order_items.station_status is
  'Beverage KDS (#441): this line''s progress at its station — new → preparing → ready → completed. Each station advances + completes its own lines independently; order status is derived from all lines.';

-- Advance a station's lines by one step (new→preparing, preparing→ready, or
-- ready→completed) and recompute the order's overall status. Returns whether a
-- line advanced and, if THIS call caused an order-level transition, which one
-- ('preparing' | 'ready' | 'completed' | null) — so the caller fires the matching
-- customer SMS exactly once. The SELECT ... FOR UPDATE on the order row serializes
-- concurrent station bumps, so the post-lock order status authoritatively gates
-- each transition: exactly one caller can win each forward step.
create or replace function advance_station_lines(
  p_order_id       uuid,
  p_station        kds_station,
  p_current_status text          -- the station's expected current line status: 'new' | 'preparing' | 'ready'
)
returns table (line_advanced boolean, order_transition text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_next        text;
  v_rows        int;
  v_all_done    boolean;   -- every line completed
  v_all_ready   boolean;   -- every line ready-or-completed (cooked)
  v_any_started boolean;   -- any line past 'new'
  v_order       order_status;
begin
  if p_current_status = 'new' then
    v_next := 'preparing';
  elsif p_current_status = 'preparing' then
    v_next := 'ready';
  elsif p_current_status = 'ready' then
    v_next := 'completed';
  else
    return query select false, null::text;
    return;
  end if;

  -- Advance this station's lines (optimistic guard on their current status).
  update order_items
     set station_status  = v_next,
         prep_started_at  = case when v_next = 'preparing' then now() else prep_started_at end,
         ready_at         = case when v_next = 'ready'      then now() else ready_at end,
         completed_at     = case when v_next = 'completed'  then now() else completed_at end
   where order_id = p_order_id
     and station = p_station
     and station_status = p_current_status;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return query select false, null::text;   -- already advanced / wrong guard
    return;
  end if;

  -- Lock the order row, then derive its status from ALL lines.
  select status into v_order from orders where id = p_order_id for update;

  select bool_and(station_status = 'completed'),
         bool_and(station_status in ('ready', 'completed')),
         bool_or(station_status <> 'new')
    into v_all_done, v_all_ready, v_any_started
    from order_items
   where order_id = p_order_id;

  -- Forward-only transitions, conditional on the (locked) prior status so
  -- exactly one caller wins each step.
  if v_all_done and v_order = 'ready' then
    update orders set status = 'completed', completed_at = now()
     where id = p_order_id and status = 'ready';
    return query select true, 'completed'::text;
  elsif v_all_ready and v_order in ('paid', 'preparing') then
    update orders set status = 'ready',
                      preparing_at = coalesce(preparing_at, now()),
                      ready_at = now()
     where id = p_order_id and status in ('paid', 'preparing');
    return query select true, 'ready'::text;
  elsif v_any_started and v_order = 'paid' then
    update orders set status = 'preparing', preparing_at = now()
     where id = p_order_id and status = 'paid';
    return query select true, 'preparing'::text;
  else
    return query select true, null::text;    -- line advanced, no order-level change
  end if;
end;
$$;

revoke all on function advance_station_lines(uuid, kds_station, text) from public, anon, authenticated;
