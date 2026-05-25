# DialTone POS — Tap-to-Pay Implementation Plan

**Date:** May 22, 2026
**Scope:** React Native companion app (`dialtone_pos`) + Supabase backend changes
**Payment provider:** Stripe Terminal — Tap to Pay (phone-as-reader, no hardware)
**Operators:** cashier at front counter + server tableside
**Relationship to SMS link:** supplement (SMS link continues to work as-is)
**Coupling:** standalone companion — adoptable alongside any other POS (e.g. Square); not tightly integrated into DialTone

---

## Goals

| Phase | Goal |
|---|---|
| Phase 1 | Staff selects an existing manually-created order and collects in-person payment by presenting their iPhone or Android device to the customer |
| Phase 2 | Staff creates a walk-in order from scratch inside the POS app and immediately takes payment |

---

## Why Tap to Pay (no hardware)

Stripe Terminal's Tap to Pay feature turns any compatible iPhone (XS or later) or NFC-enabled Android device into a contactless reader. No physical hardware to purchase, ship, or manage. Staff download the app and start accepting cards, Apple Pay, and Google Pay immediately.

- **iPhone XS or later** running a supported iOS version (one-year-or-later policy)
- **NFC-enabled Android** (Google-certified, API 26+)
- Supports Visa, Mastercard, American Express, Discover contactless cards + Apple Pay / Google Pay / Samsung Pay
- PIN entry supported (iOS 16.4+)
- Same `@stripe/stripe-terminal-react-native` SDK — different discovery method (`'tapToPay'`)

---

## Architecture overview

```
┌──────────────────────────────────────────────────────────────────┐
│                     Supabase (existing project)                  │
│                                                                  │
│  NEW Edge Functions:                                             │
│    pos_connection_token        (JWT-gated, staff)                │
│    pos_create_payment          (JWT-gated, staff)                │
│    pos_create_order            (JWT-gated, Phase 2 only)         │
│                                                                  │
│  EXTENDED:                                                       │
│    stripe_webhook  →  + payment_intent.succeeded handler         │
│                                                                  │
│  DB migration 0016_tap_to_pay.sql:                               │
│    orders.source check  →  add 'terminal'                        │
│    locations.stripe_terminal_location_id  text nullable          │
│    restaurants.tap_to_pay_enabled         boolean default false  │
│    (Phase 2) new RPC create_terminal_order                       │
└──────────────────────────────────────────────────────────────────┘
          ▲  Supabase JS (JWT auth)        ▲  Stripe webhooks
          │                               │
┌─────────┴─────────────────────┐      ┌──────────┴───────┐
│    dialtone_pos                │◄────►│  Stripe Terminal  │
│    React Native (Expo)         │      │  API + SDKs       │
│                                │      └──────────────────┘
│  @stripe/stripe-terminal-      │
│    react-native                │       Staff's own iPhone or
│  @supabase/supabase-js         │       Android device IS the reader
│                                │       (no extra hardware)
└────────────────────────────────┘
```

The POS app lives in its own repo (`dialtone_pos/`, sibling to `dialtone/`). It authenticates staff with the same Supabase project (same `auth.users` + `staff` table) and calls new Edge Functions for Stripe Terminal operations.

### Design principle — loosely coupled, standalone

`dialtone_pos` is a **standalone companion**, not a tightly-integrated module of DialTone. Many restaurants already run a primary POS (Square, Toast, Clover) for floor operations; `dialtone_pos` must be adoptable purely as a Tap-to-Pay surface for DialTone orders without forcing a switch. Concretely:

- It is a **separate repository** with its own CI, release cadence, and App Store / Play Store presence — *not* a `pnpm` workspace package under `dialtone/`.
- It does **not** import `@dialtone/shared` directly. Any shared type or helper it needs is vendored as a small copied subset (`src/types/`), so the app builds and ships independently of the monorepo.
- Its only runtime contract with DialTone is the Supabase project: staff auth, the `orders` table, and the `pos_*` Edge Functions. Nothing in `dialtone_pos` assumes the DialTone admin or kitchen apps exist.

---

## Backend changes (in `dialtone/`)

### DB migration: `0016_tap_to_pay.sql`

