# DialTone - Project Status

**Project Start:** April 17, 2026
**Last Update:** May 1, 2026
**Current Status:** M8 code complete + SMS provider swapped from Twilio to Telnyx. Operational live-vendor validation pending (see `github/ISSUES/008-m8-end-to-end-demo.md`).
**Milestones Complete:** 8 of 12
**Test Suite:** 188 unit tests + 68 integration tests green (`pnpm ci:fast` passes; `pnpm ci:full` full-lane passes against live Supabase + functions stack)
**Dependencies:** pnpm workspace installed and locked (`pnpm-lock.yaml` present)

---

## Milestone Summary

- Completed: PRD v1.0 authored (`docs/PRD-DialTone-2026-04-17.md`) — full product scope defined.
- Completed: Database schema designed (`developer/dialtone-schema.sql`) with schema notes (`developer/dialtone-schema-notes.md`).
- Completed: Tech stack rationale documented (`developer/dialtone-tech-stack.md`).
- Completed: Vapi agent prompt + tool contracts documented (`developer/dialtone-vapi-prompt.md`).
- Completed: Roadmap sequenced (`roadmap.md`) — MVP (M1–M8), v1.0 (M9–M11), v1.1 (M12).
- Completed: Coming-soon landing page — live at https://dialtone.menu, deployed to Cloudflare Workers. Source now lives in the separate `dialtone_menu/` repo.
- Completed: M1 scaffolding — pnpm workspace initialized with `apps/admin`, `apps/kitchen`, and `packages/shared`; both apps build successfully with React 19 + Vite + Tailwind baseline and Sentry initialization.
- Completed: Shared package baseline — shared Supabase browser client factory, utility helpers, and placeholder database types scaffolded for replacement with generated Supabase types in M3.
- Completed: M2 CI/CD foundation — ESLint (flat config, TypeScript + React plugins), Vitest with coverage-v8 and 85% gate, and `.github/workflows/ci.yml` with fast lane (lint + typecheck + unit) and full lane (coverage-gated) configured.
- Completed: M3 Supabase + seed data — local Supabase CLI installed, `supabase/migrations/0001_initial.sql` (full schema + pgvector), `supabase/migrations/0002_realtime.sql`, `supabase/seed.sql` (Sui's Sushi + Rival Ramen), `packages/shared/src/supabase/types.ts` generated, integration smoke/RLS tests added.
- Completed: M4 Admin v0.9 — Supabase Auth sign-in/session/sign-out, role-aware routing (owner/manager/staff), menu CRUD with modifier groups and options, operating hours grid, order history with status filter + detail panel + cancel, manual order entry (`source='manual'`, `status='paid'`). Zod v4 schemas, format helpers, role matrix, and 50-test unit suite. `pnpm ci:fast` green.
- Completed: M6 Voice pipeline — six Vapi-facing Edge Functions (`supabase/functions/vapi_*/`), shared voice module (`packages/shared/src/voice/`) containing the prompt template renderer, tool catalog, cart math, modifier validation, menu normalization, readback composer, and hours formatter, plus a `finalize_voice_order` SQL function that inserts the order tree atomically. Tax moved to `locations.tax_rate_bps` via migration `0004_location_tax.sql`. 60 integration tests cover the ordering scenario suite end-to-end. Reservation and KB tool endpoints intentionally deferred to M9/M10; the prompt renderer exercises those branches already.
- Completed: M7 Stripe + SMS wiring — shared payment module (`packages/shared/src/payment/`: Checkout Session builder, Web Crypto webhook signature verifier, SMS templates); shared Edge Function helpers for Stripe / Twilio / `sms_messages`-logging SMS dispatch; new `stripe_webhook` (signature + idempotency + pending→paid transition) and `admin_create_manual_order` (cash or card path, JWT-auth-gated) Edge Functions; `vapi_finalize_order` now creates a real Stripe Checkout Session (or mock when `STRIPE_SECRET_KEY` unset) and persists the hosted URL on the order; `vapi_call_start` is idempotent on `vapi_call_id` so Vapi retries don't wipe in-progress carts; `vapi_call_end` dispatches payment-link SMS on `order_placed`. Payment-method toggle (`cash` / `card`) on the admin New Order page, backed by new `finalize_cash_order` and `create_pending_card_order` RPCs. Schema additions via migration `0006_m7_payments.sql`: `orders.payment_method`, `orders.created_by_staff_id`, `orders.stripe_payment_url`, `payment_events.kind` + shape-check. Admin Settings > Payments placeholder with Stripe Connect status badge (full onboarding flow deferred to M11). 188 unit tests + 68 integration tests green.
- Completed: M8 End-to-end demo (code half) — `wrangler.toml` for admin + kitchen (Workers with Static Assets, SPA routing), `wrangler@4.83.0` dep, deploy scripts, `.github/workflows/deploy.yml`, `checkout.session.expired → failed` integration test, post-MVP backlog issue.

---

## Current Focus

M9 is next: Reservations — voice reservation booking (`check_availability`, `create_reservation`, `cancel_reservation`), anti-double-booking transactional lock, reservation management views in admin, confirmation + reminder SMS.

Pending operational steps from M8 (blocked on vendor accounts — see `github/ISSUES/008-m8-end-to-end-demo.md`):
- Cloud Supabase project provisioned + migrations applied + Edge Function secrets set
- Stripe Connect platform account + Telnyx 10DLC brand/campaign/messaging-profile + Vapi assistant wired to cloud URLs
- Custom domains `admin.dialtone.menu` + `kitchen.dialtone.menu` bound in Cloudflare Workers dashboard
- GitHub Actions secrets set; `workflow_dispatch` on `deploy.yml` triggered

## Recently Completed

- SMS provider swapped Twilio → Telnyx (May 1, 2026). New `_shared/telnyx.ts` (Bearer auth, JSON `POST /v2/messages`, `messaging_profile_id` preferred over `from`); `_shared/twilio.ts` removed. Env vars: `TELNYX_API_KEY`, `TELNYX_MESSAGING_PROFILE_ID`, `TELNYX_FROM_NUMBER`, `TELNYX_MOCK_MODE`. Mock mode preserved (id prefix `TX_mock_`). Sui's Sushi seeded with the Telnyx DID `+16296001047`. `sms_messages.twilio_sid` / `twilio_status` columns kept under their historical names — provider-agnostic in meaning, no rename migration. `pnpm ci:fast` green.
- M8 End-to-end demo (code half) delivered: `wrangler.toml` for admin + kitchen, `deploy.yml` workflow, `checkout.session.expired → failed` integration test, post-MVP backlog in `github/ISSUES/008-m8-end-to-end-demo.md`. `pnpm ci:fast` green (Apr 19, 2026).
- M7 Stripe + SMS wiring delivered (Apr 19, 2026). Shared payment module (`packages/shared/src/payment/`) with Checkout Session builder + Stripe form-body encoder, Web Crypto–backed webhook signature verifier, and SMS body templates. Edge Function shared helpers (`_shared/stripe.ts`, `_shared/telnyx.ts` [originally `_shared/twilio.ts`, swapped May 1], `_shared/sms.ts`) with deterministic mock-mode when `STRIPE_SECRET_KEY` / `TELNYX_API_KEY` are unset. New Edge Functions: `stripe_webhook` (signature verification, idempotency via UNIQUE on `payment_events.stripe_event_id`, `checkout.session.completed` → `paid`, `payment_intent.payment_failed` → `failed`) and `admin_create_manual_order` (JWT-auth-gated; cash path calls `finalize_cash_order()` RPC at `status='paid'` + `payment_events(kind='cash_at_counter')`, card path calls `create_pending_card_order()` RPC then Stripe + SMS). `vapi_finalize_order` now creates a real Checkout Session and persists `stripe_payment_url`; `vapi_call_start` is idempotent on `vapi_call_id` (retries don't wipe carts); `vapi_call_end` dispatches the payment-link SMS on `order_placed`. Migration `0006_m7_payments.sql`: new `payment_method` + `payment_event_kind` enums, `orders.payment_method` / `orders.created_by_staff_id` / `orders.stripe_payment_url`, `payment_events.kind` + shape-check. Admin New Order page gained a payment-method radio; Admin Settings > Payments page stubs Stripe Connect onboarding (full UI in M11). 188 unit tests + 68 integration tests green.
- M6 Voice pipeline delivered (Apr 19, 2026). Six Edge Functions under `supabase/functions/`: `vapi_call_start` renders the per-call prompt + tool list, `vapi_get_menu` returns the normalized menu, `vapi_add_item` validates modifier selections and appends to an in-call cart persisted on `voice_calls.raw_payload`, `vapi_remove_last_item` pops the last line, `vapi_finalize_order` writes the order tree atomically via the new `finalize_voice_order()` SQL function (migration `0005_finalize_voice_order_fn.sql`) and returns the spoken readback + a deterministic Stripe placeholder URL (`https://buy.stripe.test/pending/{order_id}`), and `vapi_call_end` patches the `voice_calls` row. Tax moved to `locations.tax_rate_bps` (migration `0004_location_tax.sql`, seeded at 1025 bps = 10.25%). 60 integration tests cover the ordering scenario suite end-to-end. 136 unit tests cover pure logic (prompt renderer branches, cart math, modifier validation, menu normalization, spoken-number formatting, hours formatting).
- M5 Kitchen tablet v1.0 delivered and manually validated on a real tablet: authenticated staff sign-in, realtime `paid` order intake, sound alerts, unread indicator, optimistic `New` -> `Preparing` -> `Ready` -> `Completed` progression, reconnect handling, and touch-first manual QA all verified (Apr 19, 2026).
- M5 kitchen tablet implementation started: `apps/kitchen/src/app.tsx` now renders an authenticated staff-only kitchen board backed by Supabase Realtime, optimistic order advancement, connection-state badges, unread paid-order alerts, and a detail panel with line items (Apr 19, 2026).
- M4 Admin v0.9 delivered: `apps/admin/src/` fully implemented — auth context, role guards, menu/hours/orders pages, manual order entry, UI primitives, Zod schemas, format helpers, role matrix. 50 unit tests; `pnpm ci:fast` green (Apr 18, 2026).
- M3 Supabase + seed data delivered: `supabase/` initialized with schema migration, Realtime migration, Sui's Sushi seed, generated `types.ts`, and integration test suite (`smoke.test.ts`, `rls.test.ts`). Supabase CLI pinned as workspace dev dependency (Apr 18, 2026).
- M2 CI/CD foundation delivered: `eslint.config.mjs`, `vitest.config.ts`, `packages/shared/test/shared.test.ts` (3 passing unit tests), and `.github/workflows/ci.yml` added. Both `pnpm ci:fast` and `pnpm ci:full` pass locally (Apr 18, 2026).
- M1 scaffolding delivered and verified with `pnpm check` and `pnpm build` (Apr 18, 2026).
- Root workspace config, both frontend apps, and the shared package were added to the repo (Apr 18, 2026).

---

## Roadmap Progress

Reference: `roadmap.md`

Step tracking convention in `Detailed Steps`:
- `[x]` complete
- `[ ]` not started / in progress
- `[ ] (Deferred -> M#)` blocked now and intentionally deferred to a later milestone

| Milestone | Description | Status | Notes | Steps |
|-----------|-------------|--------|-------|----------------|
| M1 | Scaffolding | [x]&nbsp;Complete | Workspace + app scaffold | - [x] Init pnpm workspace for `apps/admin`, `apps/kitchen`, and `packages/shared`.<br>- [x] Scaffold React 19 + Vite apps with Tailwind baseline.<br>- [x] Add shared exports (`utils`, `sentry`, `supabase`).<br>- [x] Configure TypeScript and per-package `typecheck` / `build` scripts.<br>- [x] Validate with `pnpm check` and `pnpm build`. |
| M2 | CI/CD foundation | [x]&nbsp;Complete | Lint, test, coverage lanes | - [x] Add ESLint flat config + `pnpm lint`.<br>- [x] Add Vitest + coverage config with 85% gate.<br>- [x] Add baseline unit tests for shared logic.<br>- [x] Add GitHub Actions fast lane (`lint + typecheck + unit`).<br>- [x] Add full lane (coverage gate + artifact upload).<br>- [x] Verify with `pnpm ci:fast` and `pnpm ci:full`. |
| M3 | Supabase + seed data | [x]&nbsp;Complete | Schema + seed + types | - [x] Create dev Supabase project and store credentials securely.<br>- [x] Apply `developer/dialtone-schema.sql`.<br>- [x] Enable extensions (`pgvector`) and verify objects.<br>- [x] Seed Sui's Sushi menu, modifiers, hours, users, delivery settings.<br>- [x] Enable Realtime for `orders`, `order_items`, `order_item_modifiers`.<br>- [x] Generate DB types (`supabase gen types`) and replace placeholders.<br>- [x] Smoke-test CRUD + RLS with seeded users. |
| M4 | Admin v0.9 | [x]&nbsp;Complete | Auth + menu + order entry | - [x] Implement Supabase Auth (sign-in/session/sign-out).<br>- [x] Build menu CRUD (categories, items, modifier groups/options).<br>- [x] Add restaurant hours management.<br>- [x] Add manual order entry flow.<br>- [x] Add order history with filters and status.<br>- [x] Enforce owner/manager/staff role access.<br>- [x] Add tests for critical forms and validations. |
| M5 | Kitchen tablet v1.0 | [x]&nbsp;Complete | Board + realtime + alerts delivered and tablet-validated | - [x] Implement board columns (`New`, `Preparing`, `Ready`).<br>- [x] Subscribe via Supabase Realtime with `restaurant_id` scope.<br>- [x] Add audible alert + visual badge for new paid orders.<br>- [x] Implement tap-to-advance status with optimistic UI.<br>- [x] Add reconnect handling for unstable Wi-Fi.<br>- [x] Validate touch-first UX on budget Android tablets. |
| M6 | Voice pipeline | [x]&nbsp;Complete | Edge functions + Vapi | - [x] Create Edge Functions for call start/end lifecycle (`vapi_call_start`, `vapi_call_end`).<br>- [x] Implement ordering tools (`vapi_get_menu`, `vapi_add_item`, `vapi_remove_last_item`, `vapi_finalize_order`).<br>- [x] Publish Vapi tool schemas (`packages/shared/src/voice/tools.ts`) + per-endpoint request validators.<br>- [x] Render per-restaurant prompt context at call start (tone, hours, menu summary, reservations flag, KB flag).<br>- [x] Enforce tool-first constraints — `finalize_voice_order()` SQL is the single source of truth for totals; Stripe link is a deterministic placeholder until M7.<br>- [x] Run ordering scenario suite (`packages/shared/test/db/voice.test.ts`, 16 tests against live Supabase). |
| M7 | Stripe + SMS wiring | [x]&nbsp;Complete | Connect + webhooks + SMS | - [x] Stripe Connect onboarding placeholder in admin (Settings > Payments) with status badge; full flow deferred to M11.<br>- [x] Generate Checkout Session at finalization (voice + admin-card) and persist `stripe_checkout_session_id` + `stripe_payment_url`.<br>- [x] `stripe_webhook` Edge Function with HMAC signature verification (`STRIPE_WEBHOOK_SECRET`) + idempotency via UNIQUE `payment_events.stripe_event_id`.<br>- [x] Move order status `pending_payment` -> `paid` on `checkout.session.completed`; `failed` on `payment_intent.payment_failed` / `checkout.session.expired`.<br>- [x] Twilio SMS for payment links via `dispatchSms` helper (mock mode in dev); `sms_messages` row logged per outbound send.<br>- [x] `admin_create_manual_order` Edge Function with `payment_method` of `'cash'` or `'card'`; cash path writes `payment_events(kind='cash_at_counter')` audit row.<br>- [x] `vapi_call_start` idempotent on `vapi_call_id` (retries preserve in-progress cart).<br>- [x] Integration tests: webhook signature + idempotency, cash+card manual flows, call_start retry, voice Stripe flow.<br>- [ ] (Deferred -> M8) Live end-to-end validation against Stripe live keys + Telnyx 10DLC-registered messaging profile. |
| M8 | End-to-end demo | [~]&nbsp;Code&nbsp;complete | Deploy config done; live validation pending vendors | - [x] `wrangler.toml` for admin + kitchen; `deploy.yml` workflow; deploy scripts.<br>- [x] `checkout.session.expired → failed` failure-mode integration test.<br>- [x] Post-MVP backlog: `github/ISSUES/008-m8-end-to-end-demo.md`.<br>- [ ] Cloud infra + vendor accounts wired (see issue).<br>- [ ] Execute full path: inbound call -> order -> SMS -> kitchen board.<br>- [ ] Validate failure modes against live Stripe test account.<br>- [ ] Record demo walkthrough. |
| M9 | Reservations | [ ]&nbsp;Not&nbsp;started | Reservation voice/admin/SMS | - [ ] Add reservation intent routing in voice flow.<br>- [ ] Implement `check_availability`, `create_reservation`, `cancel_reservation`.<br>- [ ] Enforce anti-double-booking transactional lock strategy.<br>- [ ] Build reservation management views in admin.<br>- [ ] Send confirmation and reminder SMS.<br>- [ ] Validate reservation conflicts and edge cases. |
| M10 | Knowledge Base (RAG) | [ ]&nbsp;Not&nbsp;started | Index + retrieval + preview | - [ ] Add knowledge source CRUD in admin.<br>- [ ] Implement chunk + embedding reindex pipeline (`text-embedding-3-small`).<br>- [ ] Store vectors in `knowledge_chunks` with metadata.<br>- [ ] Implement `lookup_knowledge` retrieval with thresholding.<br>- [ ] Enforce answer-only-on-retrieval policy.<br>- [ ] Add admin Q&A preview and query activity log.<br>- [ ] Test retrieval quality and fallback behavior.<br>- [ ] (Deferred -> M11) Tune retrieval thresholds after staff workflow QA. |
| M11 | Staff + polish + settings | [ ]&nbsp;Not&nbsp;started | Staff flow + UX hardening + self-serve metadata | - [ ] Build staff invite + role assignment flows (owner-only).<br>- [ ] Add order drill-down (items, transcript reference, payment status).<br>- [ ] Improve error handling for payment/voice/retry failures.<br>- [ ] Improve loading, empty, and error states.<br>- [ ] Add instrumentation and breadcrumbs for operations.<br>- [ ] **Admin Settings surface** — edit `locations.tax_rate_bps`, delivery settings (enabled/radius/fee/minimum), `reservation_rules` (party size / lead time / slot interval / reminder window), and voice agent config (`restaurants.voice_agent_tone` + `voice_agent_greeting` override).<br>- [ ] **Restaurant branding** — apply `developer/planned-migrations/m11-restaurant-branding.sql` (adds `logo_url`, `brand_color`, `tagline`), then build branding editor in admin. Logo upload targets a Supabase Storage bucket (bucket provisioning part of this milestone).<br>- [ ] Run cross-browser/device QA pass.<br>- [ ] Note: dining-tables CRUD is owned by M9 (reservations), not M11 — M11 inherits it. |
| M12 | Production readiness | [ ]&nbsp;Not&nbsp;started | Staging/prod + launch ops | - [ ] Provision separate staging and production Supabase projects.<br>- [ ] Configure environment-specific secrets (Vapi/Telnyx/Stripe/OpenAI).<br>- [ ] Run security verification (RLS coverage + service role boundaries).<br>- [ ] Execute load and concurrency tests for orders/reservations.<br>- [ ] Configure Sentry alerts and runbook links.<br>- [ ] Onboard first live restaurant and run go-live checklist.<br>- [ ] Define rollback and incident response cadence. |

---

## Deployment Target (resolved Apr 19, 2026)

Frontend hosting is **Cloudflare Workers with Static Assets**, domain is **`dialtone.menu`**. PRD, `developer/dialtone-tech-stack.md`, and this file are now aligned — no outstanding discrepancy.

- `dialtone.ai` was unavailable at registration, so the product is registered as `dialtone.menu`.
- Coming-soon landing page is live at [dialtone.menu](https://dialtone.menu) on Cloudflare Workers (source in the separate `dialtone_menu/` repo).
- App subdomains `kitchen.dialtone.menu` and `admin.dialtone.menu` have `wrangler.toml` configs ready; custom domain binding in the Cloudflare Workers dashboard is a one-time step during M8 operational setup.
- Vercel was considered during tech-stack design and rejected — rationale retained in `developer/dialtone-tech-stack.md` under "What was considered and rejected."

---

## Source Of Truth

- Agent-facing technical context: `AGENTS.md`
- Product scope: `docs/PRD-DialTone-2026-04-17.md`
- Project status and milestones: `docs/project-status.md` (this file)
- Data model: `developer/dialtone-schema.sql`
- Schema design decisions: `developer/dialtone-schema-notes.md`
- Voice agent behavior + tool contracts: `developer/dialtone-vapi-prompt.md`
- Stack + deployment rationale: `developer/dialtone-tech-stack.md`
- Testing milestones and coverage gates: `developer/testing-action-plan.md`
- Active roadmap: `roadmap.md`
- Functional process flow diagram: `docs/functional-process-flow.md`
- Technical system architecture diagram: `developer/architecture-diagram.md`
