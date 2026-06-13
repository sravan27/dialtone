# Tap to Pay — Status Tracker

Single-glance checklist of all Tap to Pay efforts: what's shipped, what's blocking
go-live, and what's still ahead. Companion to the design doc
[tap-to-pay-plan.md](tap-to-pay-plan.md) (the *how*) — this file is the *where we are*.

**Last updated:** June 13, 2026
**Current state:** Phase 3 MVP **backend** shipped (#462 / #463, migration `0054`). Connect
onboarding (#302) now works end-to-end on staging — `createConnectAccount` fixed (#466) and the
readiness badge re-keyed onto `card_payments` (follow-up to #466). No real charge yet — remaining
gates: Terminal Location (TTP-021d), Connect webhook (TTP-022), Terminal enable (TTP-023), Apple
entitlement (TTP-024, filed), POS app (M4). Bundle ID reserved + Apple entitlement filed (June 13).

Legend: `[x]` done · `[ ]` not started · 🔴 hard go-live blocker · 🟠 long lead time
Task IDs (`TTP-###`) are stable references for cross-linking; milestone IDs (`M0`–`M6`) group them.

| Milestone | Theme | Status |
|---|---|---|
| **M0** | Decisions (Phase 0 / #282) | ✅ Locked (1 open) |
| **M1** | Phase 3 MVP backend (#285) | ✅ Shipped (#462/#463) |
| **M2** | Go-live infrastructure | ⬜ Not started — blockers |
| **M3** | Pricing & gating (#303/#304) | ⬜ Not started |
| **M4** | POS app `dialtone_pos` (#284) | ⬜ Not started |
| **M5** | Validation & rollout (#286/#287) | ⬜ Not started |

---

## M0 — Decisions locked (#282 Phase 0) ✅

- [x] **TTP-001** Reader = **Tap to Pay** on iPhone/Android (device NFC, no external hardware)
- [x] **TTP-002** Stack = React Native, **Expo bare workflow + Dev Client**
- [x] **TTP-003** Repo = **`dialtone_pos`** (separate repo, vendored types, no `@dialtone/shared`)
- [x] **TTP-004** Money routing = **Connect Direct Charge** on the restaurant's connected account
- [x] **TTP-005** Edge Function naming = **`pos_*`** prefix
- [x] **TTP-006** `payment_events.kind` = **reuse** `stripe_webhook`; `orders.source='terminal'` distinguishes
- [x] **TTP-007** Opt-in = `restaurants.tap_to_pay_enabled` (gated on `plan_tier IN (pro,enterprise)`)
- [x] **TTP-008** Tipping v1 = keep **SMS-link** tip flow (no on-device prompt)
- [x] **TTP-009** **Platform fee = flat 1.5% (150 bps)** on `source='terminal'`, all tiers — locked June 11
- [x] **TTP-010** **Bundle IDs** picked + reserved (App Store Connect + Play Console) — *reserved June 13; unblocked TTP-024*

---

## M1 — Phase 3 MVP backend (#285, shipped #462 / #463) ✅

- [x] **TTP-011** Migration `0054_tap_to_pay_mvp.sql`
  - [x] **TTP-011a** `orders.source` enum gains `'terminal'`
  - [x] **TTP-011b** `orders.terminal_reader_id text` (Stripe device audit)
  - [x] **TTP-011c** `locations.stripe_terminal_location_id text`
  - [x] **TTP-011d** `restaurants.tap_to_pay_enabled boolean default false`
- [x] **TTP-012** `pos_connection_token` Edge Function (JWT-gated; mints Terminal token on connected account)
- [x] **TTP-013** `pos_create_payment` Edge Function (JWT-gated; PaymentIntent on connected account)
  - [x] **TTP-013a** Charges **full `total_cents`**; fee = 1.5% of **subtotal** base
  - [x] **TTP-013b** Sets `metadata.order_id` + `metadata.restaurant_id` on the PaymentIntent
  - [x] **TTP-013c** Idempotency-Key = `order_id`; reuse guarded (`!stripe_checkout_session_id` + `card_present`)
  - [x] **TTP-013d** Patches `stripe_payment_intent_id` + `terminal_reader_id`; throws on patch failure
- [x] **TTP-014** `stripe_webhook` extended with `payment_intent.succeeded`
  - [x] **TTP-014a** `card_present` detection via `payment_method_types` array
  - [x] **TTP-014b** Order lookup via `metadata`; routes to `applyCheckoutSessionPaid` (paid + confirmation SMS)
- [x] **TTP-015** Shared mock-mode helpers in `_shared/stripe.ts` (`createTerminalConnectionToken`,
      `createTerminalPaymentIntent`, `retrievePaymentIntent`)
- [x] **TTP-016** Regenerated `packages/shared/src/supabase/types.ts`
- [x] **TTP-017** `serverError` calls fixed to pass a code, not raw error message (no internal leak)
- [x] **TTP-018** Integration test: `payment_intent.succeeded` (card_present) flips order → paid — *validated*
- [x] **TTP-019** Integration test: `pos_create_payment` persists PI id + reader + full total — *added; rerun
      after `supabase functions serve` restart to pick up the new function dir*
- [x] **TTP-020** Docs updated: developer-journal, dialtone-transaction-pricing, tap-to-pay-plan

---

## M2 — Go-live infrastructure (before any real charge) 🚧

> **Account type: Standard** (decided June 12 — see TTP-021a). Model and ship Standard.
>
> **Reality check (June 12, corrected):** A test-mode **Standard** connected account already
> exists (`acct_…`, Payments + Payouts active, `card_payments` active). **`card_present` is NOT a
> Connect capability** — it's a PaymentMethod *type* — and **`card_payments` is the capability that
> gates Terminal / Tap to Pay**. So at the capability level this account *is* Terminal-capable; the
> real remaining per-account gap is a **Terminal Location** (TTP-021d) plus the Apple entitlement +
> on-device terms (TTP-024), not a missing capability. The current voice/SMS charge path is a
> **platform charge**, not Direct Charge (#304 unbuilt), so the `pos_*` Tap to Pay path is the
> **first** code that actually charges on a connected account. Model the whole flow in **one**
> Stripe environment first (sandbox **or** legacy test — not mixed), then repeat for live.

> **Build progress (#464/#465 merged → staging):** the admin-side Connect
> onboarding flow is coded — `stripe_connect_start` (owner-gated: create-or-reuse Standard
> account requesting `card_payments`+`transfers`, mint Account Link) +
> `stripe_connect_status` (retrieve + sync + capability readout) + `stripe_webhook` `account.updated`
> handler + wired **Settings → Payments** UI (Connect / Continue / Refresh + Tap-to-Pay readiness) +
> mock-aware shared helpers + integration tests. **Still operational, not code:**
> running real onboarding in staging (TTP-021b–d), the Connect webhook subscription (TTP-022), and
> Terminal product enable (TTP-023).
>
> **Staging 500 RESOLVED + onboarding live (June 12–13):** "Connect Stripe" 500'd on
> `createConnectAccount` because the create requested `capabilities[card_present][requested]` — Stripe
> rejects it on a **Standard** create with `parameter_unknown` ("Received unknown parameter:
> capabilities[card_present]"). Root insight: **`card_present` isn't a Connect capability at all** —
> it's a PaymentMethod type. Fix (#466, merged → staging): request only `card_payments`+`transfers`;
> hosted onboarding now renders end-to-end on staging. **Readiness-badge bug also fixed (follow-up to #466):**
> `stripe_connect_status` + the Settings → Payments badge keyed on a non-existent `card_present`
> capability (always `unrequested` → badge never lit) — re-keyed onto `card_payments`. This fully
> answers TTP-021c-v (see below).

### M2 gates

- [ ] **TTP-021** 🔴 **#302 — Connected account, Terminal-ready** (per restaurant)
  - [x] **TTP-021a** **Account type decided: Standard** (June 12). Lowest platform liability (restaurant
        owns refunds/disputes/negative balance), least #302 onboarding to build (Stripe-hosted/OAuth),
        restaurant owns its own bank + dashboard, cleanest alongside Square/Toast, and it's what the
        test account already is. *Verified (TTP-021c-v, RESOLVED):* the Terminal gate is the
        `card_payments` capability — requestable and auto-active on Standard — and there is **no
        `card_present` capability** to provision (it's a PaymentMethod type). So Standard is not
        restrictive here; the choice stays Standard.
  - [ ] **TTP-021b** Connected account onboarded: `charges_enabled` + `payouts_enabled`,
        `restaurants.stripe_account_id` = real `acct_…`, `stripe_onboarding_complete = true`
  - [ ] **TTP-021c** **`card_payments` capability active** on the connected account (the Terminal /
        Tap-to-Pay gate; goes active when onboarding completes) **+ a Terminal Location** (TTP-021d)
        **+ the Apple entitlement + on-device Tap-to-Pay terms** (TTP-024, device-side). **There is no
        `card_present` capability** — Tap to Pay *is* card-present, but `card_present` is a PaymentMethod
        type, not something to enable on the account. The real per-account gap today is the **Terminal
        Location**, not a missing capability.
  - [x] **TTP-021c-v** *(RESOLVED June 12)* The original question ("can the platform provision
        `card_present` on a Standard account?") was malformed — **`card_present` is not a Connect
        capability** (it's a PaymentMethod type; Stripe 400s a Standard create that requests
        `capabilities[card_present]` with `parameter_unknown`). The Terminal gate is `card_payments`,
        which Standard supports and auto-activates on onboarding. Nothing card_present-shaped to provision;
        Standard stays. Remaining readiness is mechanical (Location + Apple), not an account-type question.
  - [~] **TTP-021d** **Create a Terminal Location** on the connected account; write its id to
        `locations.stripe_terminal_location_id` (null today → `pos_connection_token` 404s `not_configured`).
        **Backend shipped (#468):** owner-gated `stripe_connect_terminal_location` Edge Function +
        mock-aware `createTerminalLocation` helper (creates on the connected account via `Stripe-Account`;
        idempotent; 422 `address_incomplete` if the location row lacks an address). **Admin trigger (#469):**
        "Set up reader location" button on Settings → Payments (stacked on #467). **Remaining:** run it live
        once a staging account finishes onboarding.
- [ ] **TTP-022** 🔴 **Connect webhook endpoint** subscribed to **connected-account** `payment_intent.succeeded`
      (Direct-Charge events fire on the connected account, not the platform stream; order still resolves via
      `metadata`). Keys + account + webhook must all live in the **same** Stripe env. **Not purely operational —
      needs a code change first:** Connect events use a *separate* signing secret, but `stripe_webhook` verifies
      only `STRIPE_WEBHOOK_SECRET`, so add `STRIPE_CONNECT_WEBHOOK_SECRET` and verify against either. Full runbook
      (code sketch + Workbench Shell `webhook_endpoints create --connect` + per-env secret + verify) in
      [tap-to-pay-plan.md](tap-to-pay-plan.md) §"TTP-022 — Connect webhook activation". Also closes the latent
      #302 gap where `account.updated` only works via the status-retrieve fallback, never the webhook.
- [ ] **TTP-023** 🔴 **Stripe Terminal product enabled** + platform approved for **Tap to Pay** (staging **and** prod)
- [~] **TTP-024** 🟠 **#283 / #282 — Apple `com.apple.developer.proximity-reader.payment.acceptance`
      entitlement** — **distribution entitlement FILED June 13** (multi-week Apple ops review; the long
      pole). Dev tier auto-approves; lives on the `dialtone_pos` App ID (#284), attached once the app is
      scaffolded + provisioning profiles regenerated.
- [ ] **TTP-025** **Admin Settings → Payments toggle** for `tap_to_pay_enabled`
      (not built in #462; only settable via SQL today)

### M2 test-mode modeling sequence (do this against the test connected account first)

- [ ] **TTP-T0** Pick **one** Stripe environment for the whole model; confirm platform test keys + the
      connected `acct_…` + the webhook are all in it (avoids the cross-env silent-failure trap)
- [ ] **TTP-T1** Confirm/complete test onboarding so the account is `charges_enabled` + `payouts_enabled`
      (test SSN/EIN, `btok_us_verified` bank token) — satisfies TTP-021b
- [ ] **TTP-T2** Add `card_present` capability + accept Terminal terms on the test account — verify it appears
      under **Capabilities → Active** (satisfies TTP-021c)
- [ ] **TTP-T3** Create a **test Terminal Location**; write its id to `locations.stripe_terminal_location_id`
      for the test restaurant (satisfies TTP-021d)
- [ ] **TTP-T4** Set test `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` + `restaurants.tap_to_pay_enabled=true`;
      call `pos_connection_token` → expect a real `cpt_…` (no longer 404)
- [ ] **TTP-T5** Call `pos_create_payment` for a `pending_payment` order → PaymentIntent on the connected
        account (`card_present`, `amount=total_cents`, 1.5% `application_fee_amount` on subtotal)
- [ ] **TTP-T6** Simulate the tap with a **card-present test PaymentMethod** (RN SDK simulated tap, *not* a
      hardware-reader registration) → confirm the PaymentIntent
- [ ] **TTP-T7** Verify the **connected-account** `payment_intent.succeeded` webhook fires → order flips to
      `paid` → confirmation SMS dispatched (Telnyx; ensure `DIALTONE_DEBUG_MODE` is off to see it)
- [ ] **TTP-T8** Verify the money split: funds in the **connected account** balance, 1.5% swept to platform
      as `application_fee`; check a simulated **payout** to the test bank
- [ ] **TTP-T9** Failure paths: declined card-present, expired/duplicate PaymentIntent reuse, webhook retry
      idempotency (`payment_events.stripe_event_id` UNIQUE)

### M2 live cutover (repeat the proven flow with real creds)

- [ ] **TTP-L1** Real live **Standard** connected account per restaurant, fully onboarded with a real bank
- [ ] **TTP-L2** `card_present` + Terminal terms active on each live account; live Terminal Location → DB
- [ ] **TTP-L3** Live Connect webhook (same env as live keys); real device + Apple entitlement (TTP-024)
- [ ] **TTP-L4** One real card-present charge end-to-end on real hardware (rolls up into TTP-034)

> Differences between test and live are only: keys, the `acct_…` ids, the bank account, and real
> NFC hardware. The code path, fees, webhook handler, and order-state logic are identical.

---

## M3 — Pricing & gating (#303 / #304) 🔜

- [ ] **TTP-026** **#303 — pricing schema**: add `restaurants.plan_tier` + `transaction_fee_bps` + admin tier
      configurator (`plan_tier` column does not exist yet — #303 creates it)
- [ ] **TTP-027** Plan-tier server gate on `pos_connection_token` / `pos_create_payment`
      (enforce `plan_tier IN (pro,enterprise)`; currently gated only by the boolean) — *depends on TTP-026*
- [ ] **TTP-028** **#304 — `food_subtotal_cents`** split (SMS-link Direct Charge migration).
      Fee base today is `subtotal_cents`; correct only matters for **delivery-on-terminal** orders —
      *correctness refinement, not an MVP blocker*

---

## M4 — POS app `dialtone_pos` (separate repo, #284) 🔜

- [ ] **TTP-029** **#284 — RN foundation**: Expo bare + Dev Client scaffold, native build wiring (iOS
      entitlement, Android NFC/Play Integrity, EAS Build + Stripe Terminal config plugin)
- [ ] **TTP-030** Auth (Supabase session, `expo-secure-store`) + staff login
- [ ] **TTP-031** Order list (pending_payment, all sources, origin badge) + order detail
- [ ] **TTP-032** Tap to Pay flow: `pos_connection_token` → discover → connect → collect → confirm
- [ ] **TTP-033** **Phase 3+ walk-in entry**: `pos_create_order` Edge Function + `create_terminal_order` RPC + cart/menu UI

---

## M5 — Validation & rollout (#286 / #287) 🔜

- [ ] **TTP-034** **Real card-present charge** on a Stripe test account with live Terminal hardware
      (integration tests are mock-mode only)
- [ ] **TTP-035** **#286 — Production rollout**: App Store + Play submission, restaurant onboarding
- [ ] **TTP-036** **#287 — Phase 5 polish**: on-device staff-entered tipping, multi-location reader picker

---

## Issue map

| Issue | Scope | Milestone | State |
|---|---|---|---|
| [#281](https://github.com/ByteStreams-AI/dialtone/issues/281) | Master tracking | — | open |
| [#282](https://github.com/ByteStreams-AI/dialtone/issues/282) | Phase 0 decisions | M0 | mostly resolved (bundle IDs open) |
| [#283](https://github.com/ByteStreams-AI/dialtone/issues/283) | Platform standup (Apple/Android/Stripe) | M2 | open |
| [#284](https://github.com/ByteStreams-AI/dialtone/issues/284) | `dialtone_pos` RN foundation | M4 | open |
| [#285](https://github.com/ByteStreams-AI/dialtone/issues/285) | Phase 3 MVP — `pos_*` + pay-existing | M1 | **backend done (#462/#463)** |
| [#286](https://github.com/ByteStreams-AI/dialtone/issues/286) | Production rollout | M5 | open |
| [#287](https://github.com/ByteStreams-AI/dialtone/issues/287) | Phase 5 polish + tipping + multi-location | M5 | open |
| [#302](https://github.com/ByteStreams-AI/dialtone/issues/302) | Connect onboarding (hard gate) | M2 | open |
| [#303](https://github.com/ByteStreams-AI/dialtone/issues/303) | Pricing schema / `plan_tier` | M3 | open |
| [#304](https://github.com/ByteStreams-AI/dialtone/issues/304) | SMS-link Direct Charge / `food_subtotal_cents` | M3 | open |