```sql
-- 1. Add 'terminal' source to orders
ALTER TABLE orders
  DROP CONSTRAINT orders_source_check,
  ADD CONSTRAINT orders_source_check
    CHECK (source IN ('voice', 'web', 'manual', 'terminal'));

-- 2. Stripe Terminal Location ID per physical site
--    (passed to connectReader at connection time — required by Stripe even for Tap to Pay)
ALTER TABLE locations ADD COLUMN stripe_terminal_location_id text;

-- 3. Per-restaurant Tap to Pay opt-in. Terminal fees differ from standard
--    Payments, so this is OFF by default; admin Settings → Payments flips it.
ALTER TABLE restaurants
  ADD COLUMN tap_to_pay_enabled boolean NOT NULL DEFAULT false;
```

**Phase 2 addition (same migration or a follow-up):**

```sql
-- 4. RPC for walk-in terminal orders (no SMS, no Stripe Checkout Session)
CREATE OR REPLACE FUNCTION create_terminal_order(
  p_restaurant_id         uuid,
  p_location_id           uuid,
  p_created_by_staff_id   uuid,
  p_customer_phone        text,   -- may be empty for anonymous walk-ins
  p_customer_name         text,
  p_fulfillment           fulfillment_type,
  p_subtotal_cents        integer,
  p_tax_cents             integer,
  p_total_cents           integer,
  p_items                 jsonb,
  p_notes                 text
) RETURNS uuid
-- Inserts orders at status='pending_payment', payment_method='card',
-- source='terminal'. No SMS, no Stripe Checkout Session.
```

> **Note:** There is no `terminal_reader_id` column on `orders` — with Tap to Pay the reader is the staff device itself, not a registered physical unit. The `source = 'terminal'` column plus the `payment_events` audit row are sufficient for traceability.

---

### New Edge Function: `pos_connection_token`

**Why it exists:** The Terminal SDK requires a server-generated connection token on every SDK initialization. It cannot be created client-side.

```
POST /functions/v1/pos_connection_token
Auth: JWT (staff)
Body: {} or { location_id: uuid }
Response: { secret: string }
```

Flow:
1. Validate JWT; look up `restaurant_id` from `staff` table
2. Assert `restaurants.tap_to_pay_enabled = true` **and** `restaurants.plan_tier IN ('pro','enterprise')` — reject with `403` otherwise (Tap to Pay is a Pro-tier feature per [dialtone-transaction-pricing.md](dialtone-transaction-pricing.md))
3. Resolve the restaurant's `stripe_account_id` (Connect connected account) and, optionally, `locations.stripe_terminal_location_id` from `location_id`
4. Call `stripe.terminal.connectionTokens.create({ location: stripeLocationId }, { stripeAccount: connectedAccountId })` — the token is minted **on the connected account** so Tap to Pay collects into the restaurant's Stripe account
5. Return `{ secret }`

The RN SDK stores the secret and calls this endpoint again automatically when it expires.

---

### New Edge Function: `pos_create_payment`

```
POST /functions/v1/pos_create_payment
Auth: JWT (staff)
Body: { order_id: uuid }
Response: { payment_intent_id: string, client_secret: string, total_cents: number }
```

Flow:
1. Validate JWT
2. Fetch order; assert `status = 'pending_payment'` and `restaurant_id` matches the staff member's restaurant (cross-tenant guard)
3. Resolve the restaurant's `stripe_account_id` (Connect connected account)
4. Compute `application_fee_amount` per the rule in [dialtone-transaction-pricing.md](dialtone-transaction-pricing.md): fee applies iff `order.source === 'voice'`; base is the food subtotal; rate is the restaurant's tier bps. For Tap to Pay's Phase 1 (`manual`) and Phase 2 (`terminal`) flows this evaluates to `0`; the only non-zero case is a voice order the caller chooses to pay in person via tap.
5. Create the PaymentIntent **as a Connect Direct Charge on the connected account** — the charge settles into the restaurant's Stripe account; if `application_fee_amount > 0`, DialTone's cut transfers to the platform account:
   ```ts
   const applicationFeeCents =
     order.source === 'voice'
       ? Math.round(order.food_subtotal_cents * restaurant.transaction_fee_bps / 10000)
       : 0;

   stripe.paymentIntents.create(
     {
       amount: order.total_cents,
       currency: 'usd',
       payment_method_types: ['card_present'],
       capture_method: 'automatic',
       application_fee_amount: applicationFeeCents,
     },
     { stripeAccount: connectedAccountId },   // Direct Charge on the connected account
   )
   ```
6. Patch `orders.stripe_payment_intent_id`
7. Return `{ payment_intent_id, client_secret, total_cents }`

