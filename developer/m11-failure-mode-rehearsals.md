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

---

## FR-2 — Stripe outage

**Covers:** #255 scenario 2 · e2e-test-plan P-7, F-5

**Induce:** Set `STRIPE_SECRET_KEY` to an invalid value (not unset — unset = mock mode).

**Steps:**
1. Place a voice order through to the `finalize_order` step.
2. Admin manual order, payment method = card.

**Expected:** The finalize Edge Function returns 5xx. The voice agent apologizes conversationally rather than asserting success. **No order row in an inconsistent state** — verify either no order row was created, or it is cleanly `pending_payment` with no Stripe URL (confirm which path fires and that the kitchen never sees it). The admin card order surfaces a clear error on the form.

**F-5 variant — webhook signature drift:** Separately, set `STRIPE_WEBHOOK_SECRET` to a wrong value, then trigger a Stripe test webhook. Expected: webhook rejected 401, order stays `pending_payment`, no state change.

**Observe:** `orders` rows (none stuck half-created), voice transcript, admin error state, Edge Function logs.

**Restore:** Real `STRIPE_SECRET_KEY` (and `STRIPE_WEBHOOK_SECRET`) back; run one clean payment end-to-end.

**Pass:** Failure is contained — agent/admin degrade visibly, and no order is left in a contradictory state.

---

## FR-3 — Edge Function 5xx mid voice call (gap — not in the test plan)

**Covers:** #255 scenario 3 · no existing e2e-test-plan test

**Induce:** Tool calls are dispatched through `vapi_call_start`, so a per-tool failure needs a code change, not an env flip. Temporarily deploy a staging build of `vapi_call_start` where the `add_item` dispatch branch throws unconditionally (a one-line `throw new Error('FR-3 fault inject')`). Revert by redeploying the real build.
> Follow-up worth filing for M12: a `DIALTONE_FAULT_INJECT` env gate in the dispatcher would make this repeatable without a deploy.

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
