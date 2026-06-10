-- Beverage KDS (#441) — Phase 2: per-station completion.
--
-- Each order line tracks its own station's progress (new → preparing → ready).
-- A station advances ITS lines; the order's overall status is DERIVED:
--   - 'preparing' once any line has started,
--   - 'ready'     once every line is ready (all stations done).
-- This keeps the customer-facing lifecycle + SMS identical to today — only the
-- *trigger* moves from one whole-order tap to "the last station finished."
--
-- ADDITIVE: nothing calls advance_station_lines yet (the live kitchen still
-- uses kitchen_advance_order). With every item defaulting to station 'kitchen',
-- a single-station restaurant advancing its one portion derives exactly the
-- same paid → preparing → ready transitions as before — the regression bar.

alter table order_items
  add column station_status text not null default 'new'
    check (station_status in ('new', 'preparing', 'ready')),
  add column prep_started_at timestamptz,
  add column ready_at        timestamptz;

comment on column order_items.station_status is
  'Beverage KDS (#441): this line''s progress at its station — new → preparing → ready. Order status is derived from all lines.';

-- Advance a station's lines on an order by one step and recompute the order''s
-- overall status. Returns whether a line advanced and, if THIS call caused an
-- order-level transition, which one ('preparing' | 'ready' | null) — so the
-- caller fires the matching customer SMS exactly once. The conditional
-- order UPDATE (guarded on the prior status) guarantees exactly-once even when
-- two stations finish concurrently.
create or replace function advance_station_lines(
  p_order_id       uuid,
  p_station        kds_station,
  p_current_status text          -- the station's expected current line status: 'new' | 'preparing'
)
returns table (line_advanced boolean, order_transition text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_next        text;
  v_rows        int;
  v_all_ready   boolean;
  v_any_started boolean;
  v_order       order_status;
begin
  if p_current_status = 'new' then
    v_next := 'preparing';
  elsif p_current_status = 'preparing' then
    v_next := 'ready';
  else
    return query select false, null::text;
    return;
  end if;

  -- Advance this station's lines (optimistic guard on their current status).
  update order_items
     set station_status  = v_next,
         prep_started_at  = case when v_next = 'preparing' then now() else prep_started_at end,
         ready_at         = case when v_next = 'ready'     then now() else ready_at end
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

  select bool_and(station_status = 'ready'), bool_or(station_status <> 'new')
    into v_all_ready, v_any_started
    from order_items
   where order_id = p_order_id;

  -- Forward-only transitions, conditional so exactly one caller wins.
  if v_order = 'paid' and v_all_ready then
    update orders set status = 'ready', preparing_at = coalesce(preparing_at, now()), ready_at = now()
     where id = p_order_id and status = 'paid';
    return query select true, 'ready'::text;
  elsif v_order = 'paid' and v_any_started then
    update orders set status = 'preparing', preparing_at = now()
     where id = p_order_id and status = 'paid';
    return query select true, 'preparing'::text;
  elsif v_order = 'preparing' and v_all_ready then
    update orders set status = 'ready', ready_at = now()
     where id = p_order_id and status = 'preparing';
    return query select true, 'ready'::text;
  else
    return query select true, null::text;    -- line advanced, no order-level change
  end if;
end;
$$;

revoke all on function advance_station_lines(uuid, kds_station, text) from public, anon, authenticated;