The RN app hands `client_secret` to the Terminal SDK for `collectPaymentMethod` → `processPayment`. Because the charge lives on the connected account, the SDK's `connectReader` call must pass the same `connectedAccountId` (see Terminal SDK integration below).

**Idempotency:** If `stripe_payment_intent_id` is already set on the order (staff hit the button twice), return the existing PaymentIntent rather than creating a second one.

---

### Extended: `stripe_webhook`

Add `payment_intent.succeeded` to the handled event types. When received:

1. Look up order by `stripe_payment_intent_id`
2. If found and `status = 'pending_payment'`:
   - Update `status = 'paid'`, `paid_at = now()`
   - Insert `payment_events` row (`kind = 'stripe_webhook'`, `stripe_event_id`, `stripe_event_type = 'payment_intent.succeeded'`)
   - If `customer_phone` is non-empty, dispatch confirmation SMS (same as `checkout.session.completed` path)
3. Idempotency: `payment_events.stripe_event_id` UNIQUE constraint rejects duplicates

Because Tap to Pay charges are Direct Charges on connected accounts, `payment_intent.succeeded` arrives as a **Connect webhook event** (the envelope carries a top-level `account` field). Register `payment_intent.succeeded` on the platform's Connect webhook endpoint — alongside the existing events — and leave the `stripe-signature` verification path unchanged. `payment_events.kind` stays `'stripe_webhook'`: the event genuinely arrives via webhook, and `orders.source = 'terminal'` already records that it was an in-person tap.

---

## New repo: `dialtone_pos`

### Stack

| Layer | Library |
|---|---|
| Framework | Expo SDK 52+ (managed workflow) |
| Navigation | Expo Router (file-based) |
| Payment | `@stripe/stripe-terminal-react-native` |
| Backend | `@supabase/supabase-js` |
| State | Zustand (cart, Phase 2) |
| Auth storage | `expo-secure-store` |
| Language | TypeScript throughout |

### Directory layout

```
dialtone_pos/
  app/
    (auth)/
      login.tsx                 ← email + password; stores Supabase session
    (app)/
      _layout.tsx               ← auth guard + Terminal SDK init
      index.tsx                 ← order list (pending_payment, manual/terminal source)
      orders/
        [id].tsx                ← order detail + Charge button
      cart/                     ← Phase 2
        index.tsx               ← cart summary
        menu/
          index.tsx             ← category list
          [categoryId].tsx      ← item list
          item/[itemId].tsx     ← modifiers + add to cart
    +not-found.tsx
  src/
    lib/
      supabase.ts               ← Supabase client (EXPO_PUBLIC_ vars)
      terminal.ts               ← Terminal SDK init; fetchConnectionToken callback
    hooks/
      useOrders.ts              ← realtime subscription to pending_payment orders
      useTerminal.ts            ← Tap to Pay discovery, connect, collect, process
      useMenu.ts                ← categories + items (Phase 2)
    store/
      cart.ts                   ← Zustand cart store (Phase 2)
    types/
      index.ts                  ← mirrors packages/shared types where needed
  .env.example
  app.json
  package.json
  tsconfig.json
```

### Environment variables

```env
EXPO_PUBLIC_SUPABASE_URL=
EXPO_PUBLIC_SUPABASE_ANON_KEY=
EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY=  # required for Stripe React Native SDK init
```

No secret keys in the app. Terminal connection tokens are fetched from the backend via JWT-authenticated calls.

---

## Terminal SDK integration — Tap to Pay

### SDK initialization

```tsx
// src/lib/terminal.ts
const fetchConnectionToken = async (): Promise<string> => {
  const { data } = await supabase.functions.invoke('pos_connection_token');
  return data.secret;
};

// Wrap the app root with StripeTerminalProvider
<StripeTerminalProvider
  logLevel="verbose"
  tokenProvider={fetchConnectionToken}
>
  {children}
</StripeTerminalProvider>
```

### Reader discovery and connection

Tap to Pay uses `discoveryMethod: 'tapToPay'`. No Bluetooth, no USB — the device itself is the reader. Discovery confirms NFC hardware compatibility; on incompatible devices it returns an error immediately.

