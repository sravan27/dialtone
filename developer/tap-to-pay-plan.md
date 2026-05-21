# DialTone POS — Tap-to-Pay Implementation Plan

**Date:** May 20, 2026  
**Scope:** React Native companion app (`dialtone-pos`) + Supabase backend changes  
**Payment provider:** Stripe Terminal  
**Operators:** cashier at front counter + server tableside  
**Relationship to SMS link:** supplement (SMS link continues to work as-is)

---

## Goals

| Phase | Goal |
|---|---|
| Phase 1 | Staff selects an existing manually-created order and collects in-person payment via a Stripe Terminal reader |
| Phase 2 | Staff creates a walk-in order from scratch inside the POS app and immediately takes payment |

---

## Architecture overview

```
┌──────────────────────────────────────────────────────────────────┐
│                     Supabase (existing project)                  │
│                                                                  │
│  NEW Edge Functions:                                             │
│    terminal_connection_token   (JWT-gated, staff)                │
│    terminal_create_payment     (JWT-gated, staff)                │
│    terminal_create_order       (JWT-gated, Phase 2 only)         │
│                                                                  │
│  EXTENDED:                                                       │
│    stripe_webhook  →  + payment_intent.succeeded handler         │
│                                                                  │
│  DB migration 0016_tap_to_pay.sql:                               │
│    orders.source check  →  add 'terminal'                        │
│    orders.terminal_reader_id  text nullable                      │
│    locations.stripe_terminal_location_id  text nullable          │
│    (Phase 2) new RPC create_terminal_order                       │
└──────────────────────────────────────────────────────────────────┘
          ▲  Supabase JS (JWT auth)        ▲  Stripe webhooks
          │                               │
┌─────────┴─────────────┐      ┌──────────┴───────┐
│    dialtone-pos        │◄────►│  Stripe Terminal  │
│    React Native (Expo) │      │  API + SDKs       │
│                        │      └──────────┬────────┘
│  @stripe/stripe-       │                 │
│  terminal-react-native │       Physical reader
│  @supabase/supabase-js │       (M2 Bluetooth, WisePOS E)
└───────────────────────┘
```

The POS app lives in its own repo (`dialtone-pos/`, sibling to `dialtone/`). It authenticates staff with the same Supabase project (same `auth.users` + `staff` table) and calls new Edge Functions for Stripe Terminal operations.

---

## Backend changes (in `dialtone/`)

### DB migration: `0016_tap_to_pay.sql`

```sql
-- 1. Add 'terminal' source to orders
ALTER TABLE orders
  DROP CONSTRAINT orders_source_check,
  ADD CONSTRAINT orders_source_check
    CHECK (source IN ('voice', 'web', 'manual', 'terminal'));

-- 2. Audit column: which physical reader processed the payment
ALTER TABLE orders ADD COLUMN terminal_reader_id text;

-- 3. Stripe Terminal Location ID per physical site
--    (used by terminal_connection_token to scope tokens)
ALTER TABLE locations ADD COLUMN stripe_terminal_location_id text;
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
-- source='terminal'. No SMS, no Stripe Checkout Session. The
-- terminal_create_payment Edge Function immediately follows this call.
```

### New Edge Function: `terminal_connection_token`

**Why it exists:** Stripe Terminal SDK requires a server-generated connection token on every SDK initialization. The token proves to Stripe that the device is authorized; it cannot be created client-side.

```
POST /functions/v1/terminal_connection_token
Auth: JWT (staff)
Body: {} or { location_id: uuid }
Response: { secret: string }
```

Flow:
1. Validate JWT; look up `restaurant_id` from `staff` table
2. (Optional) resolve `locations.stripe_terminal_location_id` from `location_id`
3. Call `stripe.terminal.connectionTokens.create({ location: stripeLocationId })`
4. Return `{ secret }`

The RN SDK stores the secret and calls this endpoint again automatically when it expires.

---

### New Edge Function: `terminal_create_payment`

```
POST /functions/v1/terminal_create_payment
Auth: JWT (staff)
Body: { order_id: uuid, reader_id?: string }
Response: { payment_intent_id: string, client_secret: string, total_cents: number }
```

