-- 0041_public_menu.sql
--
-- Public, branded menu read path (#361). A customer-facing page at
-- dialtone.menu/m/<slug> (served by the marketing Worker, separate repo)
-- needs the full menu + branding for a restaurant, by slug, with no auth.
--
-- restaurants.slug already exists (citext, unique) — used for subdomains.
-- This migration adds:
--   1. restaurants.website_url — the restaurant's own site, surfaced as a
--      "back to our site" link on the public menu page.
--   2. get_public_menu_by_slug(slug) — SECURITY DEFINER RPC granted to
--      anon (same trust model as get_restaurant_branding / get_order_for_payment:
--      the slug is intentionally public). Returns branding + nested
--      categories/items/modifiers as jsonb, filtered for public display.

alter table restaurants
  add column if not exists website_url text
    check (website_url is null or website_url ~* '^https?://');

comment on column restaurants.website_url is
  'Restaurant''s own public website. Surfaced as a "Visit our site" link on the public menu page (/m/<slug>, #361). Optional; must start with http:// or https://.';

-- Public menu by slug. Returns null when the slug doesn't match an
-- active restaurant. Filtering rules (mirror the customer-orderable view):
--   - only is_active + is_available items
--   - alcohol items hidden unless restaurants.alcohol_enabled
--   - categories outside their per-category serving window (#214) are
--     dropped — the public menu shouldn't show breakfast at 9pm. The
--     window is timezone-aware and handles cross-midnight, matching
--     isCategoryServingNow() in packages/shared/src/voice/menu.ts.
--   - only is_active modifier groups, is_active + is_available options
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
      'website_url',     r.website_url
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
          -- Per-category serving window (#214). Null window = always served.
          -- Cross-midnight when end < start; equal bounds = never served.
          and (
            c.serving_start_time is null
            or (
              case
                when c.serving_end_time > c.serving_start_time then
                  (now() at time zone r.timezone)::time >= c.serving_start_time
                  and (now() at time zone r.timezone)::time < c.serving_end_time
                when c.serving_end_time < c.serving_start_time then
                  (now() at time zone r.timezone)::time >= c.serving_start_time
                  or (now() at time zone r.timezone)::time < c.serving_end_time
                else false
              end
            )
          )
          -- Drop categories whose items all got filtered out (#374 review):
          -- an empty section looks broken on the public page and diverges
          -- from the voice normalization that omits empty categories.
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
  'Public read path for the branded menu page (/m/<slug>, #361), scoped by restaurants.slug. Returns null for an unknown/inactive slug. SECURITY DEFINER + anon grant; the slug is the intentionally-public access key. Hides inactive/unavailable items, alcohol items when alcohol_enabled is false, and categories outside their serving window.';

revoke all on function public.get_public_menu_by_slug(text) from public;
grant execute on function public.get_public_menu_by_slug(text) to anon, authenticated;
