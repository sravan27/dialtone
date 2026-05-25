# DialTone — DoorDash Drive Integration Plan

**Created:** May 21, 2026
**Last Update:** May 21, 2026
**Status:** Feasibility complete — scoped, not started
**Proposed milestone:** Post-M13 (new M14)
**Integration product:** DoorDash Drive API v2 — delivery-as-a-service (white-label)
**Effort estimate:** ~1.5 milestones (8 phases below)

---

## Summary

Integrating **DoorDash Drive** — where DialTone keeps the order and DoorDash dispatches a
Dasher to deliver it — is **feasible and a clean architectural fit**. The DialTone data model
was built anticipating delivery, so roughly 60% of the schema groundwork already exists
(`fulfillment_type` enum, `orders` delivery-address columns, `orders.delivery_fee_cents`,
`locations` delivery settings, kitchen-app delivery rendering).

The remaining work is a new shared client, two Edge Functions, a voice-flow change, a
payment-page change, and a planned migration. Three design decisions were taken on
May 21, 2026 (below); all three chose the most capable — and most complex — option, which is
why the estimate is ~1.5 milestones rather than one.

**DoorDash Marketplace** (listing the restaurant *on* the DoorDash consumer app) is explicitly
out of scope — it is a different product, and DoorDash's Marketplace integration pipeline is
currently at capacity and not accepting new partners.

---

## Locked Decisions (May 21, 2026)

