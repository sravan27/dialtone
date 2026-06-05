# DialTone — Project Status (clean-start snapshot)

**Snapshot date:** June 4, 2026 (original clean-start authored May 5, 2026)

This doc replaces the implicit "where are we" picture you'd have to assemble from `docs/project-status.md`, the developer journal, and the open issue list. It's an honest reset — written mid-project, after a regression chain (PRs #28→#30) exposed gaps in our release process. It captures where the system actually is, what's broken, what governance rules now apply, and what gets us to a stable production posture.

`docs/project-status.md` stays as the milestone-tracking document; this one focuses on **operational readiness and governance**.

## June 4, 2026 refresh (current state)

- **M11 is closed** (issue [#255](https://github.com/ByteStreams-AI/dialtone/issues/255) closed May 31, 2026). Failure-mode rehearsals executed and logged in `developer/m11-failure-mode-rehearsals.md`.
- The clean-start blockers from early May are now closed: [#31](https://github.com/ByteStreams-AI/dialtone/issues/31) (prod branch deploy gate), [#32](https://github.com/ByteStreams-AI/dialtone/issues/32) (Vapi assistant config bisect), [#33](https://github.com/ByteStreams-AI/dialtone/issues/33) (staging environment), [#34](https://github.com/ByteStreams-AI/dialtone/issues/34) (prod-bug-resistance umbrella).
- Current focus has moved to **M12 polish/hardening** with follow-up issues from M11 rehearsals: [#387](https://github.com/ByteStreams-AI/dialtone/issues/387), [#388](https://github.com/ByteStreams-AI/dialtone/issues/388), [#389](https://github.com/ByteStreams-AI/dialtone/issues/389), [#390](https://github.com/ByteStreams-AI/dialtone/issues/390), [#391](https://github.com/ByteStreams-AI/dialtone/issues/391), [#392](https://github.com/ByteStreams-AI/dialtone/issues/392).
- Customer trust follow-up for payment-link URL appearance is tracked in [#395](https://github.com/ByteStreams-AI/dialtone/issues/395).

---

## Why a clean start now (historical context from May 5)

Through M1–M10 we shipped at speed, tested locally, and pushed straight to a single cloud Supabase project that doubled as our only environment. That worked while there were no real users. It stopped working on May 4–5 2026:

- Three consecutive PRs (#28, #29, #30) tried to fix the same Vapi `serverMessages` issue. Each one shipped, regressed the live call path, and required the next PR to undo it.
- The fixes were speculative — based on Vapi documentation that turned out not to match Vapi's runtime validator behavior.
- There was no staging environment to catch the breakage before it hit the only cloud project.
- The voice path was broken from end-users' perspective for hours; the manual admin order path stayed working.

The lesson isn't that the changes were wrong (the underlying SMS-not-arriving bug is real). The lesson is that we don't have a place to safely test changes against real Vapi/Stripe/Telnyx infrastructure before they reach production. Until we do, every behavior change against an external API is a coin flip.

---

## Where we actually are (functionally, historical at reset time)

### Working in cloud (verified May 5, 2026)

- **Admin app at `admin.dialtone.menu`** — auth, role-aware routing, menu CRUD, hours, manual orders, order history, branding.
- **Kitchen app at `kitchen.dialtone.menu`** — realtime board, sound alerts, optimistic state transitions.
- **Manual order path** (admin creates order → Stripe Checkout link via SMS → customer pays → webhook flips to paid → kitchen sees order). End-to-end confirmed.
- **Stripe integration** — live mode keys configured, webhook signature verification, three-environment-aware checkout creation.
- **Telnyx SMS dispatch** — live, configured with messaging profile.
- **Knowledge base retrieval** — embeddings, kNN, per-category thresholds, mock-mode fallback.
- **Reservation pipeline** — availability check, double-booking lock, confirmation SMS, scheduled reminders (cron requires manual setup in cloud, see open follow-up #4 in [AGENTS.md](../AGENTS.md)).

### Currently broken in cloud (historical)

- **Voice path** — every test call hits `"Couldn't get assistant"` from Vapi. Bisect issue: **#32**. Telnyx → Vapi handoff is fine, our Edge Function returns 200, Vapi's runtime validator rejects the assistant config. Suspected fields: `endCallFunctionEnabled`, `endCallPhrases`, per-tool `messages` arrays.
- **Voice path SMS dispatch** — the original symptom that motivated the regression chain. `vapi_call_end` never fires because Vapi doesn't deliver `end-of-call-report` to our serverUrl. Fix path requires either a static Vapi assistant binding or a different subscription mechanism. Solved end-to-end as part of #32 + #33 work.

### Tracked technical debt (open follow-ups in [AGENTS.md](../AGENTS.md))

1. ~~Admin chrome branding~~ — DONE
2. Kitchen "Ready" SMS opt-out (M12)
3. ~~Vapi voice integration Path B~~ — DONE
4. Production cron config for reservation reminders (manual one-time)
5. Deploy workflow doesn't push migrations — folded into staging Issue #33
6. ~~Reservation alternative-slot test flake~~ — FIXED in PR #24
7. Stale `pending_payment` orders never auto-cancel (M12 sweeper)

---

## New governance (May 5, 2026)

These rules are in effect now and inherited by future Claude Code sessions via `.claude/projects/.../memory/MEMORY.md`.

1. **The user stages and commits all code.** Claude does NOT run `git add`, `git commit`, or `git push`. Branches, commits, and PR creation are the user's call.
2. **Claude files Issues, not PRs.** Each Issue includes root cause, exact file edits, suggested branch name, suggested commit message, test plan, and rollback notes.
3. **Branch naming convention:** `feat/<topic>`, `fix/<topic>`, `chore/<topic>`. No more milestone prefixes (e.g. `m11-...`); milestones drift, prefixes age.
4. **Two-branch deploy gate** (target state once #31 + #33 land):
   - `main` deploys to **staging** cloud only.
   - `prod` deploys to **production** cloud.
   - Releases are PRs from `main → prod`, gated on a smoke checklist.
   - Both human and Claude must agree the change is bug-free before merging to `prod`.
5. **All testing happens in `main` after deployment to staging.** No more "speculative fix → push → hope it works" against production.

---

## Path to stable production

Order matters. Each step unblocks the next.

### Step 1 — fix the immediate voice-path break (Issue #32)

Bisect the assistant config. Strip the four suspected fields, redeploy, place a call. If connection succeeds, add fields back individually to find the breaking one. This is required to make any further testing meaningful.

### Step 2 — stand up staging (Issue #33)

Separate Supabase project, separate Telnyx number, separate Vapi assistant, Stripe in test mode. Cost: ~$1/mo + Vapi minutes during testing. This is the single highest-ROI mitigation against future regressions.

### Step 3 — split the deploy workflow (Issue #31)

`deploy.yml` becomes branch-aware: `main` → staging, `prod` → production. Branch protection on `prod` requires CI green + linear history. Folds in the migration deploy gap from open follow-up #5.

### Step 4 — Tier 1 production-readiness checklist (Issue #34)

Once steps 1–3 land, the Tier 1 items in #34 become testable:
- Smoke checklist as PR template for `main → prod`
- Documented rollback runbook
- API contract tests for Vapi/Stripe/Telnyx response schemas
- Branch protection on `prod`

### Step 5 — Tier 2 monitoring + alerting (Issue #34)

After a stable two-environment release rhythm:
- Synthetic prod smoke test cron
- Error alerting on Edge Function 5xx
- SLO dashboard

### Step 6 — first paying customer

Only after Tier 1 + Tier 2 are in place. Onboarding the first restaurant before this is in place re-creates today's situation but with a paying customer downstream of every regression.

---

## What is NOT changing

- The codebase itself is sound. M1–M10 deliverables work. The architectural decisions in [developer/dialtone-tech-stack.md](../developer/dialtone-tech-stack.md) and [developer/dialtone-schema.sql](../developer/dialtone-schema.sql) hold up.
- Stripe + Telnyx + Vapi credentials in cloud production stay where they are.
- The `klzznfagrtormretqsgb` Supabase project remains production. Staging will be a NEW second project, not a replacement.
- All milestone definitions in [docs/project-status.md](./project-status.md) and the PRD in [docs/PRD-DialTone-2026-04-17.md](./PRD-DialTone-2026-04-17.md) hold. At the May 5 reset point, M11 was the active milestone; as of the June 4 refresh above, M11 is closed and focus has moved to M12.
- The earlier "resume unfinished M11 testing after Step 1–3" guidance is now historical: those blockers were resolved (#31/#32/#33), #255 was completed/closed, and the remaining work items are tracked as M12 follow-ups.

---

## Current open issues (June 4, 2026)

| # | Title | Tier | Status |
|---|---|---|---|
| 387 | Kitchen Preparing SMS is not retried after Telnyx recovery | M12 follow-up | open |
| 388 | Reservation SMS failures are not surfaced to operators | M12 follow-up | open |
| 389 | Kitchen SMS failures are not surfaced to operators | M12 follow-up | open |
| 390 | Admin reservations view needs an offline indicator | M12 follow-up | open |
| 391 | OpenAI embedding failures should not leak raw error bodies | M12 follow-up | open |
| 392 | Add a repeatable fault-injection path for FR-3 voice 5xx rehearsals | M12 hardening | open |
| 395 | Customer trust concern: SMS payment link URL appearance in SMS | Product trust | open |

---

## What this doc commits to

- **Honesty about the regression.** PRs #28→#30 weren't anyone's idea of good engineering. The fix isn't to pretend it didn't happen; it's to put the safeguards in place that make it not happen again.
- **Mid-project reset, not restart.** Nothing gets thrown away. The work since M1 stands. What changes is how we ship from here.
- **Bias toward staging.** Until staging exists, no further behavior changes against Vapi/Stripe/Telnyx ship to production. Bug fixes for already-broken paths are exceptions, but get extra review.
- **One issue at a time, one PR at a time.** No more bundles like PR #25/#26/#27 that touched five concerns each. Smaller PRs are easier to review, easier to revert, and harder to break in unintended ways.
