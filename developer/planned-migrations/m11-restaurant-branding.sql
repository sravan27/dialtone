-- =====================================================================
-- M11 planned migration — restaurant branding
-- =====================================================================
-- STATUS: NOT YET APPLIED. Move into `supabase/migrations/` with the
-- next sequential number when M11 implementation begins. Migration
-- numbers are NOT reserved in advance because M7 / M8.5-ish (if any) /
-- M9 will land migrations first and should get the lower numbers.
--
-- Scope: adds the three branding fields required by the Admin Settings
-- surface in M11. All columns are nullable so existing rows do not
-- break; the admin UI renders defaults when fields are empty.
--
-- Logo storage: `logo_url` points at a Supabase Storage object. The
-- bucket + upload path are an admin-app concern, not a migration one —
-- decision deferred to implementation.
-- =====================================================================

alter table restaurants
  add column logo_url    text,
  add column brand_color text check (brand_color is null or brand_color ~ '^#[0-9a-fA-F]{6}$'),
  add column tagline     text check (tagline is null or char_length(tagline) <= 120);

comment on column restaurants.logo_url    is 'Supabase Storage object URL for the restaurant logo. Rendered in admin header, SMS sender, and voice greeting copy.';
comment on column restaurants.brand_color is 'Hex color (e.g. #1F4068) used for admin accent color and customer-facing SMS copy styling. Optional.';
comment on column restaurants.tagline     is 'Short one-line tagline (≤120 chars) used in SMS signatures and voice greeting openers. Optional.';
