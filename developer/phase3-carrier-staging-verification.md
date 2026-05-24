# Phase 3 Carrier Delivery — Staging Verification

Manual test cases for verifying Phase 3 (DoorDash Drive integration) on the staging cloud stack before cutting a prod release.

**Target environment:**
- Admin: https://admin-staging.dialtone.menu
- Supabase project: `mxhyvvgjtqllohpvrwon` (staging)
- DoorDash sandbox: developer.doordash.com (sandbox credentials from Phase 1)
- Stripe: test mode keys on the staging Connect platform

**Prerequisites checked before starting:**

```bash
# 1. Migration 0036 applied to staging
pnpm supabase migration list --linked --project-ref mxhyvvgjtqllohpvrwon
# Confirm: 0036_carrier_deliveries marked applied (third column should show a timestamp)

# 2. All four DoorDash secrets present in staging Supabase Dashboard
#    → Edge Functions → Secrets:
#    - DOORDASH_DEVELOPER_ID
#    - DOORDASH_KEY_ID
#    - DOORDASH_SIGNING_SECRET
#    - DOORDASH_WEBHOOK_AUTHORIZATION

# 3. DoorDash sandbox webhook URL registered (per Phase 1 #308 closeout):
#    https://mxhyvvgjtqllohpvrwon.supabase.co/functions/v1/carrier_webhook
#    Auth type: Basic; token matches DOORDASH_WEBHOOK_AUTHORIZATION

# 4. Optional: set DOORDASH_MOCK_MODE=never on staging to harden auth.
#    Without it, the webhook accepts unauthenticated requests in mock mode.
```

---

## A. Edge Function backend — curl smoke

`STAGING_FN=https://mxhyvvgjtqllohpvrwon.supabase.co/functions/v1`

### A1. carrier_quote_for_order — order not found

```bash
curl -s -X POST "$STAGING_FN/carrier_quote_for_order" \
  -H 'content-type: application/json' \
  -d '{"order_id":"ffffffff-ffff-4fff-8fff-ffffffffffff"}' | jq
```

Expect: HTTP 404, `{"status":"not_found", "message":"Order ... not found"}`.

### A2. carrier_quote_for_order — pickup order (rejection)

Seed-create a pickup order in admin (Manual Order page, fulfillment=Pickup), copy its `order_id` from the orders list. Then:

```bash
curl -s -X POST "$STAGING_FN/carrier_quote_for_order" \
  -H 'content-type: application/json' \
  -d '{"order_id":"<pickup-order-id>"}' | jq
```

Expect: HTTP 422, `{"status":"validation_error", "error":"fulfillment_not_delivery"}`.

### A3. carrier_quote_for_order — happy path

Seed-create a **delivery** order in admin with delivery address inside the Sui's Sushi service radius. Copy the `order_id`. Then:

```bash
curl -s -X POST "$STAGING_FN/carrier_quote_for_order" \
  -H 'content-type: application/json' \
  -d '{"order_id":"<delivery-order-id>"}' | jq
```

Expect:
- HTTP 200, `mode: "live"` (not "mock" — real DoorDash sandbox)
- `delivery.status: "quote"`
- `delivery.actual_fee_cents` is a non-zero positive integer
- `delivery.marked_up_fee_cents` is `round(actual * 1.10)` ± rounding
- `delivery.external_delivery_id` matches the order_id

Verify state in DB (Supabase Studio SQL editor or psql):

```sql
select status, actual_fee_cents, marked_up_fee_cents, external_delivery_id
from carrier_deliveries
where order_id = '<delivery-order-id>';
-- one row, status='quote', fees populated

select delivery_fee_cents
from orders
where id = '<delivery-order-id>';
-- equals marked_up_fee_cents from the row above
```

### A4. carrier_quote_for_order — idempotency

Re-run the same curl from A3. Expect: HTTP 200, `mode: "replay"`, same `delivery.id` as the first call. Verify only one `carrier_deliveries` row exists for the order.

### A5. carrier_webhook — auth gate

If `DOORDASH_MOCK_MODE=never` is set on staging:

