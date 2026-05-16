-- =====================================================================
-- 0028 — menu_categories serving hours
-- =====================================================================
-- Per-category time-of-day availability. A restaurant with multiple
-- service windows (brunch 8am-1pm, dinner 1pm-close) sets the window
-- on each `menu_categories` row. The voice agent filters categories
-- out of `get_menu` when current local time falls outside the window.
-- Items inherit from their category; null on either bound = always
-- available (today's behavior).
--
-- See #211 for the design discussion. Per-item time windows and
-- day-of-week variations are intentionally out of scope for v1.
--
-- Why two columns (not a tsrange / single jsonb): plain `time` lets
-- us compose simple SQL filters in admin UI and PostgREST queries,
-- and the comparison logic in voice/menu.ts is a six-line minutes-
-- since-midnight helper that also handles a cross-midnight window
-- (e.g. late-night 22:00-02:00).

alter table menu_categories
  add column serving_start_time time,
  add column serving_end_time   time;

-- Both-or-neither: half-windows aren't meaningful. Restaurants either
-- specify a service window or leave the category always-available.
alter table menu_categories
  add constraint menu_categories_serving_hours_chk
    check (
      (serving_start_time is null and serving_end_time is null)
      or (serving_start_time is not null and serving_end_time is not null)
    );

comment on column menu_categories.serving_start_time is
  'Start of the daily serving window in restaurant-local time (no day-of-week dimension in v1). Null with serving_end_time also null = always available. Set together with serving_end_time.';

comment on column menu_categories.serving_end_time is
  'End of the daily serving window in restaurant-local time. If <= serving_start_time the window crosses midnight (e.g. 22:00 → 02:00). Null with serving_start_time also null = always available.';
