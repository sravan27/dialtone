# DialTone — New Restaurant Onboarding Runbook

**Status:** Draft (2026-05-14)
**Companion to:** [m8-runbook.md](m8-runbook.md), [branding.md](branding.md), [dialtone-vapi-prompt.md](dialtone-vapi-prompt.md)
**Audience:** DialTone ops engineer / founder onboarding a real customer.

This runbook covers the end-to-end provisioning of a new restaurant tenant from "we just signed them" to "their phone agent answers a real call and the kitchen prints a paid order." Onboarding is **SQL-driven via the Supabase Dashboard** — there is no admin "create restaurant" UI in v1 (deferred to M12). External-system steps (Vapi, Stripe Connect) happen in their own dashboards.

> **Naming:** "Restaurant" is the tenant. Each restaurant has one **location** in v1 (schema anticipates many). Each restaurant has one **Twilio destination number** that routes to a Vapi assistant.

## Table of contents

- [Prerequisites](#prerequisites)
- [The onboarding sequence](#the-onboarding-sequence)
- [Step 1 — Restaurant + location row](#step-1--restaurant--location-row)
- [Step 2 — Operating hours + reservation rules](#step-2--operating-hours--reservation-rules)
- [Step 3 — Branding](#step-3--branding)
- [Step 4 — Voice agent config](#step-4--voice-agent-config)
- [Step 5 — Menu (categories, items, modifiers)](#step-5--menu-categories-items-modifiers)
- [Step 6 — Dining tables (if reservations)](#step-6--dining-tables-if-reservations)
- [Step 7 — Knowledge base (optional)](#step-7--knowledge-base-optional)
- [Step 8 — Auth: invite owner + staff](#step-8--auth-invite-owner--staff)
- [Step 9 — Vapi assistant + phone routing](#step-9--vapi-assistant--phone-routing)
- [Step 10 — Stripe Connect onboarding](#step-10--stripe-connect-onboarding)
- [Step 11 — Alcohol setting (state gate)](#step-11--alcohol-setting-state-gate)
- [Step 12 — End-to-end smoke test](#step-12--end-to-end-smoke-test)
- [Troubleshooting](#troubleshooting)
- [What's deferred (don't try to do these in v1)](#whats-deferred-dont-try-to-do-these-in-v1)

---

## Prerequisites

Before starting, confirm you have:

| Resource | Where | Notes |
|---|---|---|
| Supabase Dashboard access (prod project) | dashboard → klzznfagrtormretqsgb | SQL editor + Auth admin |
| Telnyx Mission Control access | [portal.telnyx.com](https://portal.telnyx.com) | DID provisioning if a new number is needed |
| Vapi dashboard access | [vapi.ai dashboard](https://dashboard.vapi.ai) | Assistants + Phone Numbers |
| Stripe account (live mode) | [dashboard.stripe.com](https://dashboard.stripe.com) | Connect → onboard the restaurant |
| The restaurant's intake packet | (whatever you collected at sign-up) | Name, address, hours, menu, logo, payment info, state for alcohol gate |

**Customer-supplied intake (collect upfront — re-asking later is friction):**

- [ ] Legal name + display/marketing name (these often differ)
- [ ] Service address (street, city, state, postal code) + timezone
- [ ] Phone number they want callers to dial (we'll provision a new Telnyx DID OR port their existing — see Step 9)
- [ ] Hours of operation per day-of-week (open/close times, or `is_closed`)
- [ ] Tax rate (we store basis points: 8.75% → `875`)
- [ ] Logo file + brand colors (hex) + preferred font + tagline (all optional, but they look cheap without)
- [ ] Voice agent tone preference: `warm_casual` | `polished` | `fast_efficient`
- [ ] Menu (we'll bulk-import via SQL — Step 5 has the template)
- [ ] Reservations? If yes: max party size, lead time, dining table layout
- [ ] Knowledge base content? Dietary, allergens, parking, FAQ — anything the agent should answer about that isn't in the menu
- [ ] Alcohol on the menu? If yes, confirm state allows alcohol-via-pickup (see Step 11)
- [ ] Stripe: do they have an existing Stripe account they want to use, or are we starting fresh under DialTone Connect?

---

## The onboarding sequence

Order matters — later steps depend on UUIDs/rows from earlier steps.

```
1. restaurant + location          (SQL)
2. operating_hours + rules        (SQL, depends on 1)
3. branding                       (SQL, depends on 1)
4. voice agent config             (SQL, depends on 1)
5. menu                           (SQL, depends on 1)
6. dining_tables                  (SQL, depends on 1, only if reservations)
7. knowledge_sources              (SQL + Edge Function, depends on 1)
8. auth users + staff rows        (Supabase Auth + SQL, depends on 1)
9. Vapi assistant + DID routing   (Vapi + Telnyx dashboards, depends on 1)
10. Stripe Connect onboarding     (Stripe dashboard, depends on 1)
11. alcohol toggle                (admin UI OR SQL, depends on 1)
12. smoke test                    (live call + admin login + kitchen login)
```

Run all SQL in the Supabase Dashboard SQL editor against the **production** project (or staging if dry-running). **Always do staging first for the very first time you run this runbook**, then production.

---

## Step 1 — Restaurant + location row

Generate the IDs once and reuse them in every subsequent step. Easiest: run `select gen_random_uuid();` twice in the SQL editor and copy both UUIDs into a scratch note.

```sql
-- Step 1 — substitute every <PLACEHOLDER> below
insert into restaurants (
  id, name, slug, timezone, phone_number,
  voice_agent_tone, is_active
) values (
  '<RESTAURANT_ID>',                     -- gen_random_uuid()
  '<Legal Name e.g. "Acme Pizza">',
  '<url-slug e.g. "acme-pizza">',        -- citext, must be unique across all tenants
  '<IANA tz e.g. "America/Chicago">',    -- restaurants are wall-clock-correct only when this is right
  '<E.164 e.g. "+13125550100">',         -- the number callers dial; required for voice routing in Step 9
  'warm_casual',                         -- or 'polished' / 'fast_efficient'
  true
);

insert into locations (
  id, restaurant_id, name,
  address_line1, address_line2, city, state, postal_code,
  delivery_enabled, delivery_radius_miles, delivery_fee_cents, delivery_minimum_cents,
  tax_rate_bps, is_primary, is_active
) values (
  '<LOCATION_ID>',                       -- gen_random_uuid()
  '<RESTAURANT_ID>',
  '<Location label e.g. "Downtown">',
  '<Street>', null, '<City>', '<2-letter state>', '<ZIP>',
  false,                                 -- delivery_enabled — voice agent is pickup-only (#147), but admin Manual Order honors this for staff-handled delivery
  null, 0, 0,                            -- delivery_radius_miles, delivery_fee_cents, delivery_minimum_cents (all 0/null when delivery disabled)
  <TAX_RATE_BPS>,                        -- e.g. 875 for 8.75%
  true, true
);
```

**Verify:**

```sql
select r.name, r.slug, r.timezone, r.phone_number, l.name as location, l.tax_rate_bps
  from restaurants r join locations l on l.restaurant_id = r.id
 where r.id = '<RESTAURANT_ID>';
```

**Common gotchas:**

- `slug` is `citext unique` — if it collides, the insert fails. Pick something unmistakable.
- `timezone` is read by the voice agent for "today's hours" and "is currently open" computation. A wrong tz means the agent will tell callers the restaurant is closed at lunch. Use IANA names (`America/Chicago`, `America/New_York`), never abbreviations.
- `phone_number` MUST be E.164 (`+1` + 10 digits for US). The Vapi → Edge Function lookup matches this string exactly. See [supabase/functions/_shared/context.ts](../supabase/functions/_shared/context.ts) — `lookupRestaurantByDestination`.
- `tax_rate_bps` is integer basis points. Triple-check: 8.75% = `875`, NOT `8.75` and NOT `0.0875`.

---

## Step 2 — Operating hours + reservation rules

Seed all 7 days even if some are `is_closed=true` — the voice agent's "today's hours" lookup expects exactly one row per day-of-week.

```sql
-- 7 rows; tweak open/close per day, set is_closed=true for closed days
insert into operating_hours (restaurant_id, location_id, day_of_week, open_time, close_time, is_closed) values
  ('<RESTAURANT_ID>', '<LOCATION_ID>', 0, '11:00', '21:00', false),  -- Sunday
  ('<RESTAURANT_ID>', '<LOCATION_ID>', 1, '11:00', '21:00', false),  -- Monday
  ('<RESTAURANT_ID>', '<LOCATION_ID>', 2, '11:00', '21:00', false),  -- Tuesday
  ('<RESTAURANT_ID>', '<LOCATION_ID>', 3, '11:00', '21:00', false),  -- Wednesday
  ('<RESTAURANT_ID>', '<LOCATION_ID>', 4, '11:00', '21:00', false),  -- Thursday
  ('<RESTAURANT_ID>', '<LOCATION_ID>', 5, '11:00', '22:30', false),  -- Friday
  ('<RESTAURANT_ID>', '<LOCATION_ID>', 6, '11:00', '22:30', false);  -- Saturday
```

Reservation rules: insert exactly one row per location, regardless of whether reservations are enabled. The `reservations_enabled` boolean is what gates the voice agent's reservation tools.

```sql
insert into reservation_rules (
  restaurant_id, location_id,
  reservations_enabled, max_party_size,
  min_lead_time_minutes, max_lead_time_days,
  default_duration_minutes, max_covers_per_slot,
  slot_interval_minutes, reminder_hours_before
) values (
  '<RESTAURANT_ID>', '<LOCATION_ID>',
  <true|false>,        -- enable/disable reservations entirely
  8,                   -- max party size — 8 is a sane default; raise for larger venues
  60,                  -- min lead time in minutes (declines bookings under this)
  30,                  -- max lookahead in days
  90,                  -- table held for 90 min by default
  24,                  -- max simultaneous covers in any one slot interval
  30,                  -- slot granularity — 30 min slots
  2                    -- send reminder SMS this many hours before
);
```

**Verify:**

```sql
select day_of_week, open_time, close_time, is_closed
  from operating_hours where location_id = '<LOCATION_ID>'
 order by day_of_week;

select reservations_enabled, max_party_size from reservation_rules where location_id = '<LOCATION_ID>';
```

---

## Step 3 — Branding

All branding columns are nullable; render code falls back to safe defaults (system font, neutral palette, `restaurants.name` as display name). But branded customer-facing pages look 10× more credible — push the operator to give you logo + colors.

```sql
update restaurants set
  display_name    = '<spoken/marketing name e.g. "Acme">',  -- optional, ≤80 chars; falls back to .name
  logo_url        = '<https URL or Supabase Storage path>', -- optional
  primary_color   = '<#hex e.g. "#10b981">',                -- optional, must match ^#[0-9a-fA-F]{6}$
  secondary_color = '<#hex>',                               -- optional
  font            = '<Google Font family name e.g. "Playfair Display">',  -- optional, ≤80 chars
  tagline         = '<short marketing line>'                -- optional, ≤120 chars
where id = '<RESTAURANT_ID>';
```

**Logo storage:** if the operator gave you an image, upload it via Supabase Dashboard → Storage → `branding` bucket, then paste the public URL into `logo_url`. External CDN URLs work too. Keep < 200 KB, 512×512 ideally.

**See:** [developer/branding.md](branding.md) for fallback rules, font safety, and the `get_restaurant_branding` SECURITY DEFINER RPC that powers customer-facing post-payment pages.

**Verify:** sign in to admin app as a staff member of this restaurant (Step 8), confirm the sidebar shows the brand color + logo + display_name. Or hit the public RPC:

```sql
-- after Step 12's first paid order
select * from get_restaurant_branding('<some_order_id>');
```

---

## Step 4 — Voice agent config

The agent's tone is set in Step 1 (`voice_agent_tone`). Optional voice ID + name + custom greeting tune the agent further:

```sql
update restaurants set
  voice_agent_name     = '<name the agent answers to e.g. "Mai">',  -- optional; null = no name disclosure
  voice_agent_greeting = '<custom first-message override>',         -- optional; null = use tone preset default
  voice_id             = '<ElevenLabs voice ID>'                    -- optional; null = tone preset default voice
where id = '<RESTAURANT_ID>';
```

**About `voice_id`:** custom ElevenLabs voice IDs only resolve when the Vapi assistant has the ElevenLabs API key configured on its side (see [memory/project_voice_id_constraint.md](../memory/project_voice_id_constraint.md) — verified working 2026-05-14). If you set `voice_id` and Vapi returns "Couldn't get assistant" on the first call, that's the symptom. Either configure the ElevenLabs API key on the Vapi assistant or null the column out.

**About `voice_agent_name`:** if set, the agent identifies itself with this name when callers ask "who am I speaking to?" Use phonetic respelling for names TTS mispronounces (`'My-tay'` instead of `'Maite'`).

**About `voice_agent_greeting`:** overrides the tone-driven default. Leave null unless the operator has very specific opening copy. Tone defaults are strong:

| Tone | Default order-only greeting (no reservations) |
|---|---|
| `warm_casual` | "Hi, thanks for calling {{restaurant_name}}! What can I get started for you today?" |
| `polished` | "Thank you for calling {{restaurant_name}}. How may I help you?" |
| `fast_efficient` | "{{restaurant_name}} — what would you like to order?" |

(Reservations-enabled variants are different — see [packages/shared/src/voice/prompt.ts](../packages/shared/src/voice/prompt.ts) `DEFAULT_GREETINGS`.)

---

## Step 5 — Menu (categories, items, modifiers)

This is the largest data load. Cascade is **categories → items → modifier_groups → modifier_options**. Do not interleave inserts across levels — finish one level before starting the next.

For all but the smallest menus (< 10 items), build the SQL offline in a spreadsheet and paste the whole batch. The seed file at [supabase/seed.sql](../supabase/seed.sql) lines ~270–404 has Sui's Sushi as a complete reference; copy its shape.

**Skeleton:**

```sql
-- Categories (one row per top-level menu section)
insert into menu_categories (id, restaurant_id, name, sort_order, is_active) values
  ('<CAT_1_ID>', '<RESTAURANT_ID>', 'Appetizers',   0, true),
  ('<CAT_2_ID>', '<RESTAURANT_ID>', 'Sushi Rolls',  1, true),
  ('<CAT_3_ID>', '<RESTAURANT_ID>', 'Drinks',       2, true);

-- Items (FK to category)
insert into menu_items (id, restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active, is_alcohol) values
  ('<ITEM_1_ID>', '<RESTAURANT_ID>', '<CAT_1_ID>', 'Edamame',         'Steamed soybeans',  599, 0, true, true, false),
  ('<ITEM_2_ID>', '<RESTAURANT_ID>', '<CAT_2_ID>', 'California Roll', 'Crab, avo, cuke',   999, 0, true, true, false),
  ('<ITEM_3_ID>', '<RESTAURANT_ID>', '<CAT_3_ID>', 'Sapporo (22oz)',  'Japanese lager',    899, 0, true, true, true);   -- is_alcohol=true

-- Modifier groups (FK to item; one item can have many groups)
insert into modifier_groups (id, restaurant_id, menu_item_id, name, description, is_required, min_selections, max_selections, sort_order, is_active) values
  ('<GROUP_1_ID>', '<RESTAURANT_ID>', '<ITEM_2_ID>', 'Rice preference', null, true,  1, 1, 0, true),    -- required, exactly 1
  ('<GROUP_2_ID>', '<RESTAURANT_ID>', '<ITEM_2_ID>', 'Sauce drizzle',   null, false, 0, 1, 1, true);    -- optional, ≤1

-- Options (FK to group)
insert into modifier_options (id, restaurant_id, modifier_group_id, name, price_delta_cents, is_default, is_available, is_active, sort_order) values
  -- Rice preference
  ('<OPT_1_ID>', '<RESTAURANT_ID>', '<GROUP_1_ID>', 'White rice',  0,  true,  true, true, 0),
  ('<OPT_2_ID>', '<RESTAURANT_ID>', '<GROUP_1_ID>', 'Brown rice',  50, false, true, true, 1),
  -- Sauce drizzle
  ('<OPT_3_ID>', '<RESTAURANT_ID>', '<GROUP_2_ID>', 'Eel sauce',   0,  false, true, true, 0),
  ('<OPT_4_ID>', '<RESTAURANT_ID>', '<GROUP_2_ID>', 'Spicy mayo',  0,  false, true, true, 1);
```

**Conventions to honor:**

- `sort_order` ascending — drives display order in admin + voice agent listing
- `is_active` — soft-delete (also hides from voice agent's `get_menu`)
- `is_available` — "86'd" toggle for short-term outages without losing menu data
- `is_alcohol` — set on alcoholic items; only effective when `restaurants.alcohol_enabled=true` (Step 11)
- Drop the literal name `'None'` from option names — the voice menu filter strips them server-side as of #166 ([packages/shared/src/voice/menu.ts](../packages/shared/src/voice/menu.ts)). If the operator wants "no sauce" semantics, just leave the optional group with `min_selections=0` and the customer omits a pick.
- `min_selections >= 1` makes a group required even when `is_required=false`; the voice validator keys off `min_selections` (per #157), so set both consistently.

**Verify:**

```sql
-- The voice agent's view of the menu — should match what the operator gave you
select c.name as category, i.name as item, i.base_price_cents,
       (select count(*) from modifier_groups g where g.menu_item_id = i.id and g.is_active) as group_count
  from menu_categories c
  join menu_items i on i.category_id = c.id
 where c.restaurant_id = '<RESTAURANT_ID>'
   and c.is_active and i.is_active and i.is_available
 order by c.sort_order, i.sort_order;
```

After menu is loaded, **the operator can self-serve menu edits** via admin app → Menu page (CRUD on items/groups/options). The bulk-load is only for the initial import.

---

## Step 6 — Dining tables (if reservations)

Skip this if `reservation_rules.reservations_enabled=false`. Tables drive `check_availability` capacity computation.

```sql
insert into dining_tables (id, restaurant_id, location_id, label, capacity, tags, is_active) values
  (gen_random_uuid(), '<RESTAURANT_ID>', '<LOCATION_ID>', 'T1', 2, '{}',         true),
  (gen_random_uuid(), '<RESTAURANT_ID>', '<LOCATION_ID>', 'T2', 4, '{booth}',    true),
  (gen_random_uuid(), '<RESTAURANT_ID>', '<LOCATION_ID>', 'T3', 6, '{patio}',    true),
  (gen_random_uuid(), '<RESTAURANT_ID>', '<LOCATION_ID>', 'T4', 8, '{patio}',    true),
  (gen_random_uuid(), '<RESTAURANT_ID>', '<LOCATION_ID>', 'B1', 2, '{bar}',      true);
```

`tags` is `text[]` — operator-defined seating-section labels the agent can match against if a caller asks for "a booth" / "patio" / "at the bar". Empty `'{}'` = no preference filter applies.

**Verify:**

```sql
select label, capacity, tags from dining_tables where location_id = '<LOCATION_ID>' and is_active order by label;
```

---

## Step 7 — Knowledge base (optional)

Skip if the operator hasn't given you any general-info content. The voice agent's `lookup_knowledge` tool is gated on `knowledge_base_enabled`, which is **derived** from "at least one `knowledge_sources` row exists with `is_active=true` AND `index_status='ready'`." If no rows, the tool isn't offered to the LLM.

> ⚠️ **`index_status='ready'` is necessary but NOT sufficient.** The status flag tracks whether reindex *was attempted*, not whether actual chunks exist. A source can be `'ready'` with **zero** rows in `knowledge_chunks` (this happens with seed-only data, or a reindex that ran before the embedder was wired up). When that happens:
>
> - `knowledge_base_enabled` flips TRUE → the agent's tool catalog includes `lookup_knowledge`
> - But every `lookup_knowledge` call returns ZERO results → agent says "I don't have that information"
> - Caller-side symptom: feels like a broken KB, not an unconfigured one
>
> **Always verify via the chunk-count query at the end of this section** (it surfaces the discrepancy explicitly). If a "ready" source shows 0 chunks, click **Reindex** in the admin UI to actually populate them.

Two ways to seed:

### Option A — Use the admin Settings → Knowledge UI (recommended)

After Step 8 (auth), have the owner sign in and add knowledge entries one at a time via the admin UI. The form auto-triggers reindex (calls `knowledge_reindex` Edge Function), which chunks the body, embeds each chunk via OpenAI, and writes to `knowledge_chunks`. The UI polls `index_status` and shows ready/error per source.

**Pros:** owner controls content, sees ready/error feedback, can re-edit later.
**Cons:** slow if there are 30+ entries to seed upfront.

### Option B — Bulk SQL insert + manual reindex

For initial bulk imports:

```sql
-- 1. Insert the source rows with index_status='pending'
insert into knowledge_sources (id, restaurant_id, title, body, category, is_active, index_status) values
  (gen_random_uuid(), '<RESTAURANT_ID>', 'Parking — street parking', 'There is metered street parking on Clark and Wells. Free after 6 PM and on Sundays.', 'parking', true, 'pending'),
  (gen_random_uuid(), '<RESTAURANT_ID>', 'Gluten-free options',      'Our tuna and salmon nigiri are gluten-free. Tamari soy sauce available on request.',  'dietary', true, 'pending'),
  (gen_random_uuid(), '<RESTAURANT_ID>', 'Catering minimums',        'Catering orders start at $200. 48 hours notice required.',                            'catering', true, 'pending');
-- ... more rows
```

```bash
# 2. Reindex each source (returns 200 with chunk count, or error)
# Get the source IDs from `select id, title from knowledge_sources where restaurant_id='<RESTAURANT_ID>'`
curl -X POST "$SUPABASE_FUNCTIONS_URL/knowledge_reindex" \
  -H "Authorization: Bearer $SUPABASE_ANON_OR_USER_JWT" \
  -H "Content-Type: application/json" \
  -d '{"source_id": "<SOURCE_ID>"}'
```

**Reindex caveats** (from CLAUDE.md "Knowledge sources should be narrow"):

- One topic per source. Multi-topic blobs (parking + wifi + payments + Mondays) get cosines too low to clear the threshold.
- Dietary > parking > FAQ in threshold strictness — the load-bearing safety property is that off-topic queries don't accidentally surface a dietary chunk. Don't paper over a low retrieval rate by lowering thresholds; rewrite the source to be narrower.
- See [packages/shared/src/voice/knowledge.ts](../packages/shared/src/voice/knowledge.ts) for the per-category threshold tuning.

**Verify:**

Single combined query that surfaces the `'ready' / 0 chunks` trap explicitly. Each row's `effective_state` tells you what to do:

```sql
-- effective_state values:
--   OK                  → ready AND chunk_count > 0 → operator can stop
--   NEEDS_REINDEX       → ready but chunk_count = 0 → click Reindex in admin
--   PENDING_FIRST_INDEX → never indexed yet → click Reindex in admin
--   FAILED              → reindex attempted and errored → check index_error col
select s.title, s.category, s.index_status, count(c.id) as chunk_count, s.indexed_at,
       case when s.index_status='ready' and count(c.id) = 0 then 'NEEDS_REINDEX'
            when s.index_status='ready' and count(c.id) > 0 then 'OK'
            when s.index_status='pending' then 'PENDING_FIRST_INDEX'
            when s.index_status='error' then 'FAILED'
            else s.index_status
       end as effective_state
  from knowledge_sources s
  left join knowledge_chunks c on c.source_id = s.id
 where s.restaurant_id = '<RESTAURANT_ID>'
 group by s.id
 order by s.category, s.title;
```

Don't sign off until every row reports `OK`. `NEEDS_REINDEX` rows in particular look fine in the admin UI's status badge but break the voice agent silently — the bar to clear here is the chunk count, not the status flag.

After at least one source reports `OK`, the voice agent's tool catalog will include `lookup_knowledge` on the next call.

---

## Step 8 — Auth: invite owner + staff

Supabase Auth users are independent of `restaurants`. We provision the user, then link them via a `staff` row.

### Create the auth user

In Supabase Dashboard → Authentication → Users → "Add user" → "Send invite link". Email + magic-link delivery.

**Or via CLI** (faster for multiple users):

```bash
pnpm supabase --linked auth admin invite-user <email>
```

The invite email lets the user set a password. Wait for them to do that (or skip the password and use magic-link sign-in only).

### Link the user to the restaurant

After they accept the invite, look up their `auth.users.id`:

```sql
select id, email from auth.users where email = '<owner@example.com>';
```

Then insert a `staff` row:

```sql
insert into staff (user_id, restaurant_id, role, is_active) values
  ('<USER_ID>', '<RESTAURANT_ID>', 'owner', true);
-- repeat for managers + line staff with role='manager' or 'staff'
```

**Roles + what they can see:**

- `owner` — Settings (alcohol, KB, branding, payments, hours, reservation rules, tables), all of admin
- `manager` — admin minus settings/payments
- `staff` — Manual Order + Kitchen board only (no admin sidebar items beyond those)

See [apps/admin/src/lib/role.ts](../apps/admin/src/lib/role.ts) and the role tests in [apps/admin/test/role.test.ts](../apps/admin/test/role.test.ts) for the exact gating matrix.

**Verify:** ask the new user to sign in to `https://admin.dialtone.menu` (or the kitchen app at `https://kitchen.dialtone.menu`). They should land on `/orders` with the restaurant's branding, not on a "no restaurant assigned" error page.

---

## Step 9 — Vapi assistant + phone routing

This step is **outside the repo** — done in the Vapi + Telnyx dashboards.

### 9a. Provision the destination phone number

If the operator has an existing number to port, that's a separate Telnyx port-in flow (3–10 business days). For a fresh number:

1. Telnyx → Mission Control → Numbers → "Search & buy"
2. Filter by area code matching the restaurant's location
3. Buy — assign to a Messaging Profile (10DLC-registered) AND a Vapi-compatible voice profile
4. Confirm the DID is attached to the active SMS campaign route (10DLC campaign / profile mapping used for outbound). A DID can show Active + queued API responses but still fail handset delivery if campaign linkage is missing.

### 9b. Wire the number to a Vapi assistant

In Vapi dashboard:

1. Assistants → "Create new assistant" (or clone an existing one)
2. **Server URL** → `https://klzznfagrtormretqsgb.supabase.co/functions/v1/vapi_call_start` (production) or staging equivalent
3. **No `firstMessage`, `model`, `tools`** configured on the Vapi side — `vapi_call_start` returns the full assistant object on every call (the LLM, system prompt, tool catalog, voice ID are all dynamically rendered per restaurant from the DB).
4. **Voice provider** — if you set `restaurants.voice_id` to an ElevenLabs ID, configure your ElevenLabs API key on the Vapi assistant. Otherwise leave blank and Vapi will use the assistant's default voice.
5. Phone Numbers → import the Telnyx DID from 9a → assign assistant from step 9b.2

### 9c. Persist the number on the restaurant row

Make sure `restaurants.phone_number` from Step 1 EXACTLY matches the E.164 form of the Telnyx DID. The Edge Function lookup is a string compare:

```sql
update restaurants set phone_number = '<E.164 e.g. "+13125550100">' where id = '<RESTAURANT_ID>';
```

**Verify:** call the number. The Vapi assistant should answer with the tone-correct greeting using the restaurant's name. If it says "Couldn't get Assistant," check:

- Edge Function logs: dashboard → Edge Functions → `vapi_call_start` → Logs (look for "no restaurant for destination number")
- The deployed function has `--no-verify-jwt` (per CLAUDE.md): `pnpm supabase functions deploy vapi_call_start --project-ref <ref> --no-verify-jwt`
- `phone_number` matches Telnyx DID exactly (E.164, no whitespace)
- `voice_id` is null OR Vapi has the ElevenLabs API key. As a quick test, set `voice_id=null` and try again.

---

## Step 10 — Stripe Connect onboarding

**Status:** Owner-facing UI deferred to M12 ([apps/admin/src/pages/settings/payments-page.tsx](../apps/admin/src/pages/settings/payments-page.tsx)). Until then, manually:

### 10a. Create the Connect account

In Stripe dashboard (live mode) → Connect → Accounts → "New account" → choose **Standard** account type → fill in the restaurant's business details.

### 10b. Have the operator complete onboarding

Stripe sends them a Stripe-hosted onboarding link (banking info, identity verification). They complete it on their own, then Stripe flips the account's `charges_enabled=true` and `payouts_enabled=true` server-side.

### 10c. Persist the account ID on the restaurant row

Once Stripe confirms onboarding is done, copy the `acct_...` ID and update the restaurant:

```sql
update restaurants set
  stripe_account_id = '<acct_xxxxx>',
  stripe_onboarding_complete = true
where id = '<RESTAURANT_ID>';
```

**Until `stripe_onboarding_complete=true`, the admin Manual Order card-payment path will refuse with "Stripe not configured."** Cash + voice-pickup orders work without Stripe.

**Verify:** as the owner, sign in to admin → Settings → Payments. Should show connected status. Then create a test card order via Manual Order with a Stripe test card and confirm the order flips from `pending_payment` → `paid` after the webhook fires.

---

## Step 11 — Alcohol setting (state gate)

**Skip if the menu has no alcohol items.**

If the operator wants alcohol on the voice menu / Manual Order picker, two things must be true:

1. The location's state (from `locations.state` in Step 1) must NOT be on the alcohol deny-list.
2. `restaurants.alcohol_enabled` must be `true`.

The deny-list is in [packages/shared/src/policy/alcohol-state-deny-list.json](../packages/shared/src/policy/alcohol-state-deny-list.json) — 17 US states (AK, ME, MA, MI, MN, MT, NV, NJ, NM, NC, ND, OR, PA, SD, TN, TX, UT) where alcohol-via-pickup/delivery isn't currently permitted by state law. Snapshot is dated; cross-check against the source CSV at `~/dev/notes/projects/dialtone/state_alcohol_sales_rules.csv` if onboarding to a state on the boundary.

### If state is allowed: enable via admin UI

Have the owner sign in and toggle **Settings → Alcohol → Enable**. The toggle reads `isAlcoholAllowedInState(locations.state)` from [packages/shared/src/policy/alcohol-policy.ts](../packages/shared/src/policy/alcohol-policy.ts) — UI auto-disables the toggle if the state is on the deny-list, so this is a self-serve safety check.

### If state is allowed: enable via SQL

Equivalent SQL path:

```sql
update restaurants set alcohol_enabled = true where id = '<RESTAURANT_ID>';
```

### State change after the fact

If the restaurant moves to a deny-list state (rare), the admin Settings UI will block re-enabling but **stored `alcohol_enabled=true` survives**. The voice menu filter + admin Manual Order picker check both `restaurants.alcohol_enabled` AND state at runtime — see [PRs #163 / #170](https://github.com/ByteStreams-AI/dialtone/issues?q=is%3Apr+alcohol). Manually flip:

```sql
update restaurants set alcohol_enabled = false where id = '<RESTAURANT_ID>';
```

---

## Step 12 — End-to-end smoke test

Mandatory before you tell the operator they're live. Each test is independent — run all of them.

### S-1: Admin signs in + sees their data

- Owner signs in at `https://admin.dialtone.menu` → lands on `/orders`.
- Sidebar shows their `display_name` (or name) + brand color.
- Menu page shows the categories/items from Step 5.
- Hours page shows the operating hours from Step 2.

### S-2: Kitchen board loads

- Same user signs in at `https://kitchen.dialtone.menu` → board renders.
- Top-right shows "Live" indicator (Realtime is connected).
- Empty state: "no orders yet."

### S-3: Voice call places a real order

- Call the restaurant's phone number (Step 9 DID) from your phone.
- Agent answers with the right name + tone.
- Place an order: 1 item with required modifier.
- Agent reads back total + waits for SMS consent.
- Consent → SMS payment link arrives within a few seconds.
- Open the link → Stripe Checkout (test mode initially, live mode for real customers).
- Complete payment with test card `4242 4242 4242 4242` (test mode) or a real card (live mode).
- Order flips to `paid` on the kitchen board within 5 seconds.

### S-4: Manual Order from admin

- Admin → Orders → "New manual order" → pickup → add 1 item + customer name + phone.
- Cash payment OR card payment (card requires Step 10 done).
- Order appears on kitchen board.
- Customer SMS arrives (status update).

### S-5: Reservation (if enabled)

- Voice call → "I'd like to book a table for tonight at 7."
- Agent calls `check_availability`, returns availability.
- Agent confirms → reservation appears in admin → Reservations.
- Reminder SMS fires `reminder_hours_before` Step 2.

### Failure paths to spot-check

- Call **outside operating hours** → agent says "we're closed, we open at..." and ends gracefully.
- Try to order an **alcohol item with `alcohol_enabled=false`** → item isn't offered (filtered server-side in `get_menu`).
- Try to **schedule pickup for tomorrow** → agent confirms with "tomorrow at X" disambiguation (per #176).
- **Ask a question covered by a KB source** ("do you have gluten-free options?", "where do I park?") → agent answers from the source content. If the agent says "I don't have that information" for a question the operator authored, the chunks for that source are missing — go back to Step 7 and run the discrepancy query. A source with `index_status='ready'` but `chunk_count=0` is the silent-failure mode; click Reindex.

If all 5 pass, the restaurant is live. Tell the operator + add them to the [docs/project-status.md](../docs/project-status.md) tenant list.

---

## Troubleshooting

| Symptom | Likely cause | Where to look |
|---|---|---|
| Vapi: "Couldn't get Assistant" on every call | `vapi_call_start` deployed without `--no-verify-jwt` OR `restaurants.phone_number` doesn't match Telnyx DID OR stale `voice_id` and ElevenLabs key not configured on Vapi | Edge Function logs; redeploy with `--no-verify-jwt`; null `voice_id` |
| Agent says "we're closed" during business hours | `restaurants.timezone` wrong, or `operating_hours.day_of_week` mis-mapped (0=Sunday, not Monday) | `select day_of_week, open_time, close_time from operating_hours order by day_of_week` |
| SMS payment link never arrives | Telnyx config missing OR DID not attached to active campaign route OR customer phone not E.164 OR `restaurants.alcohol_enabled` mismatch causing finalize to refuse | Edge Function logs for `vapi_finalize_order` + `send_payment_link`, Telnyx message detail/final status |
| Order stuck at `pending_payment` after Stripe Checkout completes | Stripe webhook not pointed at our endpoint OR webhook secret mismatch OR Connect account not associated | Stripe Workbench → Webhooks → recent events; check `stripe_account_id` matches |
| Knowledge tool not offered to agent | No `knowledge_sources` row with `index_status='ready'` for this restaurant | `select index_status, count(*) from knowledge_sources where restaurant_id=<...> group by index_status` |
| Owner signs in but lands on "no restaurant" | `staff` row missing or `is_active=false` | `select * from staff where user_id = (select id from auth.users where email = '<...>')` |
| Branding doesn't show | `display_name` / `primary_color` etc. nullable + admin app caches; hard-refresh OR the user's `staff` row was created BEFORE Step 3 (auth context loaded the row before branding existed) | Clear browser cache; verify with `select * from get_restaurant_branding('<order_id>')` |
| Kitchen board shows orders from another restaurant | RLS broken — DON'T proceed; this is a security incident | File a critical issue immediately; do not give this restaurant access until resolved |

---

## What's deferred (don't try to do these in v1)

- **Self-serve restaurant creation UI** — owners can't create their own restaurant; ops must run Steps 1–4 + 8 + 10 manually. Tracked for M12.
- **Stripe Connect onboarding from the admin Payments page** — also M12. Today this is "create the account in Stripe dashboard, then SQL-update `stripe_account_id`."
- **In-app user invites** — owners can't invite their own staff; ops must add `staff` rows manually after each user accepts a Supabase Auth invite.
- **Multi-location** — schema supports `is_primary=false` rows but the agent's context lookup picks `is_primary=true` only. Don't seed multiple locations per restaurant in v1.
- **Per-restaurant Telnyx DIDs** — supported via `restaurants.sms_from_number`, but each DID must be attached to the same active outbound campaign path in Telnyx (10DLC/profile mapping) or messages may stay queued and never reach the handset.
- **Stale `pending_payment` sweeper** — if a customer abandons the Stripe Checkout link, the order sits at `pending_payment` forever. M12 will add a sweeper. For now, manually flip stale rows via SQL if asked.
- **Server-side state alcohol enforcement** — UI gates `alcohol_enabled=true` for deny-list states, but a SQL update can bypass. Trust ops + operator. M12/M13 may move this to a check constraint.

---

**Last updated:** 2026-05-14. When this drifts from the schema or the auth/branding flow, update both this file AND [supabase/seed.sql](../supabase/seed.sql) — the seed is the live reference for the Sui's Sushi shape.
