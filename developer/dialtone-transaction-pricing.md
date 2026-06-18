# DialTone Transaction Pricing

> Implementation reference for the platform's pricing model — the source of
> truth for what the **code** charges and how. The customer-facing pricing
> page lives in the sibling `dialtone_menu` repo; keep this doc in sync
> with that page whenever rates or tiers change.

**Last revised:** June 18, 2026

---

## ⚠️ Status — implemented vs planned (read this first)

This document covers both the **live** fee model and a **planned** tiered SaaS model. **Most of the tiered pricing below is designed but not yet implemented** — read the markers, and do not assume the planned columns exist.

### Implemented today

- **`restaurants.tier`** (migration `0063`, [#455](https://github.com/ByteStreams-AI/dialtone/issues/455)) — drives per-restaurant **feature entitlements** (the `tierIncludes`-style gating). It does **not** currently feed any transaction-fee rate.
- **`restaurants.tap_to_pay_enabled`** (migration `0054`) — Tap-to-Pay opt-in. Gated **off** in prod (no live Tap-to-Pay charges yet).
- **The only platform transaction fee in code:** a **flat 1.5% (150 bps)** DialTone `application_fee_amount` on **Tap-to-Pay** charges, computed in `pos_create_payment` on the post-discount food subtotal (`orders.subtotal_cents - orders.discount_cents`). Because Tap-to-Pay is gated off in prod, this isn't charging real money yet — but the code path is the **flat 1.5%**, not a tiered rate.

### Planned / NOT implemented — do not assume these exist

- **`restaurants.plan_tier`** and **`restaurants.transaction_fee_bps`** — [#303](https://github.com/ByteStreams-AI/dialtone/issues/303). **Neither column exists.** `restaurants.tier` is the real column; there is no separate `plan_tier`, and no `transaction_fee_bps`.
- The **tiered transaction fee** (4% / 3% / 2% by plan) on agent-handled card orders — #303 / [#304](https://github.com/ByteStreams-AI/dialtone/issues/304).
- **`orders.food_subtotal_cents`** — #304.
- The **SMS-link Checkout → Connect Direct Charge** migration the tiered voice fee depends on — #304. Today the SMS-link path is a plain Stripe Checkout Session (not a Connect Direct Charge), so **no DialTone fee is collected on voice/SMS card orders** at all.

**Net today:** the only per-transaction money DialTone is wired to take is the **flat 1.5% on Tap-to-Pay** (and that's gated off in prod). The tiered SaaS model below is the intended future, tracked in #303/#304.

---

## Plan tiers — PLANNED (#303), not implemented

> The table below is the **designed** tier model. The fee column does **not** drive any code today (there is no `transaction_fee_bps`); feature gating is driven by `restaurants.tier` + the #455 entitlements system, not by these per-tier fee percentages.

| Tier | Monthly | DialTone txn fee\* | Tap to Pay | Best for |
| --- | --- | --- | --- | --- |
| **Pilot** (14-day trial) | $0 | 4% | — | Design-partner restaurants helping shape v1 |
| **Starter** | $99 | 3% | — | Independent restaurants that want to stop missing phone orders |
| **Pro** *(most common)* | $279 | 2% | ✅ | Restaurants doing real volume — phone, walk-ups, dine-in |
| **Enterprise** | custom | custom (volume) | ✅ | Multi-location groups, franchises, POS-integrated restaurants |

\* **PLANNED** — on agent-handled card orders only; see the **Scoping** section below. **Not charged today.**

Per-tier feature gating (reservations, returning-caller recognition, Tap to Pay, multi-location, SSO, etc.) ships today via `restaurants.tier` + the #455 entitlements helper — *not* via the per-tier fee percentages above.

---

## Scoping — what would get charged (PLANNED, #303/#304)

> Describes the **planned** tiered voice fee. **Not implemented** — no fee is charged on voice/SMS orders today (the SMS-link path is a plain Checkout Session). The one **live** exception is the flat 1.5% on Tap-to-Pay — see the **Tap to Pay × pricing** section.

The planned DialTone transaction fee applies **iff `orders.source = 'voice'` AND the order is paid by card.**

| Order source | Paid by card | Paid cash | Cancelled / no-show |
| --- | --- | --- | --- |
| `voice` (agent-handled) | **tier %** *(planned)* | $0 | $0 |
| `manual` (walk-up entry) | $0 | $0 | $0 |
| `terminal` (POS walk-in) | **flat 1.5%** *(live, Tap-to-Pay)* | — | $0 |
| `web` | $0 | — | $0 |

DialTone monetizes the agent's work. A restaurant's own walk-up business carries no tiered DialTone fee. Cash and no-show orders generate no card charge, so there is no `application_fee_amount` to attach. Stripe's processing fee rides independently of DialTone's fee.

---

## Fee formula — PLANNED (#303/#304)

> ⚠️ The formula below references `restaurants.transaction_fee_bps`, which **does not exist**. This is the planned voice/SMS fee, not live code. The only implemented fee is the flat 1.5% in `pos_create_payment` (see Tap to Pay × pricing).

```ts
// PLANNED (#303/#304) — transaction_fee_bps is not a column today.
const dialtoneFeeCents =
  order.source === 'voice'
    ? Math.round(order.post_discount_food_subtotal_cents * restaurant.transaction_fee_bps / 10000)
    : 0;
```

- **Base:** post-discount food subtotal (pre-tax, pre-tip, pre-delivery-fee) — `orders.subtotal_cents - orders.discount_cents`. When `orders.food_subtotal_cents` lands in #304, the fee base remains post-discount food subtotal, not original menu subtotal.
- **Rate:** *(planned)* `restaurants.transaction_fee_bps` — **does not exist yet** (#303). Tier defaults would be pilot 400, starter 300, pro 200, enterprise custom.
- **Rounding:** `Math.round()` — mirrors the `tax_rate_bps` convention in [dialtone-schema-notes.md](dialtone-schema-notes.md) and the Stripe integer-cents rule in [AGENTS.md](../AGENTS.md).
- **Computation site:** the Edge Function building the Stripe charge (`create_payment_session` for SMS-link Checkout — *planned*; `pos_create_payment` for Tap to Pay — *live*). Never client-side, and the LLM never does the arithmetic.

---

## Architecture — how it's collected

DialTone's fee is collected as `application_fee_amount` on a **Stripe Connect Direct Charge**, created on the restaurant's connected account; the restaurant's Stripe processing fee is deducted from their own balance; DialTone's fee transfers from the connected account to DialTone's platform account. The restaurant is the merchant of record — they own the customer relationship and the funds; DialTone never custodies money.

- **Tap to Pay (`pos_create_payment`)** — already a Connect Direct Charge with the flat-1.5% `application_fee_amount`. ✅ implemented.
- **SMS-link voice/card (`create_payment_session`)** — still a plain Checkout Session today, **not** a Connect Direct Charge, so it collects **no** DialTone fee. The tiered voice fee can't ship until this migrates to Direct Charge — see #304.

> **Connect is a hard prerequisite for monetization.** Without a populated `restaurants.stripe_account_id`, no DialTone fee can be collected — see [#302](https://github.com/ByteStreams-AI/dialtone/issues/302).

---

## Cost passthrough

Two non-DialTone costs the restaurant bears at cost (no markup), surfaced on their Billing dashboard:

- **Call costs** — Telnyx (phone service) + Vapi (AI voice processing). Typically $30–80/month for an active restaurant. Captured per-call; aggregated for billing.
- **Stripe processing fees** — standard Stripe rates per Connect Direct Charge default. Online cards via Checkout: ~2.9% + $0.30. Tap to Pay (in-person contactless): 2.7% + $0.15. Variance for card type / region applies. Visible on the restaurant's Stripe dashboard.

---

## Tap to Pay × pricing — flat 1.5% is LIVE in code (gated off in prod)

This is the one part with **implemented** fee logic.

- `pos_create_payment` attaches a **flat 1.5% (150 bps)** DialTone `application_fee_amount`, base = post-discount food subtotal (`orders.subtotal_cents - orders.discount_cents`, until `orders.food_subtotal_cents` lands in #304). ✅ implemented.
- **Gating today:** the opt-in `restaurants.tap_to_pay_enabled` (migration `0054`) + the #455 entitlements on `restaurants.tier`. Earlier wording in this doc referenced `plan_tier IN ('pro','enterprise')` — that's **planned** (`plan_tier` doesn't exist); the real gate is `tap_to_pay_enabled` + tier entitlements.
- The flat 1.5% replaces tier variation for in-person charges (a predictable per-order fee), and applies whether a staff member enters a fresh walk-in or accepts a voice-order customer paying in person.

The "all other sources apply their tiered fee % per tier" behavior is **planned** (#303/#304), not live.

See [tap-to-pay-plan.md](tap-to-pay-plan.md) / [tap-to-pay-status.md](tap-to-pay-status.md) and tracker [#281](https://github.com/ByteStreams-AI/dialtone/issues/281).

---

## Schema — current vs planned

| Column | Status | Purpose |
| --- | --- | --- |
| `restaurants.tier` enum | **EXISTS** — migration `0063` (#455) | Feature entitlements (`tierIncludes`); does NOT feed a fee rate today |
| `restaurants.tap_to_pay_enabled` | **EXISTS** — migration `0054` | Tap-to-Pay opt-in (gated off in prod) |
| `restaurants.stripe_account_id` | **EXISTS** — `0001` ([schema](dialtone-schema.sql#L95)); populated by #302 | Connect Direct Charge target |
| `restaurants.plan_tier` enum | **PLANNED — not a column** ([#303](https://github.com/ByteStreams-AI/dialtone/issues/303)) | Would drive SaaS billing tier; in practice superseded by `restaurants.tier` |
| `restaurants.transaction_fee_bps` int | **PLANNED — not a column** ([#303](https://github.com/ByteStreams-AI/dialtone/issues/303)) | Would be the tiered fee rate |
| `orders.food_subtotal_cents` int | **PLANNED** ([#304](https://github.com/ByteStreams-AI/dialtone/issues/304)) | Canonical fee base |

---

## Related issues

- [#455](https://github.com/ByteStreams-AI/dialtone/issues/455) — entitlements foundation (the `restaurants.tier` that actually shipped, migration `0063`)
- [#302](https://github.com/ByteStreams-AI/dialtone/issues/302) — Stripe Connect onboarding (foundational prerequisite)
- [#303](https://github.com/ByteStreams-AI/dialtone/issues/303) — Platform pricing schema + tier configurator (`plan_tier` / `transaction_fee_bps` — **not yet built**)
- [#304](https://github.com/ByteStreams-AI/dialtone/issues/304) — SMS-link Checkout → Connect Direct Charge migration with tiered fee (**not yet built**)
- [#496](https://github.com/ByteStreams-AI/dialtone/issues/496) — transaction ledger (records the fee *actually applied* — the flat 1.5% today; see its §5/§6)
- [#281](https://github.com/ByteStreams-AI/dialtone/issues/281) — Tap to Pay master tracker