Flow:
1. Validate JWT
2. Fetch order; assert `status = 'pending_payment'` and `restaurant_id` matches the staff member's restaurant (cross-tenant guard)
3. Create Stripe PaymentIntent:
   ```ts
   {
     amount: order.total_cents,
     currency: 'usd',
     payment_method_types: ['card_present'],
     capture_method: 'automatic',
   }
   ```
4. Patch `orders.stripe_payment_intent_id` (and `terminal_reader_id` if `reader_id` supplied)
5. Return `{ payment_intent_id, client_secret, total_cents }`

The RN app then hands `client_secret` to the Terminal SDK for `collectPaymentMethod` → `processPayment`.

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

The Stripe Dashboard must be configured to send `payment_intent.succeeded` to the webhook endpoint (add it alongside the existing events).

---

## New repo: `dialtone-pos`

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
dialtone-pos/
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
      useTerminal.ts            ← reader discovery, connect, collect, process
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

## Phase 1 user flow — pay an existing order

```
Login (existing DialTone staff credentials)
  └─► Order List
        [filters: status=pending_payment, source=manual]
        └─► Order Detail
              • Customer name, items, subtotal/tax/total
              └─► [Charge $XX.XX]
                    │
                    ├─ POST terminal_create_payment
                    │     → Stripe PaymentIntent created
                    │     → order.stripe_payment_intent_id patched
                    │
                    ├─ SDK: collectPaymentMethod(clientSecret)
                    │     → reader beeps, customer taps/inserts/swipes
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
                          ├─ POST terminal_create_order
                          │     → order created (pending_payment, source=terminal)
                          │
                          └─► same payment flow as Phase 1
```

Walk-in orders do not require a customer phone number. If one is provided, the confirmation SMS fires as normal. If absent, the webhook skips SMS dispatch (no error).

---

## Hardware

### Recommended readers

| Reader | Form factor | Connection | Best for |
|---|---|---|---|
| Stripe Reader M2 | Pocket-sized dongle | Bluetooth LE | Server tableside |
| BBPOS WisePOS E | Countertop with screen | USB / Ethernet | Front counter |
| Stripe Reader S700 | Standalone touchscreen | WiFi / Ethernet | Unmanned counter; customer-facing |

All three support NFC (tap), EMV chip, and magnetic stripe. The M2 is the minimum viable reader for Phase 1 tableside use.

### Reader setup

1. Register each reader in the Stripe Dashboard under **Terminal → Readers**
2. Assign it to a **Terminal Location** (one per physical restaurant site)
3. Store the Stripe Location ID in `locations.stripe_terminal_location_id`
4. The POS app discovers readers via `discoverReaders()` scoped to the connected location

---

## Integration with the existing monorepo

| Touch point | What changes |
|---|---|
| `stripe_webhook/index.ts` | Add `payment_intent.succeeded` handler |
| `supabase/migrations/` | `0016_tap_to_pay.sql` |
| `packages/shared/src/supabase/types.ts` | Regenerate after migration |
| `AGENTS.md` | Add `terminal_*` Edge Functions to the money-flow convention note |
| Stripe Dashboard webhook config | Add `payment_intent.succeeded` event |

The POS app **does not** need changes to `apps/admin/` or `apps/kitchen/`. The kitchen board already reacts to the `orders` table via Supabase Realtime — a Terminal-paid order shows up automatically when `status` flips to `paid`.

---

## App store configuration

### Apple App Store Connect