| # | Decision | Choice | Consequence |
|---|----------|--------|-------------|
| 1 | Delivery via the voice agent? | **Yes — voice delivery** | Reverses the pickup-only-by-design stance (issue #147). Voice agent must offer delivery and capture a dropoff address by speech. |
| 2 | How is the delivery fee priced? | **Live DoorDash quote shown on the payment page** | Quote is created on payment-page load and bound into the Stripe Checkout line items. |
| 3 | DoorDash account ownership? | **Per-restaurant accounts** | Each restaurant holds its own Drive credentials; billing routes restaurant → DoorDash directly. Credentials live in Supabase Vault, keyed by `restaurant_id`. |

---

## Current State — What DialTone Already Has

The delivery groundwork already in the repo (no work needed beyond wiring):

- **`fulfillment_type` enum already includes `delivery`** — alongside `pickup` / `dine_in`
  (`developer/dialtone-schema.sql`; per-item `delivery_eligible` flag from
  `supabase/migrations/0034_fulfillment_dine_in.sql`).
- **`orders` already carries delivery-address columns** — `delivery_address_line1`,
  `delivery_address_line2`, `delivery_city`, `delivery_state`, `delivery_postal_code`,
  `delivery_instructions`, plus a CHECK requiring an address for `delivery` orders.
- **`orders.delivery_fee_cents` exists**, and the three order-creation RPCs
  (`finalize_voice_order`, `finalize_cash_order`, `create_pending_card_order`) already accept
  `p_fulfillment`, `p_delivery_fee_cents`, and `p_delivery_address` — wired but unused.
- **`locations` has delivery settings** — `delivery_enabled`, `delivery_radius_miles`,
  `delivery_fee_cents`, `delivery_minimum_cents`.
- **Kitchen app already renders delivery orders** — 🚚 icon, "Delivery" label,
  "VERIFY ID AT DELIVERY" alcohol handoff (`apps/kitchen/src/app.tsx`).
- **Vendor-client + webhook patterns to copy** — `_shared/stripe.ts` / `_shared/telnyx.ts`
  (mock-mode fallback) and the `stripe_webhook` Edge Function are near-perfect templates.

What is **not** there:

- No DoorDash config (`doordash_enabled`, store mapping) or credential storage.
- Voice path is pickup-only by design — `vapi_finalize_order` hardcodes `delivery_address: {}`,
  and the Vapi prompt instructs the agent to decline delivery (issue #147).
- No Dasher-lifecycle tracking table.

---

## DoorDash Drive — What the API Requires

- **Auth:** JWT, `HS256`, header `"dd-ver": "DD-JWT-V1"`, claims `aud`/`iss`/`kid`/`exp`/`iat`,
  ~5-minute token expiry. Three credential components: `developer_id`, `key_id`,
  `signing_secret` (base64 HMAC key). Signable with Web Crypto — no new dependency.
- **Base URL:** `https://openapi.doordash.com/drive/v2/`.
- **Happy path:** `Create Quote` → `Accept Quote` (**must accept within 5 minutes**) →
  delivery created. Required fields map onto DialTone data: `external_delivery_id`,
  pickup/dropoff addresses, dropoff contact name + phone, `pickup_time`/`dropoff_time` (UTC
  ISO-8601); recommended `order_value`, `tip`, `items`.
- **Webhooks:** delivery-status events (`dasher_confirmed` → `dasher_picked_up` →
  `dasher_dropped_off`). HTTPS endpoint registered in the DoorDash Developer Portal, secured
  with **Basic Auth or OAuth** (note: *not* an HMAC signature like Stripe). Each event sent up
  to 3× → handler must be idempotent.
- **Multi-tenant:** the Business & Store API registers each restaurant as a
  `pickup_external_store_id`.
- **Pricing:** Drive classic is ~flat **$7/delivery + tip**, billed to the restaurant
  **monthly via ACH** — outside Stripe.
- **Production access is restricted** — sandbox + delivery simulator are open, but production
  requires a request form **and a demo**, with no committed timeline. With per-restaurant
  accounts (decision 3), *each restaurant* clears this gate individually.

References: <https://developer.doordash.com/en-US/api/drive/> ·
<https://developer.doordash.com/en-US/docs/drive/how_to/build_for_restaurants/> ·
<https://developer.doordash.com/en-US/docs/drive/how_to/webhooks/>

---

## End-to-End Flow

**During the call (voice delivery — reverses #147):**

1. Agent asks pickup or delivery.
2. On delivery, agent captures the dropoff address (street, unit, ZIP) with explicit
   read-back confirmation.
3. Agent calls the new `quote_delivery` tool → `doordash_quote` Edge Function → DoorDash
   Create Quote with that restaurant's credentials → `{ serviceable, fee_cents, eta }`.
4. Not serviceable (out of radius) → agent offers pickup instead.
5. Serviceable → agent gives the caller an approximate fee + ETA, continues the order.
6. `finalize_voice_order` writes `fulfillment='delivery'` + the captured address. The
   call-time quote is a serviceability check only; it is allowed to expire.

**On the payment page (`/p/<code>` — live quote):**

7. Page load calls `doordash_quote` again → fresh fee → added as a Stripe Checkout line item
   (subtotal + tax + **delivery fee** + tip).
8. Customer pays.

**Stripe webhook (`pending_payment → paid`):**

9. `stripe_webhook` accepts the quote → DoorDash delivery created with
   `pickup_time = now + restaurant prep estimate`. Persists `external_delivery_id`,
   `tracking_url`, `support_reference` on a new `deliveries` row.

**DoorDash webhook:**

10. `doordash_webhook` ingests `dasher_confirmed` → … → `dasher_dropped_off`, updates the
    `deliveries` row, SMSes the customer a tracking link, and flips the order to `completed`
    on drop-off.

---

## Key Risks

1. **Voice address capture + #147 reversal.** Capturing a delivery address by speech is the
   most error-prone part; DoorDash's Create Quote validates it, which helps. The Vapi prompt
   grows a new fulfillment-selection + address-capture flow — expanding one prompt step can
   regress adjacent rules, so budget 3+ live calls to validate, with naturalness as a defect
   bar.
2. **Quote-expiry race.** Quotes expire in 5 minutes; the binding Accept happens at the Stripe
   webhook, after the customer's time on the Checkout screen. Usually <2 min — fine.
   Occasionally >5 min → the page quote is dead, we re-quote at webhook time, and the actual
   fee differs from what the customer paid. **The restaurant absorbs that delta** (a paid
   customer cannot be re-charged); add an alert above a configurable threshold. This residual
   edge case is inherent to async payment — accept it, do not try to design it away.
3. **Per-restaurant production access — the real go-live blocker.** Every restaurant clears
   DoorDash's production request + demo individually. This is operational, off the code
   critical path, but slow — file the request per restaurant early. Engineering is unblocked:
   the entire build proceeds against DoorDash's sandbox + delivery simulator.

---

## Roadmap Progress

Phase tracking convention:
- `[x]` complete
- `[ ]` not started / in progress

| Phase | Description | Status | Notes | Steps |
|-------|-------------|--------|-------|-------|
| P1 | Schema & credentials | [ ]&nbsp;Not&nbsp;started | Planned migration in `developer/planned-migrations/` until M14 starts | - [ ] New `deliveries` table: `order_id` FK, `external_delivery_id` UNIQUE, `support_reference`, `tracking_url`, `dasher_status`, `quoted_fee_cents`, `accepted_fee_cents`, lifecycle timestamps.<br>- [ ] `restaurants`: `doordash_enabled` boolean, `doordash_external_business_id`.<br>- [ ] `locations`: `doordash_external_store_id`, `avg_prep_minutes` (feeds `pickup_time`).<br>- [ ] Per-restaurant DoorDash credentials (`developer_id` / `key_id` / `signing_secret`) stored in Supabase Vault keyed by `restaurant_id` — never plaintext columns.<br>- [ ] Regenerate DB types (`pnpm supabase gen types`). |
| P2 | Shared DoorDash client | [ ]&nbsp;Not&nbsp;started | Mirrors `_shared/stripe.ts` mock-mode pattern | - [ ] `packages/shared/src/delivery/doordash.ts`: JWT signer (HS256 via Web Crypto), `createQuote`, `acceptQuote`, `getDelivery`, `cancelDelivery`.<br>- [ ] Deterministic mock mode gated by `DOORDASH_MOCK_MODE` (mock when credentials unset).<br>- [ ] Unit tests for JWT claim shape + mock-mode determinism. |
| P3 | Outbound — quote & accept | [ ]&nbsp;Not&nbsp;started | Depends on P1 + P2 | - [ ] `doordash_quote` Edge Function — creates a quote, per-restaurant creds from Vault, returns `{ serviceable, fee_cents, eta }`. CORS preflight (browser-callable from the payment page).<br>- [ ] `stripe_webhook` change: on `paid` + `fulfillment='delivery'` → Accept Quote / Create Delivery with `pickup_time = now + avg_prep_minutes`; persist the `deliveries` row.<br>- [ ] Re-quote fallback when the payment-page quote has expired; alert when fee delta exceeds threshold. |
| P4 | Inbound — webhook | [ ]&nbsp;Not&nbsp;started | Depends on P1 + P2 | - [ ] `doordash_webhook` Edge Function — deploy `--no-verify-jwt`, validate Basic Auth, idempotent on event id, resolve tenant via `external_delivery_id`.<br>- [ ] Map `dasher_*` events → `deliveries` row + `orders.status`; `completed` on `dasher_dropped_off`.<br>- [ ] New `sms_purpose` values (`dasher_assigned`, `out_for_delivery`); reuse `dispatchSms`.<br>- [ ] Register the webhook endpoint per restaurant in the DoorDash Developer Portal. |
| P5 | Voice delivery flow | [ ]&nbsp;Not&nbsp;started | Reverses issue #147; depends on P3 | - [ ] Vapi prompt: fulfillment selection (pickup vs delivery) + address capture with read-back confirmation.<br>- [ ] New `quote_delivery` tool + schema in `tools.ts`; `selectTools()` gates on `doordash_enabled`.<br>- [ ] `vapi_call_start` dispatcher routes `quote_delivery`.<br>- [ ] `vapi_finalize_order`: stop hardcoding `delivery_address: {}`; pass captured address + quoted fee.<br>- [ ] 3+ live calls to validate naturalness of the delivery branch. |
| P6 | Payment page + Stripe fee | [ ]&nbsp;Not&nbsp;started | Decision 2; depends on P3 | - [ ] `/p/<code>` page fetches a live quote on load via `doordash_quote`; display the delivery fee.<br>- [ ] Add the delivery fee as a Stripe Checkout line item.<br>- [ ] Surface the quote-expiry / fee-variance behavior in admin order detail. |
| P7 | Kitchen & admin UI | [ ]&nbsp;Not&nbsp;started | Delivery rendering already exists in kitchen | - [ ] Kitchen card: Dasher status + tracking URL.<br>- [ ] Admin DoorDash settings page — enable toggle, credential entry, store mapping.<br>- [ ] Admin order detail: delivery status + Dasher lifecycle. |
| P8 | Testing & launch | [ ]&nbsp;Not&nbsp;started | Sandbox build unblocks all engineering | - [ ] Build + verify against the DoorDash sandbox + delivery simulator.<br>- [ ] Integration tests: quote / accept / webhook in mock mode.<br>- [ ] File DoorDash production-access request + demo — per restaurant.<br>- [ ] Live smoke: voice delivery order → payment → Dasher dispatch → drop-off. |

---

## Open Items

Resolved by the May 21 decisions: voice delivery (1), live payment-page quote (2),
per-restaurant accounts (3).

Still open — to settle before P1:

- **Fee-variance alert threshold** — the cents/percent delta above which a quote-expiry
  re-quote raises an admin alert.
- **`pickup_time` source** — confirm `locations.avg_prep_minutes` as the prep estimate vs.
  deriving from kitchen history or reusing `target_serve_time` machinery.
- **Manual-order delivery** — whether admin manual orders also gain DoorDash delivery, or
  voice + payment-page only for v1.
- **Webhook auth secret** — one shared Basic Auth credential across all restaurants vs. a
  per-restaurant secret resolved after tenant identification.

---

## Source Of Truth

- This plan: `developer/doordash-drive-plan.md`
- Data model: `developer/dialtone-schema.sql`
- Voice agent behavior + tool contracts: `developer/dialtone-vapi-prompt.md`
- Project status and milestones: `docs/project-status.md`
- DoorDash Drive API: <https://developer.doordash.com/en-US/api/drive/>
