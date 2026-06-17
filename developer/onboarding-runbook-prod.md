# Production Onboarding Runbook — first live restaurant (Al's Place)

**Environment:** PRODUCTION only. Prod Supabase project ref starts `hltm…` (confirm in Dashboard → Project Settings). Prod surfaces: `admin.dialtone.menu`, `kitchen.dialtone.menu`, `pay.dialtone.menu`.
**Audience:** platform admin / founder with prod Dashboard + service-role access.
**Goal:** stand up Al's Place as a real, live tenant in prod and retire the seed restaurants — **without** copying anything from staging (staging's Stripe/Telnyx/Vapi are test/env-specific and don't transfer).

> **Ground rules**
> - Every prod write below is run by a human after review. Nothing here is automated against prod.
> - **Deactivate before you delete.** Reactivating a row is free; undeleting is not.
> - Each SQL block defaults to `rollback;` — review the result, then change the last line to `commit;` and re-run.
> - Run SQL in the **prod** project's SQL Editor (or `psql` against the prod connection string). Never point a staging tool at prod.

---

## What is NOT a launch blocker

Confirmed against the current schema (migration `0063`):

- **No `transaction_fee_bps` column / automated billing enforcement** — the entitlement foundation has `restaurants.tier`, but the Tap-to-Pay pricing schema (#303) still reads that tier later and does not exist here. A voice + SMS-link launch does not need fee automation.
- **Stripe Connect application fees** are likewise deferred — the first launch can run charges on the configured account without `application_fee_amount`.

Launch scope = **voice ordering + SMS payment link + admin + kitchen + reservations.**

---

## Phase 0 — External integrations (longest lead time; start first)

| System | What to obtain | Where it lands |
|---|---|---|
| **Stripe (live)** | Live-mode Connect account for Al's Place, fully onboarded | `restaurants.stripe_account_id` (`acct_…`) + `stripe_onboarding_complete=true` |
| **Stripe webhook** | Prod webhook endpoint → prod `stripe_webhook`, with the live signing secret in the prod Edge Function secret `STRIPE_WEBHOOK_SECRET` | Edge Function secret |
| **Telnyx (prod)** | A prod DID, 10DLC brand+campaign registered for US sending | `restaurants.sms_from_number` (E.164) + prod `TELNYX_*` secrets |
| **Vapi** | Inbound phone number → assistant → **Server URL = prod `vapi_call_start`**. Assistant must have the ElevenLabs API key wired if a custom `voice_id` is used (see `[[project_voice_id_constraint]]`) | Vapi dashboard; the number must equal `restaurants.phone_number` |
| **Pay host** | `als-place.pay.dialtone.menu` | Already covered by the wildcard Worker Route + cert; no per-slug setup. Confirm prod `DIALTONE_CUSTOMER_PAY_HOST=pay.dialtone.menu` |

**Gate:** do not proceed to Phase 1 until Stripe (live `acct_…`) and the Vapi number are in hand. SMS can follow if Telnyx lags, but payment links won't complete without live Stripe.

---

## Phase 1 — Bootstrap the restaurant in prod (platform-admin SQL)

Only a platform admin can do this — there's no "create restaurant" UI yet, and the owner has no login until we create one.

### 1a. Confirm prod schema state

```sql
select version from supabase_migrations.schema_migrations order by version desc limit 1;
-- expect 0063 (or later). If behind, run migrate.yml for production FIRST.
```

### 1b. Create the restaurant + primary location + hours

Real values replace every `XXX`/placeholder. Columns are exact as of `0050`.

```sql
begin;

with new_restaurant as (
  insert into restaurants (
    name, slug, timezone, phone_number,
    tier, trial_ends_at,
    display_name, primary_color, secondary_color, font, tagline, website_url,
    voice_agent_tone, voice_agent_name, voice_agent_greeting, voice_id,
    sms_from_number, stripe_account_id, stripe_onboarding_complete,
    alcohol_enabled, announce_specials_in_greeting, sms_status_updates, is_active
  ) values (
    'Al''s Place',                 -- name: canonical label on tickets/receipts/admin
    'als-place',                   -- slug: → als-place.pay.dialtone.menu (citext, unique)
    'America/Chicago',             -- timezone: IANA
    '+1XXXXXXXXXX',                -- phone_number: MUST equal the Vapi inbound number (E.164)
    'pro', null,                   -- tier/trial: live launch preserves all Pro-entitled surfaces
    'Al''s Place',                 -- display_name: customer-facing
    '#XXXXXX', '#XXXXXX',          -- primary/secondary color (nullable; null = defaults)
    'Inter', 'Tagline here',       -- font, tagline (nullable)
    'https://XXX',                 -- website_url (nullable)
    'warm_casual',                 -- voice_agent_tone: warm_casual | polished | fast_efficient
    'the Al''s Place assistant',   -- voice_agent_name (nullable; pronunciation ok)
    null,                          -- voice_agent_greeting: null = default rendered greeting
    null,                          -- voice_id: null = tone default; set ElevenLabs id only if wired
    '+1XXXXXXXXXX',                -- sms_from_number: prod Telnyx DID (E.164)
    'acct_XXXXXXXX',               -- stripe_account_id: LIVE Connect account
    true,                          -- stripe_onboarding_complete
    false,                         -- alcohol_enabled: owner enables in Settings if licensed
    false,                         -- announce_specials_in_greeting
    true,                          -- sms_status_updates
    true                           -- is_active
  )
  returning id
),
new_location as (
  insert into locations (
    restaurant_id, name, address_line1, city, state, postal_code, country,
    tax_rate_bps, delivery_enabled, delivery_fee_cents, delivery_minimum_cents,
    is_primary, is_active
  )
  select id, 'Al''s Place', '123 Main St', 'City', 'TX', '7XXXX', 'US',
         825,            -- tax_rate_bps: integer basis points (825 = 8.25%)
         false, 0, 0,    -- delivery off by default; owner can enable in Settings
         true, true
  from new_restaurant
  returning id, restaurant_id
)
insert into operating_hours (restaurant_id, location_id, day_of_week, open_time, close_time, is_closed)
select nl.restaurant_id, nl.id, d.dow, time '11:00', time '21:00', false
from new_location nl
cross join generate_series(0,6) as d(dow);   -- day_of_week: 0=Sun … 6=Sat. Edit per real hours.

-- Capture the new ids before committing:
select id as restaurant_id, slug from restaurants where slug = 'als-place';

rollback;  -- review the SELECT output above, then change to: commit;
```

> `state` matters: it drives the alcohol policy deny-list. `tax_rate_bps` is integer basis points — the server computes tax, never the LLM.

### 1c. Create the owner login

`admin_invite_staff` is owner-gated, so the **first** owner is bootstrapped by hand:

1. Prod Dashboard → **Authentication → Users → Invite user** → the owner's real email. Copy the new user's UUID.
2. Link them as owner:

```sql
begin;
insert into staff (user_id, restaurant_id, role, is_active)
values ('<auth-user-uuid>', '<als-place-restaurant_id>', 'owner', true);
select * from staff where restaurant_id = '<als-place-restaurant_id>';
rollback;  -- verify, then commit;
```

3. The owner accepts the invite (sets a password) and signs in at `admin.dialtone.menu`. From here on, **the owner can invite additional staff in-app** (`admin_invite_staff` works once an owner exists).

---

## Phase 2 — Owner builds the rest via the admin UI

Done by the owner at `admin.dialtone.menu` (uses the real product flows; safer than hand-SQL):

- **Menu** — categories, items (spoken names, alcohol flags), modifier groups/options.
- **Hours** — confirm/adjust the seeded 11:00–21:00.
- **Tables + reservation rules** — if reservations are used.
- **Knowledge base** — add narrow single-topic sources, then **Reindex** (Settings → Knowledge).
- **Branding** — logo upload + colors/font (Settings → Branding) if not set in 1b.

---

## Phase 3 — Retire the seed restaurants (Sui's Sushi, Rival Ramen)

### 3a. Diagnose first (never blind-delete)

```sql
select r.name, r.id,
       count(o.id)                                          as orders,
       count(o.id) filter (where o.status = 'paid')          as paid_orders,
       (select count(*) from payment_events pe
          join orders o2 on o2.id = pe.order_id
         where o2.restaurant_id = r.id)                      as payment_events
from restaurants r
left join orders o on o.restaurant_id = r.id
where r.name in ('Sui''s Sushi', 'Rival Ramen')
group by r.name, r.id;
```

### 3b. Deactivate (reversible)

```sql
begin;
update restaurants set is_active = false
where name in ('Sui''s Sushi', 'Rival Ramen');
rollback;  -- confirm row count = 2, then commit;
```

Deactivation hides them from app surfaces while preserving everything. **Only** hard-delete later, once Al's Place is proven live and the diagnostic shows no real data — and if you do, use the single-restaurant-scoped, guarded delete pattern (required `restaurant_id`, default `rollback`), never a name-only `delete`.

---

## Phase 4 — Go-live smoke test (prod, real money, small amounts)

Reuse the M8 live-demo checklist (`developer/m8-live-demo-checklist.md`) as the script. Minimum:

1. **Call** the Vapi number → place a small order → receive the SMS payment link from `als-place.pay.dialtone.menu`.
2. **Pay** with a real card (smallest viable total) → order flips to `paid` → **kitchen board** shows it → SMS receipt arrives.
3. **Reservation** → book → confirm the reminder cron path (prod cron Vault secrets verified active 2026-06-02).
4. **Refund** the test charge in the Stripe Dashboard.
5. Confirm `admin.dialtone.menu` order history shows the order under Al's Place.

---

## Phase 5 — Post-launch watch

- **Sentry** (prod DSN) — watch for 5xx from Edge Functions during the first real calls.
- **Cron health** — `select status_code from net._http_response order by created desc limit 5;` should be 200s for reminders/sweeper.
- **First real orders** — eyeball the first day's orders + SMS delivery (`sms_messages.twilio_status`).

---

## Rollback

Anything wrong mid-launch: `update restaurants set is_active = false where slug = 'als-place';` and reactivate Sui's. Nothing in this runbook deletes data before Phase 3's explicit, reviewed step, so every stage is reversible.