```tsx
// src/hooks/useTerminal.ts (simplified)
const { discoverReaders, discoveredReaders } = useStripeTerminal({
  onUpdateDiscoveredReaders: (readers) => {
    // readers[0] is the device itself when Tap to Pay is supported
  },
});

// Step 1: discover (checks device compatibility)
await discoverReaders({ discoveryMethod: 'tapToPay' });

// Step 2: connect (associate with a Stripe Location)
const { reader, error } = await connectReader({
  discoveryMethod: 'tapToPay',
  reader: discoveredReaders[0],
  locationId: stripeTerminalLocationId,   // from locations.stripe_terminal_location_id
  connectedAccountId: stripeAccountId,    // Connect Direct Charge — must match pos_create_payment
  autoReconnectOnUnexpectedDisconnect: true,
});
```

**First-time connection on iPhone:** Apple presents Terms and Conditions and requires the staff member to sign in with an Apple ID representing the business. This happens once per Stripe account (not per device).

### Android Tap to Pay process isolation

Stripe's Android SDK runs the NFC transaction in a dedicated process. Prevent double-initialization in `MainApplication.kt`:

```kotlin
override fun onCreate() {
    super.onCreate()
    if (TapToPay.isInTapToPayProcess()) return   // skip init in TTPA process
    TerminalApplicationDelegate.onCreate(this)
}
```

---

## Phase 1 user flow — pay an existing order

```
Login (existing DialTone staff credentials)
  └─► Order List
        [filters: status=pending_payment, source=manual]
        └─► Order Detail
              • Customer name, items, subtotal/tax/total
              └─► [Charge $XX.XX]
                    │
                    ├─ POST pos_create_payment
                    │     → Stripe PaymentIntent created
                    │     → order.stripe_payment_intent_id patched
                    │
                    ├─ SDK: collectPaymentMethod(clientSecret)
                    │     → on-screen prompt: "Hold card near top of phone"
                    │     → customer taps card or digital wallet
                    │
                    ├─ SDK: processPayment(paymentIntent)
                    │     → Stripe captures payment
                    │
                    └─ Stripe webhook fires payment_intent.succeeded
                          → stripe_webhook: order.status = 'paid'
                          → Supabase Realtime pushes update
                          → kitchen app receives paid order
                          → POS app order detail shows "Payment accepted"
```

---

## Phase 2 user flow — walk-in order

```
[+ New Order]
  └─► Menu Browser  (categories → items)
        └─► Item Detail  (modifier groups, quantities)
              └─► Cart
                    • Line items, subtotal, tax, total
                    └─► [Place & Charge]
                          │
                          ├─ POST pos_create_order
                          │     → order created (pending_payment, source=terminal)
                          │
                          └─► same payment flow as Phase 1
```

Walk-in orders do not require a customer phone number. If one is provided, the confirmation SMS fires as normal. If absent, the webhook skips SMS dispatch (no error).

---

## App store configuration

### Apple App Store Connect

