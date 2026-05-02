-- =====================================================================
-- M11 — restaurant branding (public access path) — PR #3 review fixes
-- =====================================================================
-- 0007 added the branding columns. This migration completes the
-- access mechanism so the unauthenticated post-payment landing pages
-- (`/orders/:id/paid`, `/orders/:id/cancel`) can actually load
-- per-restaurant branding — `restaurants` RLS is `authenticated`-only
-- and customers paying via SMS link have no session.
--
-- Two changes:
--
-- 1. `logo_url` scheme check — reject anything that isn't http(s) so
--    a malicious / misconfigured value (e.g. `javascript:...`,
--    `data:text/html,...`) can't reach an `<img src>` or CSS
--    `background-image` and bypass browser defenses. Added as a
--    separate ALTER (not folded into 0007) because 0007 has already
--    been applied to local + cloud.
--
-- 2. `get_restaurant_branding(order_id)` SECURITY DEFINER RPC — looks
--    up the restaurant via the order, returns ONLY safe branding
--    fields (no phone, no Stripe IDs, no payment config). Granted to
--    `anon` so the unauthenticated landing pages can call it.
--
--    Scoped by `order_id` (opaque UUID — 122 bits, not enumerable)
--    rather than `restaurant_id` (could be enumerated if slugs leak),
--    matching the design noted in `developer/branding.md`.
-- =====================================================================

alter table restaurants
  add constraint restaurants_logo_url_scheme_chk
  check (logo_url is null or logo_url ~ '^https?://');

create or replace function public.get_restaurant_branding(p_order_id uuid)
returns table (
  restaurant_id   uuid,
  name            text,
  display_name    text,
  logo_url        text,
  primary_color   text,
  secondary_color text,
  font            text,
  tagline         text
)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, r.name, r.display_name, r.logo_url,
         r.primary_color, r.secondary_color, r.font, r.tagline
  from orders o
  join restaurants r on r.id = o.restaurant_id
  where o.id = p_order_id
$$;

comment on function public.get_restaurant_branding(uuid) is
  'Public read path for restaurant branding, scoped by order_id. Returns only the brand fields plus restaurants.id/name. Used by the unauthenticated post-payment landing pages.';

revoke all on function public.get_restaurant_branding(uuid) from public;
grant execute on function public.get_restaurant_branding(uuid) to anon, authenticated;