```bash
# No Authorization header → 401
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$STAGING_FN/carrier_webhook" \
  -H 'content-type: application/json' \
  -d '{"event_name":"DASHER_CONFIRMED","external_delivery_id":"x","updated_at":"2026-05-24T00:00:00Z"}'
```

Expect: `401`. If you get `200`, `DOORDASH_MOCK_MODE` is not set to `never` — fix that before going to prod.

### A6. carrier_webhook — happy event (simulated)

```bash
# Use the real DOORDASH_WEBHOOK_AUTHORIZATION token from Supabase secrets
TOKEN="<token-from-supabase-dashboard>"
curl -s -X POST "$STAGING_FN/carrier_webhook" \
  -H "Authorization: $TOKEN" \
  -H 'content-type: application/json' \
  -d "{
    \"event_name\":\"DASHER_PICKED_UP\",
    \"external_delivery_id\":\"<delivery-order-id-from-A3>\",
    \"updated_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",
    \"delivery_status\":\"DASHER_PICKED_UP\",
    \"dasher_name\":\"Test Dasher\",
    \"tracking_url\":\"https://doordash.com/track/test\"
  }"
```

Expect: HTTP 200, `{"status":"ok"}`.

Verify in DB:

```sql
select status, dasher_name, tracking_url
from carrier_deliveries
where order_id = '<delivery-order-id>';
-- status='DASHER_PICKED_UP', dasher_name='Test Dasher', tracking_url populated

select count(*) from carrier_webhook_events
where external_delivery_id = '<delivery-order-id>';
-- one row per distinct event_at sent
```

---

## B. Customer-facing end-to-end (browser)

### B1. Receipt page renders carrier quote on load

1. From admin, create a **delivery** order (Manual Order page).
2. Capture the `payment_short_code` 
```sql
insert into order_items (order_id, restaurant_id, name, base_price_cents, quantity, line_total_cents, sort_order)
select id, '8221b632-6f69-443d-b972-57a7a9f551d1', 'Test item', 1500, 1, 1500, 0
from new_order
returning order_id;


select delivery_fee_cents, total_cents, payment_short_code
from orders
where id = '3b1d309e-a69e-4d13-aadb-c181e52d305f';
```
3. Open `https://admin-staging.dialtone.menu/p/<short_code>` in a browser.
4. Watch the network tab: there should be a POST to `carrier_quote_for_order` within ~1s of page load.
5. Page should render with:
   - Item list
   - "Add a tip?" picker (restaurant tip)
   - **"Tip your driver?" picker** (new — only visible because carrier quote returned successfully)
   - Totals row showing **the marked-up DoorDash fee** as "Delivery fee", not the static `locations.delivery_fee_cents` placeholder

### B2. Both tip pickers gate the Continue button

- Without picking either tip → Continue button is disabled.
- Pick a restaurant tip, leave driver tip unpicked → Continue still disabled.
- Pick both → Continue enabled.

### B3. Submit → Stripe Checkout shows separate tip line items

1. Pick `18%` for restaurant tip and `15%` for driver tip.
2. Click Continue to Pay.
3. Stripe Embedded Checkout mounts. Line items should show:
   - Food items (one per `order_items` row)
   - Tax (if > 0)
   - Delivery fee (marked-up)
   - **Tip** (restaurant tip)
   - **Driver tip** (new)
4. Total should equal subtotal + tax + delivery_fee + restaurant_tip + driver_tip.

### B4. Pay with test card

Pay with `4242 4242 4242 4242` (any future date, any CVC, any zip).

Expected:
- Stripe redirects to `/orders/<order_id>/paid?session_id=...`
- Order status flips to `paid` (admin orders page)
- `carrier_deliveries.status` flips from `quote` → `accepted` (real DoorDash sandbox accept call fires)
- `orders.tip_cents` + `orders.carrier_tip_cents` populated
- `orders.total_cents` includes both tips

Verify in DB:

```sql
select status, tip_cents, carrier_tip_cents, total_cents
from orders
where id = '<order-id>';

select status, actual_fee_cents, marked_up_fee_cents, tip_cents
from carrier_deliveries
where order_id = '<order-id>';
```

### B5. DoorDash sandbox simulator → customer SMS