#### Account prerequisites
1. Enroll in the **Apple Developer Program** ($99/year) at [developer.apple.com](https://developer.apple.com). Must be an **Organization** account (not Individual) to use Tap to Pay on iPhone.
2. Accept the **Paid Applications Agreement** in App Store Connect → Agreements, Tax, and Banking.

#### Tap to Pay on iPhone entitlement
Tap to Pay on iPhone requires an Apple-granted entitlement. Two stages: development entitlement first, distribution entitlement before App Store submission.

1. In [developer.apple.com → Identifiers](https://developer.apple.com/account/resources/identifiers/list), select (or create) the App ID for `dialtone_pos`.
2. Enable **Tap to Pay on iPhone** capability (under Additional Capabilities). Apple may require a business justification — describe as "staff-facing POS payments for restaurant orders."
3. Once approved, regenerate the provisioning profile.
4. In `app.json`:
   ```json
   {
     "ios": {
       "entitlements": {
         "com.apple.developer.proximity-reader.payment.acceptance": true
       }
     }
   }
   ```
5. Build via EAS Build (`eas build --platform ios`).

Stripe's step-by-step guide: [Tap to Pay Guide (PDF)](https://docs.stripecdn.com/fd6123a72c0ea6d22019c125f9a35d855fe859b4e327faeb89a2934091830744.pdf).

#### "How to Tap" instructional overlay (required by Apple)

Apple requires a "How to Tap" overlay before app review. Use the `ProximityReaderDiscovery` API (built into the iOS system framework linked by the Terminal SDK — no extra dependency):

```swift
func showHowToTap(from rootViewController: UIViewController) async throws {
    guard #available(iOS 18.0, *) else {
        // Provide fallback UI for earlier iOS versions
        return
    }
    let discovery = ProximityReaderDiscovery()
    let content = try await discovery.content(for: .payment(.howToTap))
    var topVC = rootViewController
    while let presented = topVC.presentedViewController { topVC = presented }
    discovery.presentContent(content, from: topVC)
}
```

Expose this via a native module bridge for React Native. Show it during onboarding before the first payment attempt.

#### Info.plist permissions

```json
{
  "ios": {
    "infoPlist": {
      "NSLocationWhenInUseUsageDescription": "DialTone POS uses your location to verify the payment terminal region.",
      "NSCameraUsageDescription": "DialTone POS may use the camera to scan QR codes."
    }
  }
}
```

> No Bluetooth permissions needed. `NSLocationWhenInUseUsageDescription` is still required by the Terminal iOS SDK for proximity-reader region compliance.

#### App Store submission checklist
- Supported devices: iPhone XS or later, enforce via `minimumOSVersion`
- **Primary Category**: Business; **Age rating**: 4+
- **Export Compliance**: answer "No" to cryptography export question
- **Privacy Nutrition Label**: declare Financial Info → Payment Info as collected and linked to user
- **TestFlight**: distribute to internal testers before App Review

---

### Google Play Console

#### Account prerequisites
1. **Google Play Developer account** at [play.google.com/console](https://play.google.com/console) ($25 one-time). Use a Google Workspace account tied to the DialTone organization.
2. Complete **Developer account verification** (required before publishing payment apps).

#### Permissions in `app.json`

```json
{
  "android": {
    "permissions": [
      "android.permission.NFC",
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.ACCESS_COARSE_LOCATION",
      "android.permission.INTERNET",
      "android.permission.ACCESS_NETWORK_STATE"
    ]
  }
}
```

> No Bluetooth permissions needed. `NFC` is required for contactless payments. `ACCESS_FINE_LOCATION` is required by the Terminal SDK for region compliance and Android 10–11 compatibility.

#### Target API level

```json
{
  "android": {
    "targetSdkVersion": 34,
    "minSdkVersion": 26
  }
}
```

`minSdkVersion` 26 is required by Stripe Terminal React Native.

#### Google Play listing requirements
- **App category**: Business; **Content rating**: Everyone (IARC)
- **Data safety form**: Financial info → Payment info (collected, linked to user, required)
- **Sensitive permissions**: declare `ACCESS_FINE_LOCATION` — "Required by Stripe Terminal SDK for regional compliance"

#### Managed Google Play (optional)
Publish as **Private** to Managed Google Play for MDM-controlled device fleets (bypasses public review queue).

---

## Integration with the existing monorepo

| Touch point | What changes |
|---|---|
| `stripe_webhook/index.ts` | Add `payment_intent.succeeded` handler (Connect webhook event) |
| `supabase/migrations/` | `0016_tap_to_pay.sql` |
| `packages/shared/src/supabase/types.ts` | Regenerate after migration |
| `apps/admin/` Settings → Payments | New "Tap to Pay" section — toggle that flips `restaurants.tap_to_pay_enabled` (verifies Terminal is enabled on the connected account first); hidden / disabled when `plan_tier NOT IN ('pro','enterprise')` |
| `AGENTS.md` | Add `pos_*` Edge Functions to the money-flow convention note |
| Stripe Dashboard Connect webhook config | Add `payment_intent.succeeded` event |
| Stripe Dashboard | Create a Terminal Location per physical restaurant site; store ID in `locations.stripe_terminal_location_id` |

The POS app needs no changes to `apps/kitchen/`, and the only `apps/admin/` change is the opt-in toggle above. The kitchen board already reacts to the `orders` table via Supabase Realtime — a Terminal-paid order shows up automatically when `status` flips to `paid`.

---

## Milestones

### M-POS-1: Backend foundation (in `dialtone/`)
- [ ] Migration `0016_tap_to_pay.sql` (`orders.source`, `locations.stripe_terminal_location_id`, `restaurants.tap_to_pay_enabled`)
- [ ] Regenerate `packages/shared/src/supabase/types.ts`
- [ ] `pos_connection_token` Edge Function + integration tests
- [ ] `pos_create_payment` Edge Function (Connect Direct Charge) + integration tests
- [ ] Extend `stripe_webhook` for `payment_intent.succeeded` (Connect event) + tests
- [ ] Admin Settings → Payments "Tap to Pay" opt-in toggle (`apps/admin/`)
- [ ] Register `payment_intent.succeeded` in the Stripe Dashboard Connect webhook config
- [ ] Create a Stripe Terminal Location in Dashboard; store ID in `locations`

### M-POS-2: RN app Phase 1 — pay existing orders
- [ ] Expo project scaffold (`dialtone_pos` repo)
- [ ] Auth screens (login, session persistence via SecureStore)
- [ ] Terminal SDK initialization + `fetchConnectionToken` callback
- [ ] Tap to Pay discovery + `connectReader` (with location + connected-account ID)
- [ ] "How to Tap" instructional overlay (native module bridge for React Native)
- [ ] Android `MainApplication.kt` process-isolation guard
- [ ] Order list screen (realtime subscription)
- [ ] Order detail screen
- [ ] Payment collection flow (collect → process → confirm)
- [ ] Error and declined-card handling screens
- [ ] Request Apple Tap to Pay on iPhone entitlement (development tier)
- [ ] Manual testing on real iPhone (XS or later) + Android NFC device

### M-POS-3: Walk-in order creation (Phase 2)
- [ ] `create_terminal_order` RPC migration
- [ ] `pos_create_order` Edge Function
- [ ] Menu browser screens (categories → items → modifiers)
- [ ] Zustand cart store
- [ ] Cart summary + "Place & Charge" flow
- [ ] End-to-end test: create order → pay → kitchen sees it

### M-POS-4: Hardening
- [ ] Tip selection screen (amount entered before PaymentIntent creation)
- [ ] Offline graceful degradation (cannot pay without connectivity — show clear error)
- [ ] Receipt option: trigger SMS confirmation manually (for walk-ins with phone)
- [ ] Load test: parallel payment attempts
- [ ] Request Apple Tap to Pay on iPhone distribution entitlement
- [ ] iOS + Android App Store submission

---

## Open questions

1. **Stripe Connect — decided: Direct Charge from day one.** Tap to Pay charges settle on the restaurant's connected account (`restaurants.stripe_account_id`) as Connect **Direct Charges**. `pos_connection_token` mints the connection token on the connected account, `pos_create_payment` creates the PaymentIntent with `{ stripeAccount: connectedAccountId }`, and `connectReader` passes the matching `connectedAccountId`.

   The `application_fee_amount` **formula is defined** in [`developer/dialtone-transaction-pricing.md`](dialtone-transaction-pricing.md): tiered % on `orders.food_subtotal_cents`, scoped to `orders.source = 'voice'`. For Tap to Pay specifically, Phase 1 (`manual`) and Phase 2 (`terminal`) orders carry `application_fee_amount = 0` — the only case that carries a DialTone fee is a `voice` order a caller chooses to pay in person by tap instead of via the SMS link.

   **Real prerequisites gating M-POS-1:**
   - [#302](https://github.com/ByteStreams-AI/dialtone/issues/302) — Stripe Connect onboarding (no Connect today; `restaurants.stripe_account_id` is an unpopulated placeholder).
   - [#303](https://github.com/ByteStreams-AI/dialtone/issues/303) — Platform pricing schema (`plan_tier` + `transaction_fee_bps`); the Tap to Pay opt-in is gated on `plan_tier IN ('pro','enterprise')`.
   - [#304](https://github.com/ByteStreams-AI/dialtone/issues/304) — SMS-link Checkout migration to Connect; not a Tap to Pay blocker but shares the same Connect substrate and should land before or alongside.

2. **Tip UX.** Staff enters tip on the POS screen before the PaymentIntent is created (amount baked in). This is the correct approach for Tap to Pay — there is no customer-facing screen on a separate device.

3. **Staff role gate.** The existing `staff_role` enum (`owner | manager | staff`) covers POS access. If cashier-only access is needed later, add `can_take_payments boolean` to `staff`.

4. **Order source filter.** Phase 1 shows `source = 'manual'` orders. Phase 2 adds `source = 'terminal'`. Recommend showing all `status = 'pending_payment'` orders regardless of source, with a visual badge for origin.

5. **Multi-location staff.** If a restaurant has multiple physical locations, expose a location picker on login/settings so the correct `stripe_terminal_location_id` is passed to `connectReader`.

6. **PIN fallback.** On some card types (particularly Canada and Finland), contactless PIN requires physical insertion — unsupported by Tap to Pay. In these cases staff should fall back to sending an SMS payment link. Document in the in-app error screen.
