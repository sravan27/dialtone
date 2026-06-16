# DialTone Transaction Pricing

> Implementation reference for the platform's pricing model — the source of
> truth for what the **code** charges and how. The customer-facing pricing
> page lives in the sibling `dialtone_menu` repo; keep this doc in sync
> with that page whenever rates or tiers change.

**Last revised:** June 16, 2026

---

## Plan tiers

| Tier | Monthly | DialTone txn fee\* | Tap to Pay | Best for |
| --- | --- | --- | --- | --- |
| **Pilot** (14-day trial) | $0 | 4% | — | Design-partner restaurants helping shape v1 |
| **Starter** | $99 | 3% | — | Independent restaurants that want to stop missing phone orders |
| **Pro** *(most common)* | $279 | 2% | ✅ | Restaurants doing real volume — phone, walk-ups, dine-in |
| **Enterprise** | custom | custom (volume) | ✅ | Multi-location groups, franchises, POS-integrated restaurants |

\* on agent-handled card orders only; see [Scoping](#scoping--what-gets-charged-what-doesnt) below.

Per-tier feature gating (reservations, returning-caller recognition, Tap to Pay, multi-location, SSO, etc.) is implemented by a `tierIncludes(tier, feature)` helper — see [#303](https://github.com/ByteStreams-AI/dialtone/issues/303).

---

## Scoping — what gets charged, what doesn't

DialTone's transaction fee applies **iff `orders.source = 'voice'` AND the order is paid by card.**

| Order source | Paid by card | Paid cash | Cancelled / no-show |
| --- | --- | --- | --- |
| `voice` (agent-handled) | **tier %** | $0 | $0 |
| `manual` (walk-up entry) | $0 | $0 | $0 |
| `terminal` (POS walk-in) | $0 | — | $0 |
| `web` | $0 | — | $0 |

DialTone monetizes the agent's work. A restaurant's own walk-up business carries no DialTone transaction fee — even when collected via Tap to Pay on the POS app. Cash and no-show orders generate no card charge, so there is no `application_fee_amount` to attach. Stripe's processing fee rides independently of DialTone's fee.

---

## Fee formula

```ts
const dialtoneFeeCents =
  order.source === 'voice'
    ? Math.round(order.post_discount_food_subtotal_cents * restaurant.transaction_fee_bps / 10000)
    : 0;
```

- **Base:** post-discount food subtotal (pre-tax, pre-tip, pre-delivery-fee). The discount is order-level: `orders.subtotal_cents - orders.discount_cents`. When `orders.food_subtotal_cents` lands in #304, the fee base remains post-discount food subtotal, not original menu subtotal.
- **Rate:** `restaurants.transaction_fee_bps` integer basis points. Tier defaults: pilot 400, starter 300, pro 200, enterprise custom.
- **Rounding:** `Math.round()` — mirrors the `tax_rate_bps` convention in [dialtone-schema-notes.md](dialtone-schema-notes.md) and the Stripe integer-cents rule in [AGENTS.md](../AGENTS.md).
- **Computation site:** the Edge Function building the Stripe charge (`create_payment_session` for SMS-link Checkout, `pos_create_payment` for Tap to Pay). Never client-side, and the LLM never does the arithmetic.

---

## Architecture — how it's collected

DialTone's fee is collected as `application_fee_amount` on a **Stripe Connect Direct Charge**. The charge is created on the restaurant's connected account; the restaurant's Stripe processing fee is deducted from their own balance; DialTone's fee is transferred from the connected account to DialTone's platform account.

This makes the restaurant the merchant of record — they own the customer relationship and the funds. DialTone never custodies money and is not a money transmitter.

> **Connect is a hard prerequisite for monetization.** Without a populated `restaurants.stripe_account_id` per restaurant, no DialTone fee can be collected on any payment path — see [#302](https://github.com/ByteStreams-AI/dialtone/issues/302). The SMS-link Checkout path (the dominant payment path for voice orders today) must migrate to Connect Direct Charge before the pricing model can ship — see [#304](https://github.com/ByteStreams-AI/dialtone/issues/304).

---

## Cost passthrough

Two non-DialTone costs the restaurant bears at cost (no markup), surfaced on their Billing dashboard:

- **Call costs** — Telnyx (phone service) + Vapi (AI voice processing). Typically $30–80/month for an active restaurant. Captured at the per-call level; aggregated for billing.
- **Stripe processing fees** — standard Stripe rates per Connect Direct Charge default. Online cards via Checkout: ~2.9% + $0.30. Tap to Pay (in-person contactless): 2.7% + $0.15. Variance for card type / region applies. Visible on the restaurant's Stripe dashboard.

---

## Schema

| Column | Status | Purpose |
| --- | --- | --- |
| `restaurants.plan_tier` enum | NEW — [#303](https://github.com/ByteStreams-AI/dialtone/issues/303) | Drives SaaS billing tier + feature gates |
| `restaurants.transaction_fee_bps` int | NEW — [#303](https://github.com/ByteStreams-AI/dialtone/issues/303) | Direct input to the fee formula |
| `orders.food_subtotal_cents` int | NEW — [#304](https://github.com/ByteStreams-AI/dialtone/issues/304) | Canonical fee base |
| `restaurants.stripe_account_id` | EXISTS ([dialtone-schema.sql:95](dialtone-schema.sql#L95)) — populated by [#302](https://github.com/ByteStreams-AI/dialtone/issues/302) | Connect Direct Charge target |
| `restaurants.tap_to_pay_enabled` | NEW — [tap-to-pay-plan.md](tap-to-pay-plan.md), [#286](https://github.com/ByteStreams-AI/dialtone/issues/286) | Tap to Pay opt-in; flip gated on `plan_tier IN ('pro','enterprise')` |

---

## Tap to Pay × pricing

Tap to Pay is a **Pro / Enterprise feature**. The opt-in toggle (`restaurants.tap_to_pay_enabled`) is gated on `plan_tier IN ('pro','enterprise')` both in the admin UI and at the `pos_connection_token` Edge Function (server-side guard).

When a Tap to Pay charge is created via `pos_create_payment`, the scoping rule is:

- `source='terminal'` (all cases: fresh walk-in or voice-order paid in-person) → **flat 1.5% (150 bps) DialTone `application_fee_amount`**
- The 1.5% base is the post-discount food subtotal. Until `orders.food_subtotal_cents` lands, `pos_create_payment` computes that as `orders.subtotal_cents - orders.discount_cents`.

**Rationale:** Monthly subscription raised to fund constant transaction rate. Restaurants prefer predictable month + flat per-order fee. The flat 1.5% applies equally whether a staff member enters the order fresh (walk-in) or accepts a voice-order customer paying in-person. This eliminates tier variation and simplifies operations.

All other sources unchanged: `source='voice'` and `source='manual'` via the SMS-link or admin paths continue to apply their tiered fee % per `plan_tier`.

See [tap-to-pay-plan.md](tap-to-pay-plan.md) and tracker [#281](https://github.com/ByteStreams-AI/dialtone/issues/281).

---

## Related issues

- [#302](https://github.com/ByteStreams-AI/dialtone/issues/302) — Stripe Connect onboarding (foundational prerequisite)
- [#303](https://github.com/ByteStreams-AI/dialtone/issues/303) — Platform pricing schema + tier configurator
- [#304](https://github.com/ByteStreams-AI/dialtone/issues/304) — SMS-link Checkout → Connect Direct Charge migration with tiered fee
- [#281](https://github.com/ByteStreams-AI/dialtone/issues/281) — Tap to Pay master tracker (gated on #302 + #303)
