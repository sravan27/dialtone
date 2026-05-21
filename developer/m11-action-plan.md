# M11 — Action plan (issue sequencing + PR grouping)

**Status:** Draft (May 20, 2026)
**Companion to:** [m11-e2e-test-plan.md](m11-e2e-test-plan.md) — that doc is the test gauntlet (test IDs, pass criteria); this doc is how the work is sequenced into issues and PRs.
**Milestone:** M11 End-to-end testing — see [docs/project-status.md](../docs/project-status.md) milestone table.

## TL;DR

M11 is a **testing gauntlet**, not a build phase. Most of it produces *findings*, not PRs. Of the four M11-tagged issues, **only #258 yields a PR by design**. The other three close via findings logged as issue comments; any bug they surface is split into its own separate issue + fix PR (each issue says so explicitly).

So there is no "group several M11 issues into one PR" move. The grouping that exists:

- **One PR** — #258's committable deliverables (cross-tenant tests + SECURITY DEFINER hardening).
- **Zero PRs** — #255, #256, #257 (operational; close via comments).
- **N fix PRs** — one per real bug found, feeding the M12 fix-list.

## The four M11 issues

| # | Title | Produces a PR? | Closes via |
|---|---|---|---|
| [#255](https://github.com/ByteStreams-AI/dialtone/issues/255) | Failure-mode rehearsals — vendor outages | No (unless a bug is found) | Rehearsal-log comments, one per scenario |
| [#256](https://github.com/ByteStreams-AI/dialtone/issues/256) | Cross-browser + device QA pass | No (unless a bug is found) | Matrix-row checklist comments |
| [#257](https://github.com/ByteStreams-AI/dialtone/issues/257) | Load + concurrency test pass | No — load script is explicitly one-off, not committed | Raw-number result comments |
| [#258](https://github.com/ByteStreams-AI/dialtone/issues/258) | Security verification — RLS + service-role audit | **Yes** — see below | Audit findings (comments) **+ one PR** |

These map 1:1 to the last four line items of the M11 milestone.

## The one PR: #258 Security verification

#258 is the only M11 issue whose acceptance criteria mandate committed code. Scope it as **a single self-contained PR** — test coverage + RPC hardening, no behavior change:

- **Section B** — write the missing cross-tenant 403 integration tests for the 8 audited Edge Functions (`admin_create_manual_order`, `admin_resend_payment_link`, `admin_resend_sms`, `admin_cancel_order`, `admin_resolve_callback`, `kitchen_advance_order`, `knowledge_reindex`, `knowledge_preview`) in `packages/shared/test/db/`. Pattern: the existing `admin_resolve_callback` 403 case in `payment.test.ts`.
- **Section D** — add `set search_path = public` + an explanatory comment to any `SECURITY DEFINER` RPC in `supabase/migrations/` missing them.
- **Sections A + C** — RLS coverage audit and the `grep` service-role boundary audit produce *findings tables posted as comments*, not code. If A or C uncovers an actual gap (a table missing RLS, a service-role leak into `apps/`), that gap becomes its **own** fix PR — do not fold it into the #258 test PR.

PR title suggestion: `test(security): cross-tenant 403 coverage + SECURITY DEFINER hardening (Closes #258)`.

## Execution sequence

Run as one staging testing sweep; close each issue independently.

1. **Prereqs** — complete the prerequisite checklist in [m11-e2e-test-plan.md](m11-e2e-test-plan.md#prerequisites) (cloud secrets, `*_MOCK_MODE=never`, Vapi/Stripe/Telnyx wired). Incomplete prereqs invalidate every run below.
2. **#258 first** — the security audit is the cleanest gate and the only one with a deterministic PR. Land the #258 PR early so the gauntlet runs against an audited codebase.
3. **#257 load/concurrency** — run the contention scripts (reservation double-booking lock, order burst, webhook retry storm, `vapi_call_start` latency). Record raw numbers as comments.
4. **#255 failure-mode rehearsals** — invalidate `TELNYX_API_KEY` / `STRIPE_SECRET_KEY` / `OPENAI_API_KEY` on staging in turn; force a tool 5xx; kill the kitchen WebSocket. Log expected-vs-observed per scenario.
5. **#256 cross-browser/device** — work the matrix (admin on Chrome/Safari/Firefox + mobile; kitchen on Android tablet + iPad; post-payment pages on iOS/Android). Specifically re-probe the [#220](https://github.com/ByteStreams-AI/dialtone/issues/220) `datetime-local` Safari quirk.
6. **Bug triage** — every real bug → its own issue, severity-tagged (S1/S2/S3/S4 per the test plan), linked back to the M11 issue that found it. S1/S2 fixed in flight or in M12; S3/S4 to the M12 fix-list.
7. **Sign-off** — M12 entry is gated on the bug-list being either fixed or explicitly deferred.

## Coverage gap — three M11 steps with no issue

The M11 milestone has 8 line items but only 4 GitHub issues. The first three steps have no dedicated M11-tagged issue:

- **Vapi live-call testing** — no issue. Covered by the Voice phase (`V-*`) of [m11-e2e-test-plan.md](m11-e2e-test-plan.md); track as a test-plan phase, not a GitHub issue.
- **Real-Stripe + real-Telnyx end-to-end smoke** — no issue. Covered by the Payment/SMS phases of the test plan.
- **Reservation reminder cron live-fire** — effectively covered by [#186](https://github.com/ByteStreams-AI/dialtone/issues/186) (enable `pg_cron` + `pg_net` + Vault in prod), though #186 is an Ops issue, not M11-tagged.

Decision needed: either file two thin M11 issues for Vapi-call and Stripe/Telnyx smoke so the milestone is issue-complete, or accept those as test-plan phases tracked only in the test plan. Recommend the latter — they are pure execution with no deliverable, and the test plan already enumerates them.

## What feeds M12

M11's output is a fix-list. Bugs surfaced here route to **M12 Staff + polish + settings**:

- Error-handling improvements for payment/voice/retry failures (M12 line item explicitly cites M11 failure-mode rehearsals).
- Loading / empty / error state polish.
- RAG threshold tuning (deferred from M10, gated on M11 voice-testing findings — see [#264](https://github.com/ByteStreams-AI/dialtone/issues/264)).
