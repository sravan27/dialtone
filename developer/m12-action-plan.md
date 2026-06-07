# M12 — Action plan (issue sequencing + PR grouping)

**Status:** Draft (June 6, 2026)
**Companion to:** [docs/project-status.md](../docs/project-status.md) milestone table (M12 row). This doc is how M12 is sequenced into issues and PRs; the milestone row is the scope-of-record.
**Milestone:** M12 Staff + polish + settings.

## TL;DR

**M12 is the inverse of M11.** M11 was a testing gauntlet — mostly *findings*, one PR. M12 is a **build phase**: nearly every line item ships committed code, so it's **many PRs**, grouped by surface. Sequence matters because several items share a Settings shell and a Supabase Storage bucket.

Three corrections to the stale M12 milestone row before planning:

- **`sms_status_updates` opt-out is DONE** (#262 — migration `0040`, Settings toggle, `kitchen_advance_order` gate all shipped). Drop it from the M12 to-do.
- **An Admin Settings surface already exists** (`apps/admin/src/pages/settings/index-page.tsx` edits voice config, tagline, website, specials, status-SMS). The remaining gap is only `locations.tax_rate_bps` + delivery settings.
- **Three line items have no issue** (coverage gaps, below).

## M12 line items → status + issue

| Milestone line item | State | Issue(s) | PR? |
|---|---|---|---|
| Staff invite + role assignment (owner-only) | **DONE** (PRs #417 + #418) | [#263](https://github.com/ByteStreams-AI/dialtone/issues/263) | Merged |
| Order drill-down (items, transcript, payment status) | Not started | [#408](https://github.com/ByteStreams-AI/dialtone/issues/408) | Yes |
| Error handling for payment/voice/retry failures | Not started | [#387](https://github.com/ByteStreams-AI/dialtone/issues/387) [#388](https://github.com/ByteStreams-AI/dialtone/issues/388) [#389](https://github.com/ByteStreams-AI/dialtone/issues/389) [#392](https://github.com/ByteStreams-AI/dialtone/issues/392) | Yes (several) |
| Loading / empty / error-state polish | Not started | [#409](https://github.com/ByteStreams-AI/dialtone/issues/409) | Yes |
| Sentry instrumentation + breadcrumbs | **DONE** (PR #413) | [#188](https://github.com/ByteStreams-AI/dialtone/issues/188) | Merged |
| Admin Settings surface — `tax_rate_bps` + delivery settings | **DONE** (#259, PR #370) | [#410](https://github.com/ByteStreams-AI/dialtone/issues/410) (closed as dup) | — |
| Restaurant branding editor + logo upload bucket | **DONE** (PR #416, migration `0047`) | [#261](https://github.com/ByteStreams-AI/dialtone/issues/261) | Merged |
| `sms_status_updates` opt-out | **DONE** (#262) | — | — |
| RAG threshold tuning + per-restaurant overrides | Not started (data-gated) | [#264](https://github.com/ByteStreams-AI/dialtone/issues/264) [#265](https://github.com/ByteStreams-AI/dialtone/issues/265) | Yes |
| Reservations offline indicator | Not started | [#390](https://github.com/ByteStreams-AI/dialtone/issues/390) | Yes |
| Decimal/currency price input in admin (research) | Not started (research first) | [#414](https://github.com/ByteStreams-AI/dialtone/issues/414) | Research → maybe |
| Per-item voice pronunciation override (`menu_items.spoken_name`) | In review (PR #421, migration `0049`) | [#420](https://github.com/ByteStreams-AI/dialtone/issues/420) | Open |

Related, M12-adjacent (pull in if capacity allows): [#194](https://github.com/ByteStreams-AI/dialtone/issues/194) tagline in SMS signatures, [#208](https://github.com/ByteStreams-AI/dialtone/issues/208) super-admin / multi-restaurant access, [#391](https://github.com/ByteStreams-AI/dialtone/issues/391) OpenAI error-body leak (security hardening).

## Coverage gaps — filed

The three line items that had no issue have now been filed:

1. **Order drill-down** — [#408](https://github.com/ByteStreams-AI/dialtone/issues/408).
2. **Loading / empty / error-state polish** — [#409](https://github.com/ByteStreams-AI/dialtone/issues/409) (umbrella; coordinates with #387–#390 and #391).
3. ~~**Settings: `tax_rate_bps` + delivery settings editor** — [#410](https://github.com/ByteStreams-AI/dialtone/issues/410)~~ **Already shipped** under #259 (PR #370, merged 2026-05-29) as `apps/admin/src/pages/settings/operations-page.tsx`. #410 was filed June 6 as a coverage gap without noticing #259 had landed a week earlier; closed as a duplicate. No work remains.

## PR grouping / phases

Group by surface so each PR is independently reviewable and shippable. Suggested phases:

- **Phase A — Settings build-out** (shares the existing Settings shell) — **COMPLETE**:
  - ~~`tax_rate_bps` + delivery settings editor — #410~~ **DONE** (shipped under #259 / PR #370; #410 closed as dup)
  - ~~Branding editor + logo Storage bucket — #261~~ **DONE** (PR #416, migration `0047`)
  - ~~Staff invite + role assignment — #263~~ **DONE** (PRs #417 backend + #418 UI)
- **Phase B — Observability** (do early; everything after benefits from breadcrumbs) — **COMPLETE**:
  - ~~Sentry into Edge Functions + admin/kitchen — #188~~ **DONE** (PR #413)
- **Phase C — Reliability fixes from M11 rehearsals** (one PR each, small):
  - Kitchen Preparing SMS retry after Telnyx recovery — #387
  - Reservation SMS failure surfacing — #388
  - Kitchen SMS failure surfacing — #389
  - Reservations offline indicator — #390
  - OpenAI error-body leak — #391
  - FR-3 fault-injection path (test infra) — #392
- **Phase D — Polish**:
  - Order drill-down — #408
  - Loading/empty/error-state pass — #409
  - Decimal/currency price input in admin — #414 (**research/feasibility first**; the menu price is already integer cents, NOT a string — this is purely an input-UX question of accepting `19.95` and converting at the form boundary, with storage left unchanged. Implementation only if the write-up green-lights it.)
- **Phase E — RAG tuning** (gated on real voice-call data accumulating):
  - Per-restaurant threshold overrides — #264
  - `knowledge_queries` activity log — #265

## Execution sequence + dependencies

1. ~~File the three gap issues~~ **Done** — #408 (drill-down), #409 (state polish), #410 (tax/delivery settings; later found already shipped under #259 and closed as a dup). Milestone is issue-complete.
2. ~~**Phase B (#188 Sentry) first**~~ **Done** — Sentry wired into Edge Functions + admin/kitchen (PR #413, merged); instrumentation is now in place so later phases ship with breadcrumbs.
3. **Phase A** — the Settings work. **The logo Storage bucket (#261) is the one infra dependency** — provision it + its RLS *with* #261, not separately (see below). Staff invites (#263) may need an invite/email mechanism — confirm before starting.
4. **Phase C** — the rehearsal fixes are small and independent; interleave with A/D as filler. #392 is test-only.
5. **Phase D** — order drill-down + state polish; benefits from Sentry (B) being in place.
6. **Phase E last** — RAG tuning is data-gated; defer until live calls have produced a corpus of real queries.
7. **Per migration**, follow the staging-first `migrate.yml` gate (#261 logo bucket likely needs a migration/policy; the tax/delivery editor needed none — those columns already existed, and it shipped under #259).

## Storage-bucket RLS — fold into #261, don't split

Decision (carried from the branding discussion): the logo Storage bucket's RLS is **intrinsic to #261**, not a separate issue. A bucket without policies is insecure or non-functional, so it ships with the feature. Add these as #261 acceptance criteria:

- Create the logo Storage bucket.
- **RLS**: public **read** (so `logo_url` resolves on anon customer pages); **write/update/delete** restricted to authed `owner`/`manager` staff scoped to their own `restaurant_id`.
- Key objects by `restaurant_id` so the policy can scope on the path.
- Cross-tenant test: a Sui's owner cannot write Rival Ramen's logo path (mirrors the existing cross-tenant pattern in `packages/shared/test/db/`).

A standalone RLS issue is only warranted for a broad cross-cutting audit — that already happened as M11 security verification (#258, closed). These criteria are now recorded as a comment on #261.

## Sign-off / exit to M13

M12 closes when the Settings surface is self-serve (branding + tax/delivery + staff), the M11 reliability fixes are landed or explicitly deferred, Sentry is wired, and the polish pass is done. M13 (production readiness: separate projects already exist, Sentry alert *routing*, first live-restaurant onboarding) picks up from there.
