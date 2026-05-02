-- =====================================================================
-- M11 — restaurant branding (promoted from planned-migrations)
-- =====================================================================
-- Adds the branding fields used by customer-facing surfaces — initially
-- the Stripe Checkout post-payment landing pages (`/orders/:id/paid`
-- and `/orders/:id/cancel`) served from the admin app, and later by the
-- admin Settings UI, SMS templates, and voice greeting copy.
--
-- Promoted ahead of M11 because the success/cancel page work depends on
-- it: customers paying for an order interact with the *restaurant's*
-- brand, not DialTone's, so the post-payment pages must render with
-- per-restaurant identity. See `developer/branding.md`.
--
-- All columns are nullable. Render code falls back to safe defaults
-- (system font stack, neutral palette, `restaurants.name` as display
-- name) so existing seeded restaurants keep working without backfill.
--
-- Logo storage: `logo_url` points at a Supabase Storage object OR an
-- external CDN URL. Bucket provisioning + upload UX are admin-app
-- concerns (M11 Settings surface), not migration concerns.
-- =====================================================================

alter table restaurants
  add column display_name    text check (display_name is null or char_length(display_name) <= 80),
  add column logo_url        text,
  add column primary_color   text check (primary_color is null or primary_color ~ '^#[0-9a-fA-F]{6}$'),
  add column secondary_color text check (secondary_color is null or secondary_color ~ '^#[0-9a-fA-F]{6}$'),
  add column font            text check (font is null or char_length(font) <= 80),
  add column tagline         text check (tagline is null or char_length(tagline) <= 120);

comment on column restaurants.display_name    is 'Optional public-facing name override. Falls back to restaurants.name when null.';
comment on column restaurants.logo_url        is 'Supabase Storage URL or external CDN URL for the restaurant logo. Rendered in admin header, customer post-payment pages, and (eventually) SMS sender / voice greeting copy.';
comment on column restaurants.primary_color   is 'Hex color (e.g. #1F4068) used as the dominant accent on customer-facing pages and admin chrome. Optional.';
comment on column restaurants.secondary_color is 'Hex color used as the supporting accent. Optional. Falls back to a derivation of primary_color in render code.';
comment on column restaurants.font            is 'Font family name. Either a Google Fonts entry (loaded at render time) or a CSS-safe stack. Optional, defaults to a system stack.';
comment on column restaurants.tagline         is 'Short one-line tagline (≤120 chars) used in SMS signatures and customer post-payment pages. Optional.';
