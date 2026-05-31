-- 0043_public_menu_serving_labels.sql
--
-- Public menu: show ALL categories with their serving hours, instead of
-- hiding out-of-window ones (#361 follow-up).
--
-- The original get_public_menu_by_slug (0041) dropped categories outside
-- their per-category serving window, mirroring the voice agent. But the
-- voice agent filters because you can only ORDER what's available now —
-- the public page is for BROWSING, so hiding "Breakfast" at 9pm just
-- looks like a broken/incomplete menu. Instead we return every category
-- (still dropping ones with no visible items) plus its serving_start_time
-- / serving_end_time so the page can render a "Served 7:00–11:00" label.
--
-- The voice path (packages/shared/src/voice/menu.ts normalizeMenu) is
-- unchanged — ordering still respects the window.
--
-- CREATE OR REPLACE (signature unchanged) preserves the existing anon
-- grant.

create or replace function public.get_public_menu_by_slug(p_slug text)
  returns jsonb
  language sql
  stable
  security definer
  set search_path = public
as $function$
  select jsonb_build_object(
    'restaurant', jsonb_build_object(
      'name',            r.name,
      'display_name',    r.display_name,
      'tagline',         r.tagline,
      'logo_url',        r.logo_url,
      'primary_color',   r.primary_color,
      'secondary_color', r.secondary_color,
      'font',            r.font,
      'website_url',     r.website_url,
      -- IANA timezone (e.g. America/Chicago) so the menu page can compute
      -- "served right now" client-side against the per-category serving
      -- windows, not just label the hours (#361 / dialtone_menu#27).
      'timezone',        r.timezone
    ),
    'categories', coalesce((
      select jsonb_agg(cat_rows.cat order by cat_rows.sort_order, cat_rows.name)
      from (
        select
          c.sort_order,
          c.name,
          jsonb_build_object(
            'name',        c.name,
            'description', c.description,
            'sort_order',  c.sort_order,
            -- Serving window as HH:MM (restaurant-local), null when the
            -- category is always available. The page renders a label; it
            -- does NOT hide the category.
            'serving_start_time', to_char(c.serving_start_time, 'HH24:MI'),
            'serving_end_time',   to_char(c.serving_end_time, 'HH24:MI'),
            'items',       it.items
          ) as cat
        from menu_categories c
        -- Compute the (filtered) item list once via lateral so we can both
        -- embed it and drop empty categories without duplicating the filters.
        cross join lateral (
          select coalesce(jsonb_agg(
            jsonb_build_object(
              'name',                i.name,
              'description',         i.description,
              'base_price_cents',    i.base_price_cents,
              'special_price_cents', i.special_price_cents,
              'is_alcohol',          i.is_alcohol,
              'modifier_groups', coalesce((
                select jsonb_agg(
                  jsonb_build_object(
                    'name',           g.name,
                    'is_required',    g.is_required,
                    'min_selections', g.min_selections,
                    'max_selections', g.max_selections,
                    'options', coalesce((
                      select jsonb_agg(
                        jsonb_build_object(
                          'name',              o.name,
                          'price_delta_cents', o.price_delta_cents
                        )
                        order by o.sort_order, o.name
                      )
                      from modifier_options o
                      where o.modifier_group_id = g.id
                        and o.is_active
                        and o.is_available
                    ), '[]'::jsonb)
                  )
                  order by g.sort_order, g.name
                )
                from modifier_groups g
                where g.menu_item_id = i.id
                  and g.is_active
              ), '[]'::jsonb)
            )
            order by i.sort_order, i.name
          ), '[]'::jsonb) as items
          from menu_items i
          where i.category_id = c.id
            and i.is_active
            and i.is_available
            and (r.alcohol_enabled or not i.is_alcohol)
        ) it
        where c.restaurant_id = r.id
          and c.is_active
          -- NOTE: no serving-window filter here (unlike the voice path).
          -- The public menu shows every category with its hours label.
          -- Still drop categories whose items all got filtered out
          -- (unavailable / alcohol-hidden) — an empty section looks broken.
          and jsonb_array_length(it.items) > 0
      ) cat_rows
    ), '[]'::jsonb),
    'last_updated', (
      select max(t) from (
        select max(updated_at) as t from menu_categories where restaurant_id = r.id
        union all
        select max(updated_at) from menu_items where restaurant_id = r.id
        union all
        select max(updated_at) from modifier_groups where restaurant_id = r.id
        union all
        select max(updated_at) from modifier_options where restaurant_id = r.id
      ) m
    )
  )
  from restaurants r
  where r.slug = p_slug
    and r.is_active
$function$;

comment on function public.get_public_menu_by_slug(text) is
  'Public read path for the branded menu page (/m/<slug>, #361), scoped by restaurants.slug. Returns null for an unknown/inactive slug. SECURITY DEFINER + anon grant; the slug is the intentionally-public access key. Hides inactive/unavailable items and alcohol items when alcohol_enabled is false, and drops empty categories. Shows ALL categories with their serving_start_time/serving_end_time (HH:MM) so the page can label hours rather than hide out-of-window categories (the voice/ordering path still filters by window). Returns the restaurant IANA timezone so the page can compute "served now" client-side.';
