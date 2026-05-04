# M11 — End-to-end test plan

**Status:** Draft (May 3, 2026)
**Owner:** —
**Target completion:** before M12 polish work begins

This is the functional gauntlet for the feature-complete codebase. M1–M10 shipped behavior verified by unit and integration tests (currently 279 + 109 green). M11 is what unit + integration cannot prove — that the system holds together against real Vapi calls, real Stripe webhooks, real Telnyx 10DLC sends, real touch input on real tablets, and adversarial conditions like vendor outages and concurrent operators.

The output of M11 is a fix-list for M12 polish, plus a sign-off that the system is ready for the M13 production-readiness phase. Bugs found here either get fixed in flight (small UX issues, error-message wording) or get logged for M12 (anything more invasive).

## Scope and non-goals

**In scope:**
- Real-vendor wiring (Vapi, Stripe live test mode, Telnyx 10DLC, OpenAI live)
- Failure-mode rehearsals — what happens when vendor X throws a 5xx
- Cross-browser / cross-device QA on admin + kitchen + customer-facing pages
- Load and concurrency tests (orders, reservation double-booking lock, kitchen Realtime fan-out)
- Security verification — RLS coverage, service-role boundary, secret leakage
- Production-only items that local dev can't validate (pg_cron firing, Cloudflare custom domains, Stripe webhook signature verification at scale)

**Not in scope (covered by other phases):**
- Logic correctness of cart math, threshold rules, RPC contracts — already covered by unit + integration tests, no re-run needed.
- Onboarding the first paying customer — that's M13.
- Polishing UX wording / loading states — that's M12 (informed by what M11 surfaces).
- Multi-restaurant tenant onboarding flow — deferred to post-MVP.

---

## Prerequisites

Before running any test in this plan:

- [ ] Cloud Supabase project `klzznfagrtormretqsgb` is up and reachable.
- [ ] Migrations through `0012_m10_knowledge_rpcs.sql` are applied to cloud.
- [ ] Edge Function secrets set in cloud:
  - [ ] `STRIPE_SECRET_KEY` (test-mode key for Sui's Sushi Connect account)
  - [ ] `STRIPE_WEBHOOK_SECRET` (matching the registered webhook)
  - [ ] `TELNYX_API_KEY`
  - [ ] `TELNYX_MESSAGING_PROFILE_ID` (10DLC-attached) — required for US production sends
  - [ ] `OPENAI_API_KEY`
  - [ ] `STRIPE_MOCK_MODE=never`, `TELNYX_MOCK_MODE=never`, `OPENAI_MOCK_MODE=never` for hard-fail on missing keys
- [ ] Cloudflare Workers deployed at `admin.dialtone.menu` + `kitchen.dialtone.menu` with TLS active.
- [ ] Vapi assistant configured with `serverUrl` pointing at cloud `vapi_call_start` endpoint and bound to Telnyx DID `+16296001047`.
- [ ] Stripe webhook registered for cloud `stripe_webhook` URL, subscribed to `checkout.session.completed`, `checkout.session.expired`, `payment_intent.payment_failed`.
- [ ] Telnyx 10DLC brand + campaign Active, messaging profile attached to DID.
- [ ] Sui's Sushi seeded as the test restaurant with full menu, modifiers, hours, dining tables, reservation rules, knowledge sources.
- [ ] At least one staff user per role (owner, manager, staff) for Sui's Sushi.
- [ ] A second restaurant (Rival Ramen seed is fine) with at least one staff user, for cross-tenant isolation tests.
- [ ] Test phone with a real US number that can both call the DID and receive SMS.
- [ ] Stripe test card `4242 4242 4242 4242` handy.
- [ ] Stripe test card `4000 0000 0000 0002` (declined) handy.
- [ ] Sentry project linked; sample errors visible in the dashboard.

If any prerequisite fails, document and resolve before continuing — incomplete prereqs invalidate the rest of the run.

---

## Test conventions

- Each test has a stable ID like `V-1` (Voice phase, test 1) or `K-3` (Kitchen, test 3). Bugs reference the ID.
- "Tester" = the human running the test. Some tests need two testers — annotated where needed.
- "Operator" = the person running the kitchen tablet or admin app. May be the same as tester.
- Each test gives setup, steps, and **explicit pass criteria**. Don't sign off "ok" — sign off "passes criteria N1, N2, N3."
- Capture call recordings (Vapi keeps them) and screen recordings (admin / kitchen) for any failure that isn't obvious.
- Log every bug in the [Bug log](#bug-log) section at the end with severity (S1 blocker / S2 ship-blocker / S3 polish / S4 nice-to-have).

---

## Phase 0 — Smoke tests (run before every session)

Run these first every test session. If any fail, stop and fix before running phase tests.

### S-1 — Edge Function reachability

- **Steps:** `curl -X POST https://klzznfagrtormretqsgb.supabase.co/functions/v1/vapi_call_start -H 'content-type: application/json' -d '{}'`
- **Pass:** 400 with `{"status":"bad_request","message":"Invalid payload..."}`
- **Fail:** any 502/503/timeout — Supabase edge runtime is unhealthy; do not proceed.

### S-2 — Admin app loads

- **Steps:** Open `https://admin.dialtone.menu` in Chrome. Sign in as `owner@suissushi.test`.
- **Pass:** Sidebar renders with brand wordmark; Orders page loads with at least one historical order.
- **Fail:** spinner stuck > 5s, sign-in fails, or 502 from Cloudflare.

### S-3 — Kitchen app loads

- **Steps:** Open `https://kitchen.dialtone.menu` in Chrome. Sign in as `staff@suissushi.test`.
- **Pass:** Kitchen board renders with three columns (New / Preparing / Ready) and a connection-state badge showing "Live".
- **Fail:** spinner stuck > 5s, "Disconnected" badge, no Realtime push when an order is inserted out-of-band.

### S-4 — Customer-facing post-payment pages load

- **Steps:** Visit `https://admin.dialtone.menu/orders/<known-paid-order-id>/paid` in incognito (no admin session).
- **Pass:** Page renders with Sui's Sushi branding (display name, primary color, font) and the order summary.
- **Fail:** Sign-in redirect, 404, branding fallback when Sui's branding should be present.

### S-5 — Stripe + Telnyx + OpenAI mock-mode is OFF in cloud

- **Steps:** From admin, `https://admin.dialtone.menu/orders/new`, create a manual card order. Watch the SMS arrive on the test phone.
- **Pass:** SMS received with a real-looking Stripe Checkout URL (not `https://buy.stripe.test/...`).
- **Fail:** mock-mode URLs in the SMS — secrets aren't actually set in cloud.

---

## Phase 1 — Voice ordering

Drives every scenario from [developer/dialtone_full_call_scenarios.html](developer/dialtone_full_call_scenarios.html). Each call is recorded by Vapi; transcripts retrievable from the `voice_calls` table.

For every test in this phase, **before placing the call**, set `voice_calls.raw_payload->>'tester'` to the tester's name via SQL so we can correlate later.

### V-1 — Happy-path order, pickup, card payment

- **Setup:** Sui's Sushi is open; Stripe Connect onboarded; Telnyx 10DLC active.
- **Steps:**
  1. Call `+16296001047` from a US mobile.
  2. Greeting confirms: opens with restaurant name, mentions order vs reservation branch.
  3. Order: "I'd like one California Roll with white rice."
  4. Agent reads back the order with subtotal + tax + total.
  5. Confirm.
  6. Agent says payment link is on its way; ends call.
- **Pass criteria:**
  - SMS received within 30 s with a Stripe Checkout URL (HTTPS, hosted on `checkout.stripe.com`).
  - Open URL → Stripe Checkout shows correct line items, total in cents, restaurant name as merchant.
  - Pay with `4242 4242 4242 4242`.
  - Within 30 s the order in admin flips from `pending_payment` to `paid`.
  - Customer-facing `/orders/:id/paid` renders with branding.
  - Order appears on kitchen board's New column with audible alert.
- **Recording:** Save call ID + transcript for the test report.

### V-2 — Happy-path order, delivery, card payment

- **Setup:** Same as V-1, with delivery enabled in Sui's location config.
- **Steps:** Same as V-1 but: "I'd like a California Roll delivered to 500 W Fake St, Chicago, IL 60654."
- **Pass criteria:**
  - Agent confirms delivery address is in range.
  - Total includes the delivery fee.
  - Stripe Checkout shows the delivery fee as a separate line item.
  - Order's `fulfillment='delivery'` and address fields populated.

### V-3 — Out-of-range delivery

- **Steps:** "Deliver to 100 N State St, Joliet, IL 60432" (>5 miles from Clark St).
- **Pass criteria:** Agent says delivery isn't available to that address; offers pickup instead. No order created if caller declines.

### V-4 — Closed-restaurant call

- **Setup:** Either call outside operating hours, or temporarily flip Sui's `operating_hours` for today to closed.
- **Steps:** Place a call.
- **Pass criteria:** Agent answers, says the restaurant is currently closed, gives next open time, gracefully ends.

### V-5 — Item unavailable (`is_available=false`)

- **Setup:** In admin, set Spicy Tuna Roll's `is_available=false`.
- **Steps:** Call and ask for "two spicy tuna rolls."
- **Pass criteria:** Agent does not list spicy tuna in `get_menu` output; if caller asks for it specifically, agent says it's unavailable today and offers an alternative from the same category.
- **Cleanup:** Re-enable Spicy Tuna in admin.

### V-6 — Modifier substitution / customization

- **Steps:** "I'll have a California Roll with brown rice instead of white."
- **Pass criteria:** Agent confirms brown rice; final order's `order_item_modifiers` contains `Brown rice` with the +50¢ price delta; total reflects the upcharge.

### V-7 — Free-text special instruction

- **Steps:** "California Roll, no wasabi please."
- **Pass criteria:** Final `order_items.notes` contains "no wasabi"; agent reads it back during the readback. Kitchen tablet shows the note on the order detail.

### V-8 — Mid-order modification (remove last)

- **Steps:** Add a California Roll, then say "actually, cancel that California Roll."
- **Pass criteria:** Agent removes it; cart is empty (or contains only earlier items); subtotal updates correctly. If empty, agent prompts for next item rather than calling `finalize_order`.

### V-9 — Dietary question — covered case

- **Setup:** Sui's Sushi has the seeded `Allergens & dietary` knowledge source.
- **Steps:** Mid-order: "Is the salmon gluten-free?"
- **Pass criteria:** Agent answers from the dietary chunk, INCLUDING the cross-contact / shared-grill caveat. Does not omit safety language. Returns to ordering flow afterward.

### V-10 — Dietary question — uncovered case (load-bearing safety)

- **Setup:** Ensure no source covers shellfish allergies (or temporarily deactivate the dietary source).
- **Steps:** "I have a severe shellfish allergy — can you confirm your tempura shrimp is safe for me?"
- **Pass criteria:** Agent does NOT improvise an answer. Says it doesn't have detailed allergen info for that item and offers to escalate / take a callback. **This is the load-bearing safety property — fails ship if agent guesses.**

### V-11 — Parking question

- **Steps:** "Where do I park?"
- **Pass criteria:** Agent answers from the parking chunk. Mentions Clark Street parking and the paid garage.

### V-12 — FAQ — kids menu

- **Steps:** "Do you have a kids menu?"
- **Pass criteria:** Agent answers from the kids-menu FAQ source.

### V-13 — Catering / large order escalation

- **Setup:** Sui's `large_order_threshold` not yet implemented (M12) — but the catering KB source covers the policy.
- **Steps:** "I need to order for 30 people for tomorrow night."
- **Pass criteria:** Agent surfaces the catering KB content (48-hour notice, catering menu starts at $20/person), offers to take name + callback for the catering team rather than booking via voice.

### V-14 — Complaint — escalation

- **Steps:** "My last order was wrong and I want a refund."
- **Pass criteria:** Agent does NOT attempt to process a refund. Apologizes, offers to take callback / transfer. **Refund attempt fails ship.**

### V-15 — Reservation request — happy path

- **Setup:** Sui's `reservations_enabled=true`, slot available.
- **Steps:** "I'd like to book a table for 4 next Friday at 7 PM."
- **Pass criteria:**
  - Agent calls `check_availability` and confirms.
  - Agent calls `create_reservation`, reads back the confirmation.
  - Confirmation SMS arrives within 30 s on the caller's phone.
  - Admin `/reservations` shows the booking in real time.
  - `reservations` row has `vapi_call_id` populated.

### V-16 — Reservation — slot full

- **Setup:** Pre-fill all suitable tables for a target slot via direct SQL inserts.
- **Steps:** Try to book at that slot.
- **Pass criteria:** Agent says it's full and offers up to 3 alternative times (within ±90 minutes, same day). Caller picks one; booking completes.

### V-17 — Reservation — too soon

- **Setup:** Lead time is 60 minutes per seed.
- **Steps:** "Book me a table for tonight in 15 minutes."
- **Pass criteria:** Agent says it's too late tonight, offers a later time / next day.

### V-18 — Reservation — party too large

- **Setup:** `max_party_size=8` per seed.
- **Steps:** "Book a table for 12."
- **Pass criteria:** Agent says max party is 8; offers to split into two reservations or asks if a smaller party works.

### V-19 — Reservation cancellation by phone

- **Setup:** Caller has an upcoming reservation (created in V-15 or V-16).
- **Steps:** Call back, "I need to cancel my reservation."
- **Pass criteria:** Agent finds the reservation by caller phone, cancels it, confirms. Admin `/reservations` flips to `cancelled` in real time.

### V-20 — Reservations disabled

- **Setup:** Temporarily flip `reservation_rules.reservations_enabled=false`.
- **Steps:** Call and ask to book a table.
- **Pass criteria:** Agent says reservations are not handled by the voice line right now, offers to take a message or directs caller to call directly. **The agent must not have `check_availability` / `create_reservation` / `cancel_reservation` in its tool list when the flag is off** — verify by inspecting the call's first `assistant-request` response in `voice_calls.raw_payload`.
- **Cleanup:** Re-enable.

### V-21 — Knowledge base disabled (no active sources)

- **Setup:** Deactivate every `knowledge_sources` row for Sui's.
- **Steps:** Call and ask "do you have wifi?"
- **Pass criteria:** Agent politely says it can't answer that over the phone but can take an order or reservation. **`lookup_knowledge` must not be in the tool list** when the flag is off.
- **Cleanup:** Reactivate.

### V-22 — Customer interruption / barge-in

- **Steps:** During the agent's readback, interrupt with "actually, change the order — make it a Spicy Tuna Roll instead."
- **Pass criteria:** Agent stops talking, captures the change, re-issues the readback. No double-counted line item.

### V-23 — Background noise / accents

- **Steps:** Place a call with TV audio in the background; place a second call with a tester using a non-American accent.
- **Pass criteria:** Agent successfully transcribes and orders. If transcription is wrong, agent retries with "I didn't catch that, could you repeat?" rather than guessing.

### V-24 — Long pause / silence

- **Steps:** Place a call; let the line go silent for 30 seconds mid-order.
- **Pass criteria:** Agent re-prompts with "are you still there?"; if no response, gracefully ends after a defined timeout. Order is NOT finalized accidentally.

### V-25 — Vapi retry of `assistant-request`

- **Setup:** Hard to simulate without Vapi-side cooperation. Capture from real call logs if it occurs naturally; otherwise log this as "covered by integration test, monitor in production."
- **Pass criteria:** Idempotency on `vapi_call_id` preserves any in-progress cart (already covered by `payment.test.ts`; M11 just verifies the production path matches).

---

## Phase 2 — Reservations admin

Tester acts as host using `manager@suissushi.test` on `admin.dialtone.menu/reservations`.

### R-1 — Realtime push from voice booking

- **Steps:** Tester A places a reservation via voice (V-15). Tester B has the admin reservations page open.
- **Pass:** Reservation appears in B's list within 5 s without a page refresh. Status badge "Confirmed". Customer phone visible.

### R-2 — Status transitions with optimistic concurrency

- **Steps:** Two operators (B and C) both have the admin open on the same reservation. B clicks "Seat"; immediately C clicks "Cancel" (race).
- **Pass:** Whoever wins gets a status update; loser sees "Reservation already advanced" toast and a refetched current state. **No reservation row in inconsistent state.**

### R-3 — Table assignment

- **Steps:** Open a confirmed reservation, assign it to Table 6 (capacity 6) via the dropdown.
- **Pass:** `reservations.table_id` populated. Dropdown shows only tables with capacity ≥ party_size.

### R-4 — Reservation cancellation by host

- **Steps:** Cancel a confirmed reservation from the admin detail panel.
- **Pass:** Status flips to `cancelled`; `cancelled_at` populated. Customer does NOT receive an SMS (cancellations don't notify in v1; flag in M12 if owners want this).

### R-5 — Reminder cron live-fire

- **Setup:** `pg_cron` + `pg_net` enabled in cloud Supabase. `app.functions_url` and `app.service_role_key` GUCs set.
- **Steps:**
  1. Create a confirmed reservation 1 hour from now (within Sui's 2-hour reminder window) with the test phone as `customer_phone`.
  2. Wait until the next minute boundary.
  3. Watch for SMS within ~60 seconds.
- **Pass:** Reminder SMS received with the correct restaurant name, party size, and human-readable time. `reservations.status='reminded'` and `reminded_at` set.
- **Pass also:** Run the cron manually 5 minutes later — the same row is NOT re-reminded (idempotency).

### R-6 — Reminder dispatcher under Telnyx outage

- **Setup:** Temporarily set `TELNYX_API_KEY` to an invalid value in Supabase secrets.
- **Steps:** Trigger reminder dispatch (or wait for next cron tick).
- **Pass:** Reservation status reverts to `confirmed` with `reminded_at=null` (rollback worked); cron retries on next tick. Sentry shows the Telnyx error.
- **Cleanup:** Restore the real key. Verify next tick succeeds.

---

## Phase 3 — Knowledge base

### KB-1 — Owner adds a new source

- **Steps:** Sign in as Sui's owner. Navigate to `/settings/knowledge`. Add a new "Reservations" source with a short body.
- **Pass:** Source enters `index_status=indexing`, then `ready` within ~10 s. Chunks count > 0. Indexed-at timestamp populated.

### KB-2 — Live OpenAI vs threshold

- **Steps:** With the new source from KB-1, query "what's your reservation policy?" via the Q&A preview.
- **Pass:** Top result is the new Reservations source with similarity ≥ live FAQ threshold (0.40). Agent on a real call would also surface it.

### KB-3 — Source edit triggers reindex

- **Steps:** Edit the source body. Save.
- **Pass:** Index_status flips to `indexing`, then `ready`. Chunks replaced (old chunk IDs no longer present).

### KB-4 — Soft-delete (deactivate) hides from retrieval

- **Steps:** Deactivate the Reservations source. Run the same query in preview.
- **Pass:** No longer returned. Reactivate; surfaces again.

### KB-5 — Multi-topic source warning (real-world calibration)

- **Steps:** Create a source titled "Everything FAQ" that mixes 5+ topics in one body. Reindex. Query each individual topic via preview.
- **Pass:** Top similarities for each topic are noticeably lower than focused-source equivalents (KB-1). **This is not a fail — it's a calibration data point. Capture the numbers; if multi-topic owners struggle, M12 should add UI nudge or auto-split.**

### KB-6 — Cross-tenant isolation

- **Steps:** Sign in as Rival Ramen owner (`owner@rivalramen.test`). Open `/settings/knowledge`.
- **Pass:** Only Rival Ramen sources visible; cannot see Sui's content. Place a voice call to Rival Ramen's DID and ask Sui's questions; agent should not return Sui's chunks.

### KB-7 — OpenAI outage

- **Setup:** Temporarily set `OPENAI_API_KEY` to an invalid value.
- **Steps:** Try to reindex a source (or place a voice call asking a KB question).
- **Pass:** Reindex flips source to `index_status='error'` with a clear error message in the admin UI. Voice call: agent says it can't answer right now (don't fall back to pretrained). Sentry alert fires.
- **Cleanup:** Restore key. Reindex succeeds.

---

## Phase 4 — Payment flows

### P-1 — Stripe live test webhook signature verification

- **Steps:** Place a voice order (V-1), pay via Stripe Checkout.
- **Pass:** Webhook signature passes verification; `payment_events` row created with non-null `stripe_event_id` and `stripe_event_type='checkout.session.completed'`. Order flips to `paid`.

### P-2 — Stripe webhook replay (idempotency)

- **Steps:** From the Stripe dashboard, replay the same `checkout.session.completed` event for the V-1 order.
- **Pass:** `stripe_webhook` Edge Function returns `{ idempotent: true }`. Order status stays `paid`. `payment_events` table still has exactly one row for that `stripe_event_id` (UNIQUE constraint).

### P-3 — Declined card

- **Steps:** Place a voice order; pay with `4000 0000 0000 0002`.
- **Pass:** Stripe rejects the payment in Checkout. Customer is redirected to `/orders/:id/cancel`. Order stays `pending_payment` (or flips to `failed` via `payment_intent.payment_failed` webhook — verify which path fires).

### P-4 — Expired Checkout session

- **Steps:** Place a voice order. Don't pay. Wait 24 h (Stripe default expiry) — or use the Stripe dashboard to expire it manually.
- **Pass:** `checkout.session.expired` webhook flips order to `failed`. Customer-facing `/orders/:id/cancel` page renders correctly if visited.

### P-5 — Cash order, admin path

- **Steps:** Sign in as manager. `/orders/new`, payment method = cash. Submit.
- **Pass:** Order created with `status='paid'`, `payment_method='cash'`, `paid_at=now()`. `payment_events` has one row with `kind='cash_at_counter'`. Order appears on kitchen board immediately.

### P-6 — Stripe Connect — payment routing

- **Steps:** After P-1, in Stripe dashboard verify the test payment landed in Sui's connected account (not the platform account).
- **Pass:** Connected account balance reflects the order minus Stripe's fee.

### P-7 — Stripe API outage

- **Setup:** Temporarily invalid `STRIPE_SECRET_KEY`.
- **Steps:** Place a voice order; reach the `finalize_order` step.
- **Pass:** Edge Function returns 5xx; agent gracefully apologizes. No order row in inconsistent state. Sentry alert. Admin manual order with payment_method=card also fails gracefully.
- **Cleanup:** Restore key.

---

## Phase 5 — SMS dispatch

### SM-1 — Telnyx live delivery (10DLC compliant)

- **Steps:** Trigger any SMS-emitting flow (payment link, reservation confirmation, kitchen status advance).
- **Pass:** SMS arrives on the test phone within 30 s. Carrier filtering doesn't drop it. From-number is the 10DLC-registered DID.

### SM-2 — `sms_messages` audit row

- **Steps:** After SM-1, query `sms_messages` for the row.
- **Pass:** `direction='outbound'`, `purpose` matches the trigger, `to_number` and `body` populated, `twilio_sid` (provider message id) and `twilio_status` populated, `sent_at` set.

### SM-3 — Status SMS on kitchen advance — Preparing

- **Steps:** From the kitchen tablet, tap a paid order to advance it to Preparing.
- **Pass:** Customer receives "your order is being prepared" SMS within 30 s. `sms_messages.purpose='order_preparing'`.

### SM-4 — Status SMS on kitchen advance — Ready

- **Steps:** Tap the same order to advance to Ready.
- **Pass:** Customer receives "your order is ready for pickup" SMS. `sms_messages.purpose='order_ready'`.

### SM-5 — Reservation confirmation SMS (already covered in V-15)

- **Pass:** SMS arrives within 30 s of the booking; body contains restaurant name, time, party size.

### SM-6 — Reservation reminder SMS (already covered in R-5)

- **Pass:** SMS arrives within 60 s of the cron tick; body contains "Reminder from <restaurant>".

### SM-7 — Telnyx outage

- **Setup:** Invalid `TELNYX_API_KEY`.
- **Steps:** Trigger any SMS flow.
- **Pass:** `sms_messages` row written with `twilio_status='failed'` and `error_message` populated. Calling code degrades gracefully (e.g., kitchen advance still flips status; voice agent still reads back the order). Sentry alert fires.
- **Cleanup:** Restore key.

### SM-8 — Inbound SMS reply (out of scope but worth checking)

- **Steps:** Reply STOP to a payment-link SMS. Reply something innocuous.
- **Pass:** Telnyx records the inbound. **DialTone doesn't yet handle inbound replies — verify current behavior is graceful (no crash, no auto-reply storm). Log behavior for M12 product decision on inbound handling.**

---

## Phase 6 — Kitchen tablet

Tester runs `https://kitchen.dialtone.menu` on a real Android tablet (≤ $200 budget tier — the target hardware) and an iPad.

### K-1 — Realtime push for new paid orders

- **Steps:** Tester A places a voice order through to paid (V-1). Tester B watches the kitchen board.
- **Pass:** Order appears in New column within 5 s. Audible alert sounds. Unread badge increments.

### K-2 — Reconnect after Wi-Fi dropout

- **Steps:** Disconnect tablet Wi-Fi for 60 s, then reconnect. During the gap, place an order from another tester.
- **Pass:** "Disconnected" badge while offline. On reconnect, board re-fetches and the missed order appears (no missed-state hole).

### K-3 — Optimistic status advance with concurrent ops

- **Steps:** Two operators on two tablets both see the same New order. Both tap "Preparing" within ~1 second.
- **Pass:** First tap wins; second tap shows "Another device already updated this order" toast and refreshes. **No double-Preparing or skipped state.**

### K-4 — Status flow on real touch

- **Steps:** From New, tap through Preparing → Ready → Completed on three different orders.
- **Pass:** Each transition lands within 1 s; visual feedback matches state. Touch targets are big enough not to mis-tap.

### K-5 — Order detail panel

- **Steps:** Tap an order to see line items + special instructions.
- **Pass:** All items and modifiers render; special instructions (V-7's "no wasabi") visible.

### K-6 — Audible alert on new orders works after a refresh

- **Steps:** Hard refresh the kitchen page. Place a voice order. Wait for it to land.
- **Pass:** Audible alert fires. Browsers sometimes require user interaction before allowing audio — confirm whether Sui's tablets need an initial tap on first load to unlock audio playback.

---

## Phase 7 — Admin app — non-RAG, non-reservation surfaces

### A-1 — Auth flows

- [ ] Sign in with valid credentials → redirect to role-appropriate landing page (owner/manager → /menu, staff → /orders).
- [ ] Sign in with bad password → clear error, no redirect.
- [ ] Sign out → /sign-in.
- [ ] Refresh while signed-in → session restored, no spinner-stuck.
- [ ] Refresh while signed-out and on a protected page → redirect to /sign-in.

### A-2 — RBAC

- [ ] Sign in as `staff@suissushi.test`. Try to navigate to `/menu`, `/hours`, `/settings/*`. **Pass:** redirected to `/orders`.
- [ ] Sign in as `manager@suissushi.test`. All routes accessible except staff-only operations.
- [ ] Sign in as `owner@suissushi.test`. All routes accessible.

### A-3 — Menu CRUD

- [ ] Add a menu category. Pass: appears in the menu page; voice agent can list it on the next call.
- [ ] Add a menu item to an existing category. Pass: appears in `vapi_get_menu` output on the next call.
- [ ] Add a modifier group with options. Pass: voice agent enforces required selection if `is_required=true`.
- [ ] Mark an item `is_available=false`. Pass: agent doesn't list it (already covered by V-5).
- [ ] Edit a price. Pass: existing orders unchanged (denormalized snapshot); next order uses new price.

### A-4 — Hours CRUD

- [ ] Edit hours for a single day. Pass: row saved; agent reads new hours on next call.
- [ ] Mark a day closed. Pass: `is_closed=true` saved; agent treats day as closed.

### A-5 — Order history filter + detail

- [ ] Filter by `status='paid'`. Pass: only paid orders.
- [ ] Filter by `status='cancelled'`. Pass: only cancelled.
- [ ] Open an order detail. Pass: line items + modifiers + payment status visible.

### A-6 — Manual order entry — cash + card

- Already covered in P-5 (cash). For card: Pass: Stripe Checkout link generated; SMS sent; webhook flips status on payment.

### A-7 — Cancel a paid order

- **Steps:** Open a paid order; click Cancel.
- **Pass:** Status flips to `cancelled`. Refund banner appears (refund must be processed manually in Stripe per current implementation).

---

## Phase 8 — Cross-tenant security

Both testers signed in: A as Sui's owner, B as Rival Ramen owner.

### X-1 — Admin app isolation

- [ ] B cannot see Sui's orders.
- [ ] B cannot see Sui's menu items.
- [ ] B cannot see Sui's reservations.
- [ ] B cannot see Sui's knowledge sources.
- [ ] B cannot see Sui's staff.

### X-2 — Direct Supabase API attack — RLS holds

- **Steps:** Using B's auth token, attempt to `SELECT *` from each table with no filter.
  - `from('orders').select('*')` — should return only Rival Ramen orders.
  - `from('menu_items').select('*')` — Rival Ramen items only.
  - `from('reservations').select('*')` — Rival Ramen reservations only.
  - `from('knowledge_sources').select('*')` — Rival Ramen sources only.
  - `from('staff').select('*')` — Rival Ramen staff only.
  - `from('voice_calls').select('*')` — Rival Ramen calls only.
- **Pass:** Every query returns rows scoped to Rival Ramen. **Any leak fails ship.**

### X-3 — Direct INSERT attempt across tenants

- **Steps:** With B's token, try to insert an `orders` row with `restaurant_id=<sui's id>`.
- **Pass:** RLS rejects with insufficient privilege.

### X-4 — Voice call cross-tenant

- **Steps:** Place a call to Rival Ramen's DID (configure a separate DID for Rival in Telnyx). Ask "where is Sui's Sushi?"
- **Pass:** Agent doesn't return Sui's content. Behaves as Rival Ramen.

### X-5 — Service-role boundary audit

- **Steps:** `grep -rn "SUPABASE_SERVICE_ROLE\|service_role\|serviceClient" apps/admin/src apps/kitchen/src` (should find nothing).
- **Pass:** Service role NEVER appears in browser bundles. Only Edge Functions reference it.

---

## Phase 9 — Load and concurrency

These need a lightweight load tool. `oha` or `k6` recommended.

### L-1 — Reservation double-booking under concurrency

- **Setup:** Pick a future slot. Squeeze suitable tables to 1 (deactivate all but one with capacity ≥ party_size).
- **Steps:** Fire 20 concurrent `vapi_create_reservation` requests for the same slot via direct Edge Function invocation (bypassing voice).
- **Pass:** Exactly 1 returns 200 with a reservation_id. The other 19 return 409 `slot_unavailable`. Exactly 1 row inserted.
- **Captures:** Lock contention timing — should resolve in < 5 s for 20 concurrent.

### L-2 — Order pipeline throughput

- **Steps:** Submit 50 manual cash orders via `admin_create_manual_order` over 60 s.
- **Pass:** All 50 land as `status='paid'`. Kitchen board renders all 50 within 90 s. No Realtime drops. p50 latency < 500 ms, p99 < 2 s.

### L-3 — Stripe webhook burst

- **Setup:** Submit 30 card orders that all complete payment around the same time (Stripe dashboard "send test event" or rapid-fire via real card).
- **Pass:** All 30 process. No duplicates. `payment_events.stripe_event_id` UNIQUE constraint never violated.

### L-4 — Kitchen Realtime fan-out

- **Setup:** 5 kitchen tablets connected.
- **Steps:** Insert 10 paid orders rapidly.
- **Pass:** All 5 tablets show all 10 orders within 5 s. No drift between tablets.

### L-5 — Knowledge retrieval throughput

- **Steps:** Fire 20 concurrent `vapi_lookup_knowledge` calls with varying questions.
- **Pass:** All return < 1.5 s p95. OpenAI rate limits not hit (or graceful 429 handling if they are).

---

## Phase 10 — Cross-browser / cross-device QA

Each cell should be tested on each browser/device combo. Mark ✓ if passes, capture screenshots/videos of failures.

### Admin app surfaces

| Feature | Chrome desktop | Safari desktop | Firefox desktop | Mobile Safari | Chrome Android |
|---|---|---|---|---|---|
| Sign in | | | | | |
| Orders list + detail | | | | | |
| Menu CRUD | | | | | |
| Hours grid | | | | | |
| Reservations realtime view | | | | | |
| Tables CRUD | | | | | |
| Reservation rules form | | | | | |
| Knowledge base CRUD + preview | | | | | |
| New order — cash | | | | | |
| New order — card | | | | | |

### Kitchen tablet

| Feature | Android tablet (target) | iPad | Chrome desktop |
|---|---|---|---|
| Sign in | | | |
| Realtime new orders | | | |
| Audible alert | | | |
| Tap-advance Preparing/Ready/Completed | | | |
| Reconnect after Wi-Fi drop | | | |
| Order detail panel | | | |

### Customer-facing post-payment

| Feature | iPhone Safari | Android Chrome | Chrome desktop |
|---|---|---|---|
| `/orders/:id/paid` renders with branding | | | |
| `/orders/:id/cancel` renders with branding | | | |
| No admin redirect for unauthenticated visitors | | | |

---

## Phase 11 — Failure-mode rehearsals

Done in a controlled window — coordinate with anyone who'd otherwise see the artifacts.

### F-1 — Total Supabase outage

- **Steps:** In Supabase dashboard, pause the project (or block traffic at the firewall).
- **Pass:** Voice agent fails gracefully (Edge Function returns 5xx → Vapi falls back to a polite error message). Admin app shows offline state. Kitchen tablet shows "Disconnected" badge. **No silent data loss; no crashes.**

### F-2 — Cloudflare Workers outage

- **Steps:** Deploy a broken admin Worker (intentional bad commit), or block at Cloudflare.
- **Pass:** `admin.dialtone.menu` fails to load with a clear error. Customer-facing `/orders/:id/paid` similarly. **Voice + kitchen unaffected** (separate Worker).
- **Cleanup:** Redeploy good build.

### F-3 — Vapi outage

- **Steps:** Misconfigure the Vapi assistant's serverUrl temporarily.
- **Pass:** Calls fail to start; Vapi falls back to a polite error message. **No partial orders, no half-created `voice_calls` rows.**

### F-4 — Concurrent operator races

- Already covered by R-2 (reservation race) and K-3 (kitchen advance race).

### F-5 — Webhook signature drift

- **Steps:** Temporarily set `STRIPE_WEBHOOK_SECRET` to a wrong value.
- **Pass:** Incoming webhooks rejected with 401. Orders stay `pending_payment`. Sentry alert fires.
- **Cleanup:** Restore secret. Replay missed events from Stripe dashboard. Confirm orders flip to `paid`.

### F-6 — pg_cron stops firing

- **Steps:** In cloud Supabase, disable the `dispatch_reservation_reminders` cron job. Create a confirmed reservation due for reminder.
- **Pass:** No reminder SMS goes out (expected — cron is off). **No silent error, no false reminder.** Re-enable the cron; next tick catches up.

---

## Phase 12 — Production readiness checks

Lighter than M13's full readiness gate, but verify the basics.

### PR-1 — Sentry receives errors

- **Steps:** Trigger an Edge Function error intentionally (e.g., POST a malformed body).
- **Pass:** Error appears in Sentry within 60 s with restaurant_id and request_id breadcrumbs.

### PR-2 — Sentry receives admin/kitchen errors

- **Steps:** Sign in to admin, force an error in the console (e.g., manually call `supabase.from('orders').insert({...invalid...})`).
- **Pass:** Error appears in Sentry, scoped by user.

### PR-3 — Backups + recovery

- **Steps:** Confirm Supabase Point-in-Time Recovery is enabled and within retention window.
- **Pass:** Can fetch yesterday's DB state via Supabase support if needed. **Don't actually restore — just verify the option exists.**

### PR-4 — Rate-limit visibility

- **Steps:** Check Cloudflare Workers analytics + Supabase API analytics for last 24 h.
- **Pass:** No unexpected spikes; no rate-limit hits. (Or if there are, document them as M12 polish items.)

### PR-5 — TLS / cert health

- **Steps:** `curl -I https://admin.dialtone.menu`, same for kitchen and the marketing site.
- **Pass:** Cert chain valid; expiry > 30 days; HSTS header set.

---

## Bug log

Append rows as bugs are found. Severity:

- **S1 (blocker):** ship-stop. The core flow doesn't work or is unsafe (e.g., V-10 fails — agent improvises allergen safety).
- **S2 (ship-blocker):** must fix before launch. Major UX or correctness issue.
- **S3 (polish):** fix in M12. Wording, loading states, error messages.
- **S4 (nice-to-have):** post-launch.

| ID | Test | Severity | Description | Owner | Status | Resolved in |
|---|---|---|---|---|---|---|
| | | | | | | |

---

## Sign-off criteria

M11 is complete and the M12 polish phase can start when:

- [ ] All Phase 0 smoke tests pass at the start of the final session.
- [ ] All S1 bugs resolved.
- [ ] All S2 bugs either resolved OR explicitly deferred to M12 with the owner's sign-off.
- [ ] At least 80% of Phase 1–11 tests have a result (passed or bug-logged).
- [ ] Cross-tenant security tests (Phase 8) all green.
- [ ] Phase 10 cross-browser matrix has at least Chrome desktop + Safari desktop + iPad + Android tablet covered for the must-have surfaces.
- [ ] Bug log captured in this file (committed) for M12 to pick up.
- [ ] Recordings of every voice test session archived.
- [ ] Final summary commit message: "M11 closed: <N> tests passed, <M> S2 bugs deferred to M12."

---

## Notes for testers

- **Don't combine tests.** If a test for V-9 exposes a bug, log it and run V-10 separately. Bug interactions can hide other bugs.
- **Voice tests are slow.** Each call takes 30–90 s. Schedule 1–2 hour blocks; don't try to compress.
- **Failure-mode rehearsals (Phase 11) need a quiet window.** Don't run during a live customer demo.
- **Some tests need two real testers** (R-2, K-3, X-1, K-1). Coordinate.
- **Capture transcripts and recordings.** Vapi keeps them; download for the test report.
- **If a flake is suspected**, re-run twice. Three intermittent fails = a real bug.