1. Open the DoorDash Developer Portal → Delivery Simulator.
2. Find the just-accepted delivery (search by `external_delivery_id`).
3. Advance through the lifecycle:
   - `Dasher confirmed` → no SMS expected (not in notify-trigger set)
   - `Dasher arrived at pickup` → no SMS expected
   - **`Delivery picked up`** → SMS fires: `"Sui's Sushi: your order is on the way!"`
   - `Dasher arrived at dropoff` → no SMS expected
   - **`Delivered`** → SMS fires: `"Sui's Sushi: your order has been delivered. Enjoy!"`

If staging has real Telnyx creds, the SMS arrives at the customer phone you supplied. If Telnyx is in mock mode, check the Edge Function logs for the SMS body.

Verify in DB:

```sql
select body, purpose, created_at
from sms_messages
where order_id = '<order-id>'
order by created_at;
-- Expect: payment_link (initial SMS), then 2 'other' rows for the two carrier SMSes
```

### B6. Duplicate webhook does NOT double-fire SMS

In the DoorDash simulator, advance from `Picked up` again (the simulator may let you trigger the same state twice). Verify only ONE "on the way" SMS exists in `sms_messages`.

---

## C. Admin order-detail panel

1. Go to admin orders page.
2. Select the delivery order from B.
3. Verify the right-side detail panel shows the **"Delivery via DoorDash"** section between Totals and Details, with:
   - Provider label: "Delivery via DoorDash"
   - Status badge: human-readable ("Picked up" not "DASHER_PICKED_UP")
   - Dasher name + phone (tel: link)
   - Pickup ETA / Dropoff ETA (formatted timestamps)
   - Tracking → "Open" link
   - Carrier fee (raw) and "Charged to customer" (marked-up) rows
4. Totals row should include a "Driver tip" line.

---

## D. Edge cases / negative

### D1. Pickup order — no carrier surface

1. Create a pickup order.
2. Open its `/p/<short_code>` page.
3. Network tab: should NOT call `carrier_quote_for_order`.
4. Page should show only the restaurant tip picker (no driver-tip section).
5. Admin order-detail panel for this order: no "Delivery via DoorDash" section.

### D2. Receipt page reload — idempotent

1. After B5, reload `/p/<short_code>`.
2. Network tab: `carrier_quote_for_order` fires again — but returns `mode: "replay"`, no new DB row.

### D3. Customer abandons Stripe Checkout

1. Place a delivery order through to Stripe Checkout.
2. Close the page WITHOUT paying.
3. Watch what happens after the existing `pending_payment` sweeper window (default 30 min) — the order should auto-cancel via `dispatch_pending_payment_sweeper`.
4. **Known gap:** the DoorDash delivery was already accepted before the customer abandoned. The carrier_deliveries row stays at `accepted`; no auto-cancel on the DoorDash side. **This is the cancellation hardening item flagged for Phase 5** — not a release blocker, but worth confirming the failure mode looks as expected.

### D4. Telnyx outage — SMS dispatch fails (optional)

1. Set `TELNYX_API_KEY` to an invalid value temporarily.
2. Trigger a DASHER_PICKED_UP via simulator.
3. Webhook should still return 200 (the SMS try/catch in `sendCarrierStatusSms`).
4. `carrier_deliveries.status` still updates.
5. Check Edge Function logs — should see `[carrier_webhook] SMS dispatch failed (non-fatal)`.
6. Restore `TELNYX_API_KEY` and re-verify normal flow.

---

## Sign-off

When all of A1–A6, B1–B6, C, and D1–D3 are green:

- [ ] Comment results summary on [#310](https://github.com/ByteStreams-AI/dialtone/issues/310)
- [ ] Close [#310](https://github.com/ByteStreams-AI/dialtone/issues/310)
- [ ] Run `pnpm release:prod` to open the release PR
- [ ] Run `.github/workflows/migrate.yml` with `environment=production` BEFORE merging the release PR
- [ ] Merge the release PR (`gh pr merge <n> --squash`)
- [ ] Smoke-test one real delivery end-to-end in prod (the same flow as B1–B5, ideally for Sui's Sushi with the user's own phone as customer)
