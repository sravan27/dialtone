# DialTone POS — Tap to Pay Implementation Plan

**Date:** June 8, 2026 (rewritten — supersedes the May 20 draft)
**Scope:** Standalone React Native companion app (`dialtone_pos`) + Supabase backend changes
**Payment provider:** Stripe Terminal — **Tap to Pay on iPhone + Tap to Pay on Android** (device NFC as the reader; **no external hardware**)
**Money routing:** Stripe Connect **Direct Charge** on the restaurant's connected account
**Operators:** cashier at front counter + server tableside, using their own phone
**Relationship to SMS link:** supplement (the SMS payment link continues to work as-is)

> This plan is aligned to the decisions locked in **[#282](https://github.com/ByteStreams-AI/dialtone/issues/282)** (Phase 0) and the prerequisite gates in **[#283](https://github.com/ByteStreams-AI/dialtone/issues/283)**. Where this doc and those issues ever disagree, the **issues win** — update this doc to match rather than silently diverging. The earlier May 20 draft described *hardware readers* (M2 / WisePOS E / S700) and *platform-account* charging; both were wrong and have been removed.

---

## Decisions of record (from #282, resolved May 22, 2026)

| Decision | Resolution |
|---|---|
| Reader | **Tap to Pay** — the staff member's own iPhone/Android *is* the reader (device NFC). No M2/WisePOS/S700 hardware. |
| Stack | React Native, **Expo bare workflow + Dev Client** (NOT managed / Expo Go — Tap to Pay needs native entitlements). |
| Repo | **`dialtone_pos`** — a *separate* repository, sibling to `dialtone/`, with its own CI + store presence. NOT a pnpm workspace package; does **not** import `@dialtone/shared` (shared types are vendored as a small copied subset). Must be adoptable standalone alongside Square/Toast. |
| Scope | Companion app — order lookup + Tap to Pay collection + (Phase 2) minimal walk-in order entry. Web admin stays the system of record for menu/hours/settings/knowledge. |
| Money routing | **Connect Direct Charge from day one.** Charges settle on the restaurant's connected account (`restaurants.stripe_account_id`). |
| Edge Function naming | **`pos_*`** prefix (`pos_connection_token`, `pos_create_payment`, `pos_create_order`) — matches the caller-domain convention (`vapi_*`, `admin_*`). |
| `payment_events.kind` | **Reuse** the existing `stripe_webhook` enum value. No new `tap_to_pay` value. `orders.source = 'terminal'` distinguishes in-person taps. |
| Opt-in | Per-restaurant `restaurants.tap_to_pay_enabled` (off by default), flipped in admin **Settings → Payments**; gated on `plan_tier IN ('pro','enterprise')` ([#303](https://github.com/ByteStreams-AI/dialtone/issues/303)). |
| Tipping (v1) | Keep the **SMS-link** tip flow. Tap to Pay has **no reader screen**, so there is no on-device customer tip prompt; staff-entered in-app tipping is deferred to Phase 5. |

### Platform fee on Tap to Pay — RESOLVED (June 11, 2026): flat 1.5%

**Canonical rate:** All `source='terminal'` orders → **flat 1.5% (150 bps) DialTone `application_fee_amount`**, regardless of plan tier, whether walk-in or voice order paid in-person.

**Rationale:** Monthly subscription raised to fund a constant transaction rate. Research shows restaurants prefer predictable month + flat per-order fee over tier variation. This simplifies pricing communication and operations.

**Scoping:**
- Walk-in order entered fresh in POS + tapped to pay → 1.5%
- Voice order (pending_payment) paid in-person via Tap to Pay → 1.5% (same flat rate, not agent tier)

`pos_create_payment` computes it: `application_fee_amount = Math.round(order.food_subtotal_cents * 150 / 10000)` (fixed 150 bps).

**Base:** food subtotal (mirrors the voice fee base), not total — so tax + tip are not marked up.

**Gating:** The Tap to Pay *feature* is still gated on `plan_tier IN ('pro','enterprise')` (#303); only *availability* is tier-gated. The *rate* (1.5%) is flat across all restaurants that have the feature enabled.

---

## Goals

| Phase (issue) | Goal |
|---|---|
| Phase 3 MVP ([#285](https://github.com/ByteStreams-AI/dialtone/issues/285)) | Staff selects an existing pending order and collects in-person payment by tapping the customer's card to their phone. |
| Phase 3+ walk-in | Staff creates a walk-in order from scratch in the POS app and immediately taps to pay. |

---

## Architecture overview

```
┌──────────────────────────────────────────────────────────────────┐
│                     Supabase (existing project)                  │
│                                                                  │
│  NEW Edge Functions (pos_* — Connect Direct Charge):             │
│    pos_connection_token   JWT-gated; mints a Terminal connection │
│                           token ON the connected account         │
│    pos_create_payment     JWT-gated; PaymentIntent on connected  │
│                           account (card_present, fee via shared) │
│    pos_create_order       JWT-gated; walk-in order (Phase 3+)    │
│                                                                  │
│  EXTENDED:                                                       │
│    stripe_webhook  →  + payment_intent.succeeded                 │
│                       (CONNECTED-account event — see #304)       │
│                                                                  │
│  DB migration (next free number; coordinate with #428):          │
│    orders.source check         → add 'terminal'                  │
│    orders.terminal_reader_id   text null  (audit: tmr_… device)  │
│    locations.stripe_terminal_location_id  text null              │
│    restaurants.tap_to_pay_enabled boolean not null default false │
│    (Phase 3+) RPC create_terminal_order                          │
└──────────────────────────────────────────────────────────────────┘
      ▲  Supabase JS (JWT)         ▲  Connect webhooks (account-scoped)
      │                            │
┌─────┴──────────────────┐  ┌──────┴────────────────────────────────┐
│  dialtone_pos (sep repo)│  │  Stripe Terminal (Connect)            │
│  Expo bare + Dev Client │◄►│  Tap to Pay on iPhone / Android        │
│  @stripe/stripe-        │  │  PaymentIntent on connected account    │
│    terminal-react-native│  └──────────────┬─────────────────────────┘
│  @supabase/supabase-js  │                 │
└─────────────────────────┘        Staff phone NFC = the reader
                                   (no external hardware)
```

The POS app authenticates staff against the **same** Supabase project (same `auth.users` + `staff`) and calls the new `pos_*` Edge Functions for all Stripe Terminal operations. The phone's NFC is the card reader — there is no hardware to register, pair, or carry.

---

## Backend changes (in `dialtone/`)

### DB migration

> Use the next free migration number at merge time. Head is currently `0053`; **coordinate with [#428](https://github.com/ByteStreams-AI/dialtone/issues/428)** (demo-order-hiding, may also want the next slot) so the sequence stays gap-free.

```sql
-- 1. Add 'terminal' source to orders
ALTER TABLE orders
  DROP CONSTRAINT orders_source_check,
  ADD CONSTRAINT orders_source_check
    CHECK (source IN ('voice', 'web', 'manual', 'terminal'));

-- 2. Audit: which Tap to Pay reader (device) processed the payment.
--    Stripe assigns even a phone-as-reader a `tmr_…` id.
ALTER TABLE orders ADD COLUMN terminal_reader_id text;

-- 3. Stripe Terminal Location per physical site. With Direct Charge the
--    Location is created ON the connected account; this stores its id.
ALTER TABLE locations ADD COLUMN stripe_terminal_location_id text;

-- 4. Per-restaurant opt-in (admin Settings → Payments). Gated in app on
--    plan_tier IN ('pro','enterprise') — see #303.
ALTER TABLE restaurants
  ADD COLUMN tap_to_pay_enabled boolean NOT NULL DEFAULT false;
```

`orders.stripe_payment_intent_id` already exists (`unique`, [schema:512](dialtone-schema.sql#L512)) — reused, not added.

**Phase 3+ (walk-in) addition:**

```sql
-- RPC for walk-in terminal orders (no SMS, no Checkout Session)
CREATE OR REPLACE FUNCTION create_terminal_order(
  p_restaurant_id        uuid,
  p_location_id          uuid,
  p_created_by_staff_id  uuid,
  p_customer_phone       text,   -- may be empty for anonymous walk-ins
  p_customer_name        text,
  p_fulfillment          fulfillment_type,
  p_subtotal_cents       integer,
  p_tax_cents            integer,
  p_total_cents          integer,
  p_items                jsonb,
  p_notes                text
) RETURNS uuid
-- Inserts orders at status='pending_payment', payment_method='card',
-- source='terminal'. No SMS, no Stripe Checkout Session. The
-- pos_create_payment Edge Function immediately follows this call.
```

### New Edge Function: `pos_connection_token`

**Why it exists:** the Stripe Terminal SDK requires a server-generated connection token on every SDK init; it proves the device is authorized and cannot be created client-side. With **Direct Charge**, the token must be minted **on the connected account**.

```
POST /functions/v1/pos_connection_token
Auth: JWT (staff)
Body: {} or { location_id: uuid }
Response: { secret: string }
```

Flow:
1. Validate JWT; resolve `restaurant_id` from `staff`. **Auth-first, schema-second.**
2. Assert `restaurants.tap_to_pay_enabled` is true (else 403).
3. Resolve the connected account (`restaurants.stripe_account_id`) and, if `location_id` given, `locations.stripe_terminal_location_id`.
4. `stripe.terminal.connectionTokens.create({ location }, { stripeAccount: connectedAccountId })` — note the `Stripe-Account` header is what makes this Direct Charge.
5. Return `{ secret }`. The RN SDK re-calls this automatically on expiry.

### New Edge Function: `pos_create_payment`

```
POST /functions/v1/pos_create_payment
Auth: JWT (staff)
Body: { order_id: uuid, reader_id?: string }
Response: { payment_intent_id, client_secret, total_cents }
```

Flow:
1. Validate JWT (auth-first).
2. Fetch order; assert `status='pending_payment'` and `restaurant_id` matches the staff member's restaurant (**cross-tenant guard**).
3. Compute `application_fee_amount` via the shared tiered-fee helper (#304) — **150 bps (1.5%) of food subtotal for `source='terminal'`** (resolved June 8; see Platform fee on Tap to Pay).
4. Create the PaymentIntent **on the connected account**:
   ```ts
   stripe.paymentIntents.create(
     {
       amount: order.total_cents,
       currency: 'usd',
       payment_method_types: ['card_present'],
       capture_method: 'automatic',
       ...(applicationFee > 0 ? { application_fee_amount: applicationFee } : {}),
     },
     { stripeAccount: connectedAccountId },   // Direct Charge
   )
   ```
5. Patch `orders.stripe_payment_intent_id` (+ `terminal_reader_id` if supplied).
6. Return `{ payment_intent_id, client_secret, total_cents }`. The RN app hands `client_secret` to the SDK for `collectPaymentMethod` → `confirmPaymentIntent`.

**Idempotency:** if `stripe_payment_intent_id` is already set (double-tap), retrieve and return the existing PaymentIntent instead of creating a second one.

### Extended: `stripe_webhook`

Add `payment_intent.succeeded` to the handled events. **Critically, with Direct Charge these are CONNECTED-account events** (carry an `account` field and are delivered to a Connect webhook endpoint). The webhook's Connect-event handling is shared with the SMS-link Direct Charge work — **depends on [#304](https://github.com/ByteStreams-AI/dialtone/issues/304)** landing that path first; `pos_*` only adds the `payment_intent.succeeded` branch.

On receipt:
1. Look up order by `stripe_payment_intent_id`.
2. If found and `status='pending_payment'`: set `status='paid'`, `paid_at=now()`; insert `payment_events` (`kind='stripe_webhook'`, `stripe_event_id`, `stripe_event_type='payment_intent.succeeded'`).
3. If `customer_phone` non-empty, dispatch confirmation SMS (same path as `checkout.session.completed`); skip silently if empty (walk-in).
4. Idempotency: `payment_events.stripe_event_id` UNIQUE rejects duplicates.

---

## TTP-022 — Connect webhook activation (runbook)

**Why this is not purely operational.** Direct-Charge `payment_intent.succeeded` (and `account.updated`) fire on the **connected account**, not the platform account. Stripe delivers connected-account events only to a **Connect webhook endpoint**, which has its **own signing secret** — distinct from the platform endpoint's `STRIPE_WEBHOOK_SECRET`. `stripe_webhook` today verifies only `STRIPE_WEBHOOK_SECRET`, so a Connect event 400s on signature. (This is also why `account.updated` currently only takes effect via the `stripe_connect_status` retrieve fallback, never the webhook — a latent #302 gap this closes.) For Tap to Pay there is **no retrieve fallback**: without this, a tapped order never flips to `paid`.

### Part 1 — Code change (prerequisite PR)

Teach `stripe_webhook` to accept either secret. Add an optional `STRIPE_CONNECT_WEBHOOK_SECRET`; verify against the platform secret, then the connect secret, and accept whichever validates. Sketch (replaces the single-secret block in `supabase/functions/stripe_webhook/index.ts`):

```ts
const secrets = [
  optionalEnv('STRIPE_WEBHOOK_SECRET'),          // platform endpoint
  optionalEnv('STRIPE_CONNECT_WEBHOOK_SECRET'),  // Connect endpoint (TTP-022)
].filter((s): s is string => Boolean(s));

if (secrets.length > 0) {
  let verified: StripeWebhookEvent | null = null;
  let lastReason = 'no_matching_secret';
  for (const s of secrets) {
    const v = await verifyStripeSignature(rawBody, signatureHeader, s);
    if (v.ok) { verified = v.event; break; }
    lastReason = v.reason;
  }
  if (!verified) return jsonResponse({ status: 'bad_signature', reason: lastReason }, 400);
  event = verified;
} else {
  // unchanged mock-mode path (no secret set)
}
```

- The event-dispatch logic is **unchanged** — the `payment_intent.succeeded` branch already keys off `payment_method_types` + metadata, which work identically whether the event came from the platform or a connected account.
- Add a unit test in `packages/shared/test/db/payment.test.ts`: a connect-secret-signed `payment_intent.succeeded` verifies and flips the order. Update the docblock (it currently says "Verify … against `STRIPE_WEBHOOK_SECRET`").

### Part 2 — Stripe + secret setup (per env — **staging first, then prod**)

Register the Connect endpoint in **Stripe Workbench → Shell** (it runs in whatever env you're viewing — this is the fix for the cross-env silent-failure trap; see `developer/m8-live-demo-checklist.md` "Lessons learned"):

```bash
stripe webhook_endpoints create \
  --connect \
  --url https://<project-ref>.supabase.co/functions/v1/stripe_webhook \
  --enabled-events payment_intent.succeeded \
  --enabled-events account.updated
```

`--connect` makes it a connected-accounts endpoint (receives events from every connected account). Copy the returned `whsec_…` (the **Connect** signing secret — different from the platform one) and set it:

```bash
pnpm supabase secrets set STRIPE_CONNECT_WEBHOOK_SECRET=whsec_… --project-ref <ref>
pnpm supabase functions deploy stripe_webhook --project-ref <ref>   # pick up the secret
```

**Env-matching invariant (the #1 failure mode):** the platform API keys + the connected `acct_…` + this Connect webhook must **all live in the same Stripe env** (live vs legacy test vs sandbox). Mismatch = events fire in env A, the endpoint listens in env B, `pending_webhooks: 0`, silent failure.

### Part 3 — Verify

1. `pos_create_payment` for a `pending_payment` order → confirm with a **card-present test PaymentMethod** → Stripe fires `payment_intent.succeeded` on the connected account.
2. Stripe dashboard → the **Connect** webhook endpoint → Recent deliveries show **200** (not 400 `bad_signature`, not `pending_webhooks: 0`).
3. DB: order flips to `paid`; a `payment_events` row exists (`kind='stripe_webhook'`, `stripe_event_type='payment_intent.succeeded'`); confirmation SMS dispatched (Telnyx — ensure `DIALTONE_DEBUG_MODE` off).
4. Bonus: re-run an onboarding completion and confirm `account.updated` now flips `stripe_onboarding_complete` via the webhook (no longer retrieve-only).

### Prod runbook checklist additions

- [ ] `STRIPE_CONNECT_WEBHOOK_SECRET` set on **staging** and **prod** Supabase projects (different value per env)
- [ ] Connect webhook endpoint id recorded for each env (subscribed to `payment_intent.succeeded` + `account.updated`)
- [ ] One real card-present test charge verified end-to-end per env

---

## New repo: `dialtone_pos`

### Stack

| Layer | Choice |
|---|---|
| Framework | Expo SDK 52+, **bare workflow + Dev Client** (`expo-dev-client`) — **not** Expo Go |
| Build | **EAS Build** + Stripe Terminal **config plugin** + prebuild (CNG). Tap to Pay needs native entitlements that Expo Go cannot provide. |
| Navigation | Expo Router (file-based) |
| Payment | `@stripe/stripe-terminal-react-native` (Tap to Pay discovery) |
| Backend | `@supabase/supabase-js` |
| State | Zustand (cart, Phase 3+) |
| Auth storage | `expo-secure-store` |
| Language | TypeScript throughout |
| Shared types | **Vendored** — a small copied subset of `packages/shared` types. No `@dialtone/shared` dependency. |

### Native build wiring (the part Expo Go can't do)

- **iOS:** inject the `com.apple.developer.proximity-reader.payment.acceptance` entitlement via the config plugin / entitlements file; bump the iOS deployment target to **16.4+**; add `NSLocationWhenInUseUsageDescription` (Terminal requires location); first-run Apple ID + Acceptance Platform Terms flow.
- **Android:** NFC + location permissions; min **API 30 (Android 11)**; real device only (Play Integrity attestation — no emulator).
- Both: a real device build (TestFlight / Play internal track), never the simulator/emulator for Tap to Pay paths.

### Directory layout

```
dialtone_pos/
  app/
    (auth)/login.tsx              ← email + password; stores Supabase session
    (app)/
      _layout.tsx                 ← auth guard + Terminal SDK init
      index.tsx                   ← order list (pending_payment; manual/terminal)
      orders/[id].tsx             ← order detail + Charge button
      cart/                       ← Phase 3+
        index.tsx
        menu/index.tsx
        menu/[categoryId].tsx
        menu/item/[itemId].tsx
    +not-found.tsx
  src/
    lib/supabase.ts               ← Supabase client (EXPO_PUBLIC_ vars)
    lib/terminal.ts               ← SDK init; fetchConnectionToken → pos_connection_token
    hooks/useOrders.ts            ← realtime subscription to pending_payment orders
    hooks/useTapToPay.ts          ← discoverReaders(tapToPay) → connect → collect → confirm
    hooks/useMenu.ts              ← categories + items (Phase 3+)
    store/cart.ts                 ← Zustand cart (Phase 3+)
    types/index.ts                ← vendored subset of DialTone types
  .env.example
  app.json / app.config.ts        ← config plugins, entitlements, permissions
  eas.json
  package.json
  tsconfig.json
```

### Environment variables

```env
EXPO_PUBLIC_SUPABASE_URL=
EXPO_PUBLIC_SUPABASE_ANON_KEY=
EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY=   # connected-account-aware publishable key; required for SDK init
```

No secret keys in the app. Connection tokens are fetched from `pos_connection_token` via JWT-authenticated calls.

---

## Phase 3 user flow — pay an existing order

```
Login (existing DialTone staff credentials)
  └─► Order List  [status=pending_payment, all sources, origin badge]
        └─► Order Detail  (name, items, subtotal/tax/total)
              └─► [Charge $XX.XX]
                    ├─ POST pos_create_payment
                    │     → PaymentIntent created on connected account
                    │     → order.stripe_payment_intent_id patched
                    ├─ SDK: discoverReaders({ discoveryMethod: tapToPay })  (first run)
                    │     → connectReader (the phone itself)
                    ├─ SDK: collectPaymentMethod(clientSecret)
                    │     → phone prompts "Hold card near top of device"; customer taps
                    ├─ SDK: confirmPaymentIntent(paymentIntent)
                    │     → Stripe captures on the connected account
                    └─ Connect webhook: payment_intent.succeeded
                          → stripe_webhook: order.status='paid'
                          → Realtime pushes update
                          → kitchen app shows the paid order
                          → POS shows "Payment accepted"
```

---

## Phase 3+ user flow — walk-in order

```
[+ New Order]
  └─► Menu Browser (categories → items → modifiers)
        └─► Cart (line items, subtotal, tax, total)
              └─► [Place & Charge]
                    ├─ POST pos_create_order  → order (pending_payment, source=terminal)
                    └─► same Tap to Pay flow as Phase 3
```

Walk-ins don't require a customer phone. If provided, the confirmation SMS fires; if absent, the webhook skips SMS (no error).

---

## Platform standup — Apple + Android + Stripe

> Most of this is tracked in **[#283](https://github.com/ByteStreams-AI/dialtone/issues/283)**. Apple's entitlement is the single longest-lead item — **start it the moment the bundle ID is reserved** (Phase 0 #282, decision still open).

### Apple (Tap to Pay on iPhone)
- Apple Developer Program org membership ($99/yr; org needs a D-U-N-S number).
- Reserve bundle ID → App Store Connect app record.
- **Request `com.apple.developer.proximity-reader.payment.acceptance`** — multi-week Apple approval. Development entitlement first (TestFlight/internal); Distribution entitlement before App Store submit.
- Accept Apple's Acceptance Platform Terms (Stripe legal: stripe.com/legal/apple-acceptance-platform).
- Test device: iPhone XS+ on iOS 16.4+ (no simulator).
- Note: Tap to Pay on iPhone requires **periodic internet connectivity** (Apple re-attestation every few days) — informs the offline-handling story.

### Android (Tap to Pay on Android)
- Google Play Developer account ($25 one-time) + Play Console app record + internal-testing track.
- **No special entitlement** — the SDK checks device eligibility at runtime via Play Integrity.
- Device: NFC, **GMS-certified**, passes Play Integrity (not rooted). Stripe floor is **Android 11 / API 30**; a 13+ device is a safe test target. Real device only.

### Stripe (both platforms)
- Enable the **Terminal** product on the platform account, **staging + prod**.
- Connect Terminal config: connection tokens minted **on behalf of the connected account** (Direct Charge); connected accounts accept the Stripe Terminal services agreement and have the Tap to Pay capability.
- **[#302](https://github.com/ByteStreams-AI/dialtone/issues/302) Connect onboarding** (hard gate — "Tap to Pay cannot ship without it") + **[#303](https://github.com/ByteStreams-AI/dialtone/issues/303) pricing schema** (opt-in gate).
- Terminal pricing via Stripe Sales; verify end-to-end in test mode first.
- PCI scope confirmation with Stripe (SAQ A applicability for DialTone as platform).

---

## Integration with the existing monorepo

| Touch point | What changes |
|---|---|
| `stripe_webhook/index.ts` | Add `payment_intent.succeeded` branch (connected-account event; shares #304's Connect handling) |
| `supabase/migrations/` | New migration (source check + `terminal_reader_id` + `stripe_terminal_location_id` + `tap_to_pay_enabled`; Phase 3+ RPC) |
| `packages/shared/src/supabase/types.ts` | Regenerate after migration |
| `apps/admin` Settings → Payments | `tap_to_pay_enabled` opt-in toggle (gated on `plan_tier`) |
| `AGENTS.md` | Add `pos_*` Edge Functions to the money-flow convention note |
| Stripe Dashboard | Enable Terminal; add `payment_intent.succeeded` to the Connect webhook |

`apps/kitchen` needs **no** changes — it already reacts to `orders` via Realtime, so a Tap-to-Pay-paid order appears when `status` flips to `paid`.

---

## Mapping to the issue tracker

| Issue | This doc's content |
|---|---|
| [#281](https://github.com/ByteStreams-AI/dialtone/issues/281) | Master tracking |
| [#282](https://github.com/ByteStreams-AI/dialtone/issues/282) | Phase 0 decisions (above; mostly resolved — bundle IDs + tip flow still open) |
| [#283](https://github.com/ByteStreams-AI/dialtone/issues/283) | Platform standup (Apple/Android/Stripe prereqs) |
| [#284](https://github.com/ByteStreams-AI/dialtone/issues/284) | `dialtone_pos` RN foundation + native build wiring |
| [#285](https://github.com/ByteStreams-AI/dialtone/issues/285) | Phase 3 MVP — `pos_*` functions + pay-existing flow |
| [#286](https://github.com/ByteStreams-AI/dialtone/issues/286) | Production rollout (App Store + Play + restaurant onboarding) |
| [#287](https://github.com/ByteStreams-AI/dialtone/issues/287) | Phase 5 — polish + on-device tipping + multi-location |
| [#302](https://github.com/ByteStreams-AI/dialtone/issues/302) / [#303](https://github.com/ByteStreams-AI/dialtone/issues/303) / [#304](https://github.com/ByteStreams-AI/dialtone/issues/304) | Connect onboarding / pricing schema / SMS-link Direct Charge (prereqs) |

---

## Open decisions / risks

1. **Platform fee on Tap to Pay** — ✅ RESOLVED June 8: flat **1.5% (150 bps)** on `source='terminal'`, **flat across all tiers** (a new pricing line). Only remaining soft detail: base = food subtotal (assumed).
2. **Bundle IDs** — still unpicked (#282 decision #3). Blocks the Apple entitlement request (the long pole). Reserve in App Store Connect + Play Console first.
3. **Connect Direct Charge prerequisites** — #302 (onboarding) and #303 (pricing/`plan_tier`) are hard gates; Tap to Pay cannot take real money until both ship and at least one restaurant is onboarded with a connected account.
4. **Connect webhook plumbing** — `payment_intent.succeeded` arrives as a connected-account event; the webhook must resolve the order across the `account` context. Sequence behind #304 so the Connect-event handling exists.
5. **Staff role gate** — the `staff_role` enum (`owner|manager|staff`) covers POS access for all roles. If cashier-only access is needed later, add a `'pos'` role or `can_take_payments boolean` on `staff`.
6. **Order source filter** — show all `status='pending_payment'` orders regardless of source, with an origin badge (manual vs terminal vs voice).
7. **Multi-location** — a staff member at a multi-location restaurant needs a location picker that sets the active `stripe_terminal_location_id` used for reader discovery (Phase 5 / #287).
8. **Tip UX** — no on-device tip prompt exists for Tap to Pay; v1 keeps SMS-link tipping. In-app staff-entered tipping (baked into the PaymentIntent amount before creation) is the Phase 5 option.
```