#### Account prerequisites
1. Enroll in the **Apple Developer Program** ($99/year) at [developer.apple.com](https://developer.apple.com). The account must be an **Organization** account (not Individual) to use Tap to Pay on iPhone.
2. Accept the **Paid Applications Agreement** in App Store Connect → Agreements, Tax, and Banking. This is required before any in-app purchase or payment capability can be submitted.

#### Tap to Pay on iPhone entitlement
Stripe Terminal's `tap-to-pay` flow on iPhone requires an Apple-granted entitlement before it will work in production builds.

1. In [developer.apple.com → Certificates, Identifiers & Profiles → Identifiers](https://developer.apple.com/account/resources/identifiers/list), select (or create) the App ID for `dialtone-pos`.
2. Enable the **Tap to Pay on iPhone** capability (listed under Additional Capabilities).
3. Apple may require a short business justification form — describe the use case as "staff-facing POS payments for restaurant orders."
4. Once approved, regenerate the provisioning profile for the App ID so the entitlement is included.
5. In `app.json` / `app.config.ts`, add the entitlement:
   ```json
   {
     "ios": {
       "entitlements": {
         "com.apple.developer.proximity-reader.payment.acceptance": true
       }
     }
   }
   ```
6. Rebuild the app with EAS Build (`eas build --platform ios`) so the new entitlement is baked into the `.ipa`.

#### Info.plist permissions
Add these usage description keys in `app.json` under `ios.infoPlist` (Expo injects them into `Info.plist` at build time):

```json
{
  "ios": {
    "infoPlist": {
      "NSBluetoothAlwaysUsageDescription": "DialTone POS uses Bluetooth to connect to the Stripe M2 card reader.",
      "NSBluetoothPeripheralUsageDescription": "DialTone POS uses Bluetooth to connect to the Stripe M2 card reader.",
      "NSLocationWhenInUseUsageDescription": "DialTone POS uses your location to verify the payment terminal region.",
      "NSCameraUsageDescription": "DialTone POS may use the camera to scan QR codes for reader pairing."
    }
  }
}
```

`NSLocationWhenInUseUsageDescription` is required by Stripe Terminal's iOS SDK even if the app does not actively use location — Stripe checks proximity-reader region compliance at runtime.

#### App Store submission checklist
- Set **Primary Category**: Business (or Utilities).
- Age rating: 4+ (no objectionable content).
- Export Compliance: answer "No" to cryptography export question (Stripe's SDK handles this internally via Apple's platform APIs).
- Privacy Nutrition Label: declare **Financial Info → Payment Info** as collected and linked to the user (staff identity tied to payment events).
- TestFlight: distribute a build to internal testers (cashier + manager roles) before App Review submission.

---

### Google Play Console

#### Account prerequisites
1. Create a **Google Play Developer account** at [play.google.com/console](https://play.google.com/console) ($25 one-time fee). Use a Google Workspace account tied to the DialTone organization (not a personal Gmail).
2. Complete the **Developer account verification** steps (identity verification + D-U-N-S or equivalent for organization accounts). Required before publishing apps that handle payments.
3. Accept the **Payments merchant agreement** in Play Console → Setup → Payments profile if distributing a paid app or in-app purchases (not required for free apps with external payment processing via Stripe Terminal).

#### Permissions in `AndroidManifest.xml`
Expo manages `AndroidManifest.xml` via `app.json`. Add the following under `android.permissions`:

```json
{
  "android": {
    "permissions": [
      "android.permission.BLUETOOTH",
      "android.permission.BLUETOOTH_ADMIN",
      "android.permission.BLUETOOTH_CONNECT",
      "android.permission.BLUETOOTH_SCAN",
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.ACCESS_COARSE_LOCATION",
      "android.permission.NFC",
      "android.permission.INTERNET",
      "android.permission.ACCESS_NETWORK_STATE"
    ]
  }
}
```

`BLUETOOTH_CONNECT` and `BLUETOOTH_SCAN` are required on Android 12+ (API 31+). `ACCESS_FINE_LOCATION` is required by the Bluetooth scan API on Android 10–11 and as a fallback for older devices. `NFC` is required for Tap to Pay (contactless EMV).

#### Target API level
- Target **API 34** (Android 14) minimum to comply with Google Play's annual API level requirements.
- Set in `app.json`:
  ```json
  {
    "android": {
      "targetSdkVersion": 34,
      "minSdkVersion": 26
    }
  }
  ```
  Stripe Terminal React Native requires `minSdkVersion` ≥ 26.

#### Google Play Store listing requirements
- **App category**: Business.
- **Content rating**: complete the IARC questionnaire — answer "No" to violence, gambling, and adult content. Expected rating: Everyone.
- **Data safety form**: declare the following data collected and shared with third parties (Stripe):
  - Financial info → Payment info (collected, linked to user, required for app functionality)
  - Personal info → Name, Phone number (collected, linked to user, optional)
- **Sensitive permissions declaration**: `ACCESS_FINE_LOCATION` and `BLUETOOTH_SCAN` require justification in the Play Console's "Permissions" declaration — state "Used by Stripe Terminal SDK to discover Bluetooth card readers."

#### Managed Google Play (optional for enterprise deployment)
If DialTone customers want to deploy the POS app to staff devices via MDM (e.g., Google Workspace → Google Mobile Management):
1. Publish the app as **Private** to Managed Google Play instead of the public Play Store.
2. Enroll the org in Managed Google Play via the Google Admin Console.
3. This bypasses the public review queue and is faster to deploy to a controlled device fleet.

---

## Milestones

### M-POS-1: Backend foundation (in `dialtone/`)
- [ ] Migration `0016_tap_to_pay.sql`
- [ ] Regenerate `packages/shared/src/supabase/types.ts`
- [ ] `terminal_connection_token` Edge Function + integration tests
- [ ] `terminal_create_payment` Edge Function + integration tests
- [ ] Extend `stripe_webhook` for `payment_intent.succeeded` + tests
- [ ] Register `payment_intent.succeeded` in Stripe Dashboard webhook config

### M-POS-2: RN app Phase 1 — pay existing orders
- [ ] Expo project scaffold (`dialtone-pos` repo)
- [ ] Auth screens (login, session persistence via SecureStore)
- [ ] Terminal SDK initialization + `fetchConnectionToken` callback
- [ ] Reader discovery + Bluetooth/USB connection UI
- [ ] Order list screen (realtime subscription)
- [ ] Order detail screen
- [ ] Payment collection flow (collect → process → confirm)
- [ ] Error and declined-card handling screens
- [ ] Manual testing with real M2 reader on iOS + Android

### M-POS-3: Walk-in order creation (Phase 2)
- [ ] `create_terminal_order` RPC migration
- [ ] `terminal_create_order` Edge Function
- [ ] Menu browser screens (categories → items → modifiers)
- [ ] Zustand cart store
- [ ] Cart summary + "Place & Charge" flow
- [ ] End-to-end test: create order → pay → kitchen sees it

### M-POS-4: Hardening
- [ ] Tip selection screen (amount entered before PaymentIntent creation)
- [ ] Reader management UI (list registered readers, select active)
- [ ] Offline graceful degradation (cannot pay without connectivity — show clear error, no silent data loss)
- [ ] Receipt option: trigger SMS confirmation manually (for walk-ins with phone)
- [ ] Load test: parallel payment attempts
- [ ] iOS + Android App Store build process documented

---

## Open questions

1. **Stripe Connect timing.** `restaurants.stripe_account_id` anticipates future Connect onboarding. For Phase 1, Terminal transactions go through the platform Stripe account. When Connect is activated, `terminal_create_payment` will need `on_behalf_of` / `transfer_data`. Flag and handle before M-POS-1 merges.

2. **Tip UX.** Two patterns:
   - *Counter service*: staff enters tip on the POS screen before the PaymentIntent is created (amount baked in, no signature)
   - *Tableside (S700)*: customer selects tip on the reader screen (requires `payment_method_options.card_present.request_extended_authorization` or tip-on-reader support)
   
   Decide before M-POS-2 as it affects the PaymentIntent creation parameters.

3. **Staff role gate.** The existing `staff_role` enum (`owner | manager | staff`) covers POS access for all roles. If cashier-only access is needed later, add a `'pos'` role or a `can_take_payments boolean` column to `staff`.

4. **Order source filter.** Phase 1 shows `source = 'manual'` orders. Phase 2 adds `source = 'terminal'` orders (which are created-and-immediately-paid in one session). The order list filter logic needs to handle both. Recommend showing all `status = 'pending_payment'` orders regardless of source, with a visual badge for origin.

5. **Reader location scoping.** If a restaurant has multiple physical locations, the same staff member might need to switch locations in the POS app. Expose a location picker on the login/settings screen that updates the active `stripe_terminal_location_id` used for reader discovery.
