# Branding for Restaurants

DialTone is a B2B platform — end customers ordering from a restaurant interact with **the restaurant's brand**, not DialTone's. Every customer-facing surface (Stripe Checkout post-payment pages, payment-link SMS, eventually voice greeting copy) renders with per-restaurant identity. This doc captures where the data lives, how to load it, and the render-time fallback rules.

## Schema

Branding fields live as **nullable columns directly on the `restaurants` table** (1:1 relationship — every restaurant has at most one brand identity). See `supabase/migrations/0007_restaurant_branding.sql`.

| Column | Type | Constraint | Purpose |
|---|---|---|---|
| `display_name` | text | ≤80 chars | Public-facing name override. Falls back to `restaurants.name` when null. |
| `logo_url` | text | — | Supabase Storage URL OR external CDN URL. Rendered on customer pages, admin header, eventually SMS / voice. |
| `primary_color` | text | hex `#RRGGBB` | Dominant accent on customer-facing pages and admin chrome. |
| `secondary_color` | text | hex `#RRGGBB` | Supporting accent. Falls back to a derivation of `primary_color` in render code. |
| `font` | text | ≤80 chars | Font family name. Google Fonts entry (loaded at render time) or CSS-safe stack. Falls back to a system stack. |
| `tagline` | text | ≤120 chars | One-line tagline used in SMS signatures and customer post-payment pages. |

**Why columns on `restaurants` rather than a separate `restaurant_brands` table:** the relationship is 1:1, branding is loaded on every customer-facing render (frequent), and a join would cost an extra index lookup per page. Columns directly on the parent are simpler to read, simpler to write, and add no new table / FK / RLS surface area. If the relationship ever becomes 1:N (a tenant operating multiple branded storefronts), split out then.

## Query

```sql
select id, name,
       coalesce(display_name, name) as render_name,
       logo_url, primary_color, secondary_color, font, tagline
  from restaurants
 where id = $1;
```

The `coalesce(display_name, name)` is the canonical way to derive what to show — `display_name` overrides only if explicitly set.

## Render-time fallbacks

Render code (customer success/cancel pages, future SMS templates) MUST handle null branding fields gracefully. None of these are required to display a working page.

| Field null → | Fallback |
|---|---|
| `display_name` | use `name` |
| `logo_url` | omit logo block; show `display_name` as a styled wordmark instead |
| `primary_color` | use a neutral fallback (`#06234B` navy is the default DialTone palette) |
| `secondary_color` | derive from `primary_color` (lighter/darker), or use a neutral grey |
| `font` | system stack: `'-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'` |
| `tagline` | omit the tagline line entirely |

## Public read access

The customer-facing post-payment pages are not authenticated — the customer has no session. The `restaurants` table's RLS policy is `authenticated`-only, so a direct anon query against it returns zero rows. Use the `security definer` RPC instead:

```sql
-- Defined in supabase/migrations/0008_restaurant_branding_public_rpc.sql
select restaurant_id, name, display_name, logo_url,
       primary_color, secondary_color, font, tagline
  from public.get_restaurant_branding($1);  -- $1 = order_id (uuid)
```

From the React side (anon Supabase client):

```ts
const { data, error } = await supabase
  .rpc('get_restaurant_branding', { p_order_id: orderId })
  .maybeSingle();
```

**Why an RPC and not a column-scoped RLS policy:** RLS restricts rows, not columns. To safely expose only branding (no `phone_number`, no `stripe_account_id`) without column-level filtering, the RPC explicitly enumerates the safe subset in its return signature. Anything not in the `returns table (...)` declaration is unreachable, even if RLS is later relaxed.

**Why scoped by `order_id` and not `restaurant_id`:** the `order_id` UUID is 122 random bits — not enumerable. Restaurant slugs are short, human-readable, and may be published in marketing materials, so a public-by-slug lookup would let anyone fetch the brand for any restaurant on the platform. Scoping by order keeps that out of reach for casual scraping.

The RPC is granted `execute` to `anon` and `authenticated`. It does NOT require an authenticated session — the post-payment landing pages can call it directly.

## Where it's used

- **`/orders/:id/paid` and `/orders/:id/cancel`** (admin app, public routes) — Stripe Checkout success/cancel landing pages. Render fully with per-restaurant identity.
- **Admin Settings → Branding** (`/settings/branding`, ManagerRoute-gated; shipped #261) — owner/manager-editable form for `display_name`, `primary_color`, `secondary_color`, `font` (curated `ALLOWED_FONTS` list in `@dialtone/shared/branding`), plus logo upload, with a live preview. `tagline` stays on Settings → General to avoid duplication; the page cross-links to it. Writes validate via `isHexColor` / `isAllowedFont` before persisting.

### Logo Storage bucket (`restaurant-logos`, migration 0047)

- Public bucket; objects keyed `<restaurant_id>/logo.<ext>` so a re-upload upserts over the previous file (no orphans). Allowed types png/jpg/svg/webp, capped at 1 MiB (enforced by the bucket config + the client-side `validateLogoFile` in `apps/admin/src/lib/branding-editor.ts`).
- **RLS** (`storage.objects`): public `select`; `insert`/`update`/`delete` restricted to active `owner`/`manager` staff whose `restaurant_id` equals the object's first path segment (`(storage.foldername(name))[1]::uuid`). A Sui's owner cannot write Rival Ramen's path — covered by `packages/shared/test/db/storage-logos.test.ts`.
- `logo_url` is stored with a `?v=<timestamp>` cache-buster since the object path is stable across re-uploads.
- **SMS templates** (post-M11) — payment-link / status-update SMS get a `tagline` signature line and (where supported by the carrier) the `display_name` as the sender display name.
- **Voice greeting copy** (post-M11) — `vapi_call_start`'s prompt renderer uses `display_name` and `tagline` to personalize the greeting.
