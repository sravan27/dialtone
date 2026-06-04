# M11 — Failure-mode rehearsal runbook (#255)

**Status:** Draft (May 21, 2026)
**Owner:** —
**Issue:** [#255](https://github.com/ByteStreams-AI/dialtone/issues/255)

Failure-mode rehearsals = controlled outage simulations on staging + observation of what actually happens vs what the code claims happens. This runbook consolidates the five #255 scenarios into one executable pass. The underlying test definitions already live in [m11-e2e-test-plan.md](m11-e2e-test-plan.md) (SM-7, R-6, P-7, KB-7, K-2, F-5) — each rehearsal below cross-references its test ID; this doc adds the induce/restore mechanics, the code-grounded expectations, and the one scenario the test plan does not cover discretely (FR-3).

Run all five against **staging**, never production. Output: a rehearsal log per scenario, pasted as a comment on #255. Any real bug → its own issue, linked back to #255.

---

## Before you start

**Quiet window.** These produce visible artifacts (failed SMS, 5xx calls). Don't run during a demo.

**Flipping secrets.** Supabase Dashboard → staging project → Edge Functions → Secrets. Editing a secret takes effect on the *next* function invocation — no redeploy needed. Note the original value before changing it; restore it the moment the rehearsal is done.

**The mock-mode trap — read this or the rehearsal is meaningless.**

- An **unset** `TELNYX_API_KEY` / `STRIPE_SECRET_KEY` does *not* simulate an outage — the shared clients fall through to **mock mode** and the call silently "succeeds" with a fake id. To rehearse an outage you must set the key to an **invalid but present** value (e.g. `invalid_m11_rehearsal`) so the real HTTP path fires and returns 401.
- `DIALTONE_DEBUG_MODE=true` forces SMS into mock mode regardless of the key (`telnyx.ts` treats the key as unset). Confirm it is unset / not `true` on staging before FR-1, or no SMS failure can occur.

**Sentry caveat.** Several e2e-test-plan rows say "Sentry alert fires." Edge Function → Sentry wiring is [#188](https://github.com/ByteStreams-AI/dialtone/issues/188) (not yet shipped). Until then the observable signal is the **Supabase Edge Function logs** (Dashboard → Edge Functions → Logs), not a Sentry alert. Record what you actually see; if Sentry is silent, that is expected today — note it, don't file it.

---

## FR-1 — Telnyx outage

**Covers:** #255 scenario 1 · e2e-test-plan SM-7, R-6

**Induce:** Set `TELNYX_API_KEY` to `invalid_m11_rehearsal`. Confirm `DIALTONE_DEBUG_MODE` is not `true`.

**Steps — exercise three distinct `dispatchSms` callers (each is a separate call site with its own error handling):**
1. Kitchen tablet → advance a paid order to Preparing (`kitchen_advance_order`).
2. Place a card order so the payment-link SMS fires (`vapi_finalize_order` → `vapi_call_end`, or an admin card order).
3. Book a reservation (confirmation SMS via `vapi_create_reservation`).

**Expected (code-grounded):** `sendSms` throws on the Telnyx 401. `dispatchSms` catches it, writes the `sms_messages` row with `twilio_status='failed'` + `error_message` (≈ `Telnyx /v2/messages failed 401: …`), then **re-throws**. So every attempt *is* logged as failed — that part is guaranteed. The "degrades gracefully" part is **per-caller**: each caller must catch the re-throw so its primary action still completes. That per-caller catch is the actual thing under test, which is why all three paths must be exercised.

**Observe:**
- `sms_messages`: one `twilio_status='failed'` row per attempt, `error_message` populated.
- Order status still advanced (kitchen); voice call still completed and read back the order; reservation row still created.
- Any caller whose HTTP response 500s and wedges the user flow → that caller does not catch → **bug, file it**.

**Restore:** Real key back. Trigger one SMS; confirm a real `twilio_sid` + non-failed `twilio_status`.

**Pass:** Every SMS path logs a `failed` row, and every caller's primary action still completed.

### FR-1 rehearsal — 2026-06-03 — scotton
- Induced: staging TELNYX_API_KEY set to invalid_m11_rehearsal; DIALTONE_DEBUG_MODE confirmed not true
- Observed:
  - Admin card order: order created and warning shown; payment-link SMS failed as expected.
  - Reservation booking: reservation created; no UI error shown during outage.
  - Kitchen advance to Preparing: status advanced; no UI error shown during outage; SMS not delivered.
  - After restoring TELNYX key: reservation SMS delivered successfully; advancing kitchen order Preparing -> Ready delivered SMS successfully
  - Note that no SMS was sent when the order was moved from "NEW" to "PREPARING". 
- Matches expected: yes for primary-action resilience and provider recovery; partial for operator visibility (silent failures in reservation + kitchen UIs).
- Bugs filed: #388, #389
- Restored: yes — verified by successful post-restore reservation SMS and kitchen Ready SMS

---

## FR-2 — Stripe outage

**Covers:** #255 scenario 2 · e2e-test-plan P-7, F-5

> **Where the Stripe call actually happens (corrected 2026-05-28).** Since #91, the Stripe Checkout Session is NOT created at the `finalize` step — `vapi_finalize_order` / `admin_create_manual_order` (Card) only create a `pending_payment` order with a `payment_short_code`. The Stripe API call fires later at **`create_payment_session`**, invoked by the customer-facing tip page (`/p/<short_code>` → "Continue to pay"). Both voice and admin Card orders route through it, so the tip page is the single real Stripe-failure point. Don't expect a finalize-time 5xx or a voice-agent apology.

**Induce:** Set `STRIPE_SECRET_KEY` to an invalid value (present-but-invalid, NOT unset). Note the distinction:
- **Present-but-invalid** → bypasses mock-mode entirely (`secret` is truthy in `_shared/stripe.ts`), so a real Stripe POST fires and returns 401. This is the true outage / bad-credential simulation — use this.
- **Unset** → falls to mock mode UNLESS `STRIPE_MOCK_MODE=never`, in which case `createEmbeddedCheckoutSession` throws "STRIPE_SECRET_KEY is required" before any HTTP call. Different code path; only relevant for hardening checks.

**Steps:**
1. Create a Card order (admin New Order → Card, or a voice order) so it lands at `pending_payment` with a `/p/<short_code>` link.
2. Open `/p/<short_code>`, pick a tip, click **Continue to pay**.

**Expected:** `create_payment_session` returns 5xx; the tip page shows **"Couldn't start payment. Try again in a moment."** (clean, no stack leak). Order stays `pending_payment`, kitchen never sees it, no half-created Stripe session.

**Critical follow-on — verify recovery, not just the failure.** After restoring the key, the customer pays. Confirm the order actually flips `pending_payment → paid` (this requires a correctly-registered Stripe **webhook** subscribed to `checkout.session.completed` with a matching `STRIPE_WEBHOOK_SECRET`). FR-2 on 2026-05-28 found staging had **no webhook registered at all** (#363) — charge succeeded, order stranded. Also confirmed: re-paying a stranded-but-already-charged order **double-charges** it, because `create_payment_session` only gates on `status='pending_payment'` with no prior-charge check (#364). When running FR-2, check the webhook destination's **Event deliveries** tab (expect 200) and verify a real paid order flips end-to-end.

**F-5 variant — webhook signature drift:** Separately, set `STRIPE_WEBHOOK_SECRET` to a wrong value, then trigger a Stripe test webhook. Expected: webhook rejected 400 `bad_signature`, order stays `pending_payment`, no state change.

**Observe:** `orders` rows (none stuck half-created); tip-page error state; the webhook destination's Event deliveries (200 vs 400 vs no-delivery); Edge Function logs.

**Restore:** Real `STRIPE_SECRET_KEY` (and `STRIPE_WEBHOOK_SECRET`) back; run one clean payment end-to-end and confirm it flips to `paid`.

**Pass:** Failure is contained (tip page degrades visibly, no contradictory order state) AND, after restore, a real payment flips the order to `paid` via the webhook.

FR-2 rehearsal — 2026-06-03 — scotton
Induced: staging STRIPE_SECRET_KEY set to invalid_m11_rehearsal (present-but-invalid)
Observed:
/p/<short_code> failed on Continue to pay with user-safe error: Couldn't start payment. Try again in a moment.
After restoring STRIPE_SECRET_KEY from Stripe staging, checkout succeeded and showed Payment received.
Matches expected: yes — contained failure during outage, clean recovery after restore
Bugs filed: none
Restored: yes — verified by successful payment flow post-restore

---

## FR-3 — Edge Function 5xx mid voice call (gap — not in the test plan)

**Covers:** #255 scenario 3 · no existing e2e-test-plan test

**Induce:** Tool calls are dispatched through `vapi_call_start`, so a per-tool failure needs a code change, not an env flip. Temporarily deploy a staging build of `vapi_call_start` where the `add_item` dispatch branch throws unconditionally (a one-line `throw new Error('FR-3 fault inject')`). Revert by redeploying the real build.
> Follow-up filed for M12: #392 (`DIALTONE_FAULT_INJECT` env gate in the dispatcher would make this repeatable without a deploy).

**Steps:** Place a voice call and try to add an item.

**Expected (observational — this is what the rehearsal exists to find out):**
- The tool-call returns an error result to Vapi.
- The LLM verbalizes a graceful fallback ("I'm having trouble adding that, give me one moment") — it does not claim the item was added.
- It does **not** wedge in a tight retry loop hammering the same failing tool.
- The call can still be ended cleanly via `end_call`.

**Observe:** Vapi call transcript + recording; `voice_calls` row left consistent; Edge Function logs.

**Restore:** Redeploy the real `vapi_call_start`.

**Pass:** Conversational recovery, no tool-call loop, clean call end. Loop or wedge → **bug, file it.**

---

## FR-4 — Realtime disconnect

**Covers:** #255 scenario 4 · e2e-test-plan K-2

**Induce:** Disconnect the kitchen tablet's Wi-Fi for 60 s. During the gap, place a paid order from another device.

**Steps:** Reconnect after the gap. Repeat with the admin reservations realtime view open.

**Expected:** "Disconnected" badge while offline. On reconnect, the board re-fetches and the order placed during the gap appears — no missed-state hole. Unread / badge counts reconcile correctly (no stuck or double-counted badge).

**Observe:** Kitchen board state post-reconnect; the missed order present; badge accuracy; admin reservations view recovers equivalently.

**Pass:** No missed orders after reconnect; badge/unread counts correct.

### FR-4 rehearsal — 2026-06-03 — steve
- Induced: kitchen tablet Wi-Fi disconnected for ~60s during active board session
- Observed:
  - While offline, kitchen UI showed disconnected state/badge.
  - During outage, a separate device created a paid order.
  - After reconnect, board recovered and showed the order created during disconnect.
  - Badge/unread counters: <correct | incorrect — details>.
  - Admin reservations realtime view recovery: <ok | issue — details>.
- Matches expected: <yes/no> — <brief reason>
- Bugs filed: <none or #...>
- Restored: yes — reconnect stable, board resumed live updates

---

## FR-5 — OpenAI embedding failure during reindex

**Covers:** #255 scenario 5 · e2e-test-plan KB-7

**Induce:** Set `OPENAI_API_KEY` to an invalid value (not unset — unset = deterministic mock embeddings).

**Steps:**
1. In admin `/settings/knowledge`, note an existing source's chunk count, then click Reindex on it.
2. Optionally place a voice call asking a KB question.

**Expected:** Reindex fails **atomically** — `knowledge_replace_chunks` is delete-then-insert in one transaction, and the embed step runs before it, so a failed embed never half-replaces. The source flips to `index_status='error'` with `index_error` populated; the **existing chunks are untouched** (chunk count unchanged, retrieval still works on the old chunks). Admin UI shows a clear error. Voice call: agent says it can't answer right now rather than answering from pretrained knowledge.

**Observe:** `knowledge_sources.index_status` / `index_error`; `knowledge_chunks` count for the source (unchanged); admin error display; voice transcript.

**Restore:** Real `OPENAI_API_KEY` back; reindex; confirm `index_status='ready'`.

**Pass:** Atomic failure — error surfaced, no half-replaced chunks, prior chunks intact.

### FR-5 rehearsal — 2026-06-03 — scotton
- Induced: staging OPENAI_API_KEY set to invalid_m11_rehearsal (present-but-invalid)
- Observed:
  - Reindex failed while the key was invalid, then recovered cleanly after the real key was restored.
  - Admin showed the intermediate indexing state and then returned the source to ready.
  - knowledge_sources.index_status moved error -> indexing -> ready after restore.
  - knowledge_chunks remained intact through the failure and recovery.
  - Optional voice KB query behavior: graceful fallback while the source was not ready.
- Matches expected: yes — failure stayed atomic, then reindex completed normally after restore
- Bugs filed: #391
- Restored: yes — OPENAI_API_KEY restored; reindex completed; index_status -> ready

---

## Rehearsal logs (2026-06-03)

### FR-2 rehearsal — 2026-06-03 — scotton
- Induced: staging STRIPE_SECRET_KEY set to invalid_m11_rehearsal (present-but-invalid)
- Observed:
  - /p/<short_code> tip page failed on Continue to pay with user-safe error: "Couldn't start payment. Try again in a moment."
  - No stack or error internals shown to user; order stayed pending_payment.
  - After restoring STRIPE_SECRET_KEY from Stripe staging, checkout succeeded and showed Payment received.
- Matches expected: yes — failure contained during outage, clean recovery after restore
- Bugs filed: none
- Restored: yes — verified by successful post-restore payment flow

### FR-1 rehearsal — 2026-06-03 — scotton
- Induced: staging TELNYX_API_KEY set to invalid_m11_rehearsal; DIALTONE_DEBUG_MODE confirmed not true
- Observed:
  - Admin card order: order created; payment-link SMS failed; UI showed warning with fallback payment link. ✅
  - Reservation creation: reservation persisted; confirmation SMS failed; no UI warning shown to admin. ⚠️
  - Kitchen advance paid -> preparing: status advanced; order_preparing SMS failed; no UI warning shown. ⚠️
  - After restore: reservation SMS delivered successfully.
  - Kitchen: advancing preparing -> ready sent order_ready SMS successfully; order_preparing was permanently missed (no backfill).
- Matches expected: partial
  - Pass: all primary actions (order create, reservation create, status advance) remained non-blocking during outage.
  - Gap 1: order_preparing SMS is not retried/backfilled after provider recovery — notification permanently lost.
  - Gap 2: reservation and kitchen surfaces show no SMS-failure feedback to operator.
- Bugs filed: #387, #388, #389
- Restored: yes — verified by successful post-restore reservation SMS and kitchen ready SMS

### FR-4 rehearsal — 2026-06-03 — scotton
- Induced: kitchen tablet Wi-Fi disconnected for ~60s during active board session
- Observed:
  - Kitchen board: showed offline/disconnected alert while offline. ✅
  - During outage, a paid order was advanced on a separate device.
  - After reconnect: kitchen board refreshed to correct state; order showed updated status. ✅
  - Admin /reservations view: reservations disappeared silently while offline — no disconnect indicator shown. ⚠️
  - Admin /reservations on reconnect: reservations re-appeared correctly. ✅
- Matches expected: partial
  - Kitchen pass: offline alert + post-reconnect state reconciliation both correct.
  - Gap: admin reservations view has no offline/disconnected indicator — reservations silently vanish with no user feedback.
- Bugs filed: #390
- Restored: yes — Wi-Fi reconnected; both views resumed live updates

### FR-5 rehearsal — 2026-06-03 — scotton
- Induced: staging OPENAI_API_KEY set to invalid_m11_rehearsal (present-but-invalid)
- Observed:
  - Reindex failed with the invalid key, then recovered after the real key was restored.
  - Admin showed indexing during recovery and then returned the source to ready.
  - knowledge_sources.index_status moved error -> indexing -> ready.
  - knowledge_chunks stayed unchanged through the failure and recovery.
  - Optional voice KB query behavior: graceful fallback while the source was not ready.
- Matches expected: yes — failure stayed atomic, then reindex completed normally after restore
- Bugs filed: #391
- Restored: yes — OPENAI_API_KEY restored; reindex completed; index_status -> ready

---

## Rehearsal log template

Paste one block per scenario as a comment on #255 after each run:

```
### FR-<n> rehearsal — <date> — <tester>
- Induced: <exact secret/value or deploy change>
- Observed:
  - <bullet>
  - <bullet>
- Matches expected: yes / no — <if no, what differed>
- Bugs filed: #<n>, #<n>  (or: none)
- Restored: yes — <verified by …>
```

## Acceptance (#255)

- All five rehearsed at least once on staging; a log block posted per scenario.
- Any real bug split into its own issue, linked to #255.
- Update [OPS-PLAYBOOK.md](OPS-PLAYBOOK.md) / CLAUDE.md with anything learned (e.g. a caller that doesn't catch the SMS throw).
