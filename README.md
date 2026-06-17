# DialTone

Multi-tenant SaaS platform that gives restaurants an AI-powered phone ordering and reservation system. A caller reaches the restaurant's number, an AI voice agent takes their food order or books a reservation, and the result flows to the right place: paid orders appear on a real-time kitchen display, reservations land on the host's list with an SMS confirmation and an auto-assigned table.

**Status:** M1–M11 complete (11 of 13 milestones). **M12 (staff + polish + settings) in build.** Shipped to `main`/staging so far: self-serve Settings (branding editor + logo Storage bucket, tax/delivery config, staff invites with last-owner guard), Sentry observability across Edge Functions + browser apps, the M11 reliability fixes (#387–#392), Knowledge Base tuning (per-restaurant retrieval threshold overrides #264 + a query-activity analytics log #265, dietary floor #493), and **order-level discounts** (None/Senior/Veterans/Custom, post-discount tax, Stripe `amount_off` coupon for card — a manual-order counter path plus an operator-gated, self-attested phone-agent path, #487–#490). Several tracks shipped off-roadmap: DoorDash Drive carrier delivery (voice + admin paths, customer SMS, admin cancel/retry), Beverage KDS (per-item station routing + independent dual-console completion, #441/#454), Tap to Pay / Stripe Connect onboarding (#302 — shipped to prod but gated off, no live charges yet), branded per-restaurant payment subdomains (#395), walk-up reservations + optional-phone manual orders (#457/#458), and the #455 platform entitlements foundation plus superadmin tier/override surface. **Migrations through `0063`.** Specced and queued (not yet built): an immutable transaction/billing ledger (#496), a customer self-service Tap-to-Pay kiosk (#503), and richer customer-profile + loyalty capture aimed at a future per-restaurant branded consumer app. See [AGENTS.md](AGENTS.md) for full current state and [docs/project-status.md](docs/project-status.md) for milestone-by-milestone tracking.

## Functional flow

- Functional process flow: [docs/functional-process-flow.md](docs/functional-process-flow.md)
- Production / system architecture: [developer/production-architecture.md](developer/production-architecture.md)
- Branch + release workflow: [developer/dialtone-git-flow.md](developer/dialtone-git-flow.md) (includes the production release checklist + migration drift detection SQL)

## Where things live

| Path | What it is |
|---|---|
| [docs/PRD-DialTone.md](docs/PRD-DialTone.md) | Product requirements — authoritative v1 scope |
| [developer/dialtone-schema.sql](developer/dialtone-schema.sql) | Original schema reference (live schema is in `supabase/migrations/`) |
| [developer/dialtone-schema-notes.md](developer/dialtone-schema-notes.md) | Design decisions behind the schema |
| [developer/dialtone-vapi-prompt.md](developer/dialtone-vapi-prompt.md) | Vapi system prompt + tool schemas |
| [developer/dialtone-tech-stack.md](developer/dialtone-tech-stack.md) | Stack choices and rationale |
| [developer/dialtone-git-flow.md](developer/dialtone-git-flow.md) | Branch policy, deploy targeting, production release checklist |
| [developer/branding.md](developer/branding.md) | Per-restaurant branding system (schema, RPC, render-time fallback rules) |
| [developer/knowledge-tuning.md](developer/knowledge-tuning.md) | Knowledge Base retrieval threshold defaults, per-restaurant overrides, and dietary safety guidance |
| [developer/doordash-drive-plan.md](developer/doordash-drive-plan.md) | Phase 3 carrier delivery integration plan (DoorDash → Uber Direct interface) |
| [developer/dialtone-transaction-pricing.md](developer/dialtone-transaction-pricing.md) | DialTone pricing model + Tap to Pay reconciliation |
| [developer/tap-to-pay-plan.md](developer/tap-to-pay-plan.md) | iOS Tap to Pay (Stripe Terminal) POS rollout plan + TTP-022 Connect webhook runbook |
| [developer/tap-to-pay-status.md](developer/tap-to-pay-status.md) | Tap to Pay single source of truth — milestones M0–M5, `TTP-###` task IDs |
| [developer/m11-action-plan.md](developer/m11-action-plan.md) | M11 issue sequencing + failure-mode rehearsal runbook |
| [developer/m12-action-plan.md](developer/m12-action-plan.md) | M12 issue sequencing + PR grouping |
| [developer/production-architecture.md](developer/production-architecture.md) | Production architecture, including the branded customer payment host (wildcard Worker Route) activation runbook |
| [supabase/migrations/](supabase/migrations/) | Applied migrations through `0063_entitlements_foundation` — full M1–M11 schema, M12 settings/branding/staff, Phase 3 carrier delivery (`carrier_deliveries`), Beverage KDS station routing + dual-console completion (`0051`–`0055`), Tap to Pay MVP + Stripe Connect (`0054`), walk-up + optional-phone reservations/orders (`0056`/`0057`), Knowledge Base query-activity log (`0058`) + per-restaurant threshold overrides (`0059`) + dietary floor (`0060`), order-level discounts (`0061`) with finalize-RPC signature cleanup (`0062`), and platform tier/entitlement foundation (`0063`) |
| [supabase/functions/](supabase/functions/) | Edge Functions: Vapi voice path (`vapi_call_start` + ordering + reservation tools + knowledge lookup + callback request + `vapi_apply_discount`), `stripe_webhook` (post-charge carrier accept + Connect `account.updated`; discounts ride the order's `amount_off` coupon), admin ops (`admin_create_manual_order` — now discount-aware, `_reservation`, `admin_cancel_order`, `admin_retry_carrier_dispatch`, `admin_resend_payment_link`/`_sms`, `admin_resolve_callback`, `admin_invite_staff`/`_update_staff`), platform ops (`platform_list_restaurants`, `platform_set_tier`, `platform_set_override`), KDS (`kitchen_advance_order` + per-station `kds_advance_station`), Stripe Connect onboarding (`stripe_connect_start`/`_status`/`_terminal_location`) + Tap-to-Pay POS (`pos_connection_token`, `pos_create_payment`), three pg_cron dispatchers (reservation reminders, pending-payment alert + sweeper), knowledge pipeline (`knowledge_reindex`, `knowledge_preview`, `vapi_lookup_knowledge` — per-restaurant thresholds + a `knowledge_queries` analytics log), DoorDash carrier pipeline (`carrier_quote`, `carrier_quote_for_order`, `carrier_accept_quote`, `carrier_webhook`), plus `_shared/` helpers (CORS preflight, Telnyx SMS, Stripe Checkout + signature + `amount_off` coupon, DoorDash JWT minter, Sentry forwarder, env, logged SMS dispatch) |
| [packages/shared/src/voice/](packages/shared/src/voice/) | Shared voice module — prompt renderer, cart math (incl. cart-level discount state + post-discount totals), modifier validation, menu normalization, tz-aware hours helpers, readback generator, knowledge retrieval (per-restaurant thresholds + chunking + embeddings) |
| [packages/shared/src/payment/](packages/shared/src/payment/) | Stripe Checkout builder, Web Crypto webhook signature verifier, SMS body templates, and the order-discount math (`discounts.ts` — server-side `discount_cents` derivation, post-discount tax, total breakdown) |
| [packages/shared/src/carrier/](packages/shared/src/carrier/) | Carrier provider interface + DoorDash Drive client (HS256 JWT minter, quote/accept/cancel, mock-mode fallback) |
| [packages/shared/src/branding/](packages/shared/src/branding/) | Per-restaurant branding helpers (safe font/color rendering, fallbacks) |
| [packages/shared/src/entitlements.ts](packages/shared/src/entitlements.ts) | Tier → feature entitlement matrix and resolver (`isEntitled`, `isFeatureActive`) |
| [packages/shared/src/sentry.ts](packages/shared/src/sentry.ts) | Pure DSN-parse / event-build / PII-scrub logic shared by the Edge + browser Sentry wiring (#188) |
| [apps/admin/](apps/admin/) | Admin dashboard — auth, role-aware routing, menu CRUD (incl. `spoken_name` + station), hours, manual orders (with **discount** type/percent/comment + post-discount summary), **manual + walk-up reservations**, order history + drill-down, reservation list/timeline with auto-assigned tables + reassignment, Settings (Branding, Tables, Knowledge Base + retrieval-threshold tuning, Staff invites, Payments/Stripe Connect, phone-agent discount config, tax + delivery), customer-facing `/orders/:id/{paid,cancel}` post-payment pages, `/p/<short_code>` payment landing page with tip + driver tip + DoorDash quote + discount line |
| [apps/kitchen/](apps/kitchen/) | Kitchen Display System — realtime board, sound alerts, optimistic state transitions. Same app deploys twice via `VITE_KDS_STATION`: the **kitchen** board (`kitchen.dialtone.menu`) and the **beverage/bar** board (`beverage.dialtone.menu`), gated per-restaurant by `beverage_console_enabled` |
| [apps/superadmin/](apps/superadmin/) | Platform superadmin app — platform-admin sign-in, restaurant list, tier/trial controls, entitlement matrix, and sparse per-feature overrides |
| [AGENTS.md](AGENTS.md) | Instructions for AI coding agents working in this repo (conventions, gotchas, open follow-ups) |

The marketing site at [dialtone.menu](https://dialtone.menu) lives in a separate repo (`dialtone_menu/`, Worker `dawn-pine-d058`) and is deployed independently. **Customer-facing post-payment pages do NOT live there** — they're in the admin app at `admin.dialtone.menu`, branded per-restaurant.

## Stack

React 19 + Vite · Supabase (Postgres + Auth + Realtime + RLS + Vault + pg_cron + pg_net + pgvector) · Supabase Edge Functions (Deno) · Vapi + ElevenLabs (voice) · OpenAI `text-embedding-3-small` (knowledge base RAG) · **Telnyx** (SMS — Twilio swapped out May 1, 2026) · Stripe Checkout + Stripe Connect (Standard) onboarding + Stripe Terminal / Tap to Pay (gated off in prod — see [tap-to-pay-status.md](developer/tap-to-pay-status.md)) · DoorDash Drive (carrier delivery — Uber Direct slotted as future provider) · Sentry (error observability) · Cloudflare Workers deployment for admin + kitchen/beverage apps.

See [developer/dialtone-tech-stack.md](developer/dialtone-tech-stack.md) for the rationale behind each choice and what was considered and rejected.

## Local development

Prerequisites: Node + **pnpm** (`pnpm@10`, pinned) and **Docker** (for the local Supabase stack). The whole platform runs locally — Stripe, Telnyx, OpenAI, and DoorDash each fall back to deterministic **mock mode** when their keys are unset, so the full ordering/payment/voice pipeline works offline.

1. **Install:** `pnpm install`
2. **Start Supabase** (Postgres + Auth + Storage + Edge runtime; needs Docker): `pnpm supabase start`
3. **Serve Edge Functions** in a second shell — JWT verification off, since Vapi/Stripe webhooks don't send a Supabase JWT: `pnpm supabase functions serve --no-verify-jwt`
4. **Reset DB + migrations + seed:** `pnpm db:reset` — seeds **two restaurants** (Sui's Sushi + Rival Ramen) so cross-tenant RLS tests have a second tenant.
5. **Run an app:** `pnpm dev:admin` (admin dashboard), `pnpm dev:kitchen` (kitchen/beverage board), or `pnpm dev:superadmin` (platform entitlements surface; local login `platform@dialtone.test` / `DevPassword1!` after `pnpm db:reset`).

Optional vendor keys (Stripe / Telnyx / OpenAI / DoorDash) go in `supabase/.env.local` (gitignored) and are passed to functions via `--env-file`; leave them unset to stay in mock mode. Regenerate DB types after a migration with `pnpm supabase gen types typescript --local > packages/shared/src/supabase/types.ts` (the file is committed). Before opening a PR run `pnpm ci:fast` (lint + typecheck + unit) and, with the stack up, `pnpm test:integration`.

See [AGENTS.md](AGENTS.md) for the full tooling + conventions reference (Supabase CLI pinning, Edge Function env-var rules, money/RLS invariants, the branch + release flow).

## Testing

| Command | What it does |
|---|---|
| `pnpm test` | Run unit tests with Vitest (no coverage) |
| `pnpm test:coverage` | Run tests with v8 coverage report + 85% gate |
| `pnpm test:integration` | Run integration tests against live local Supabase + Edge Functions. Requires `pnpm supabase start` **and** `pnpm supabase functions serve --no-verify-jwt` running in a second shell |
| `pnpm ci:fast` | Lint + typecheck + unit tests (fast lane) |
| `pnpm ci:full` | Fast lane + coverage gate (mirrors GitHub Actions fast + full lanes; CI additionally runs `test:integration` against Supabase) |
| `pnpm lint` | ESLint across the workspace (zero-warning policy) |

Tests live in `packages/*/test/` and `apps/*/test/` (~831 unit tests currently green). Unit coverage is enforced at 85% on all implemented modules. Integration tests (`packages/shared/test/db/`) exercise schema migrations, RLS, seed validation, the full voice-pipeline ordering scenario suite, the reservation lifecycle (booking + reminder cron + cancel), the carrier delivery pipeline (quote, accept, webhook, admin retry), the knowledge-base RAG retrieval path, order-level discounts (cash + card/Stripe + voice apply), and Stripe Connect / Tap-to-Pay flows against the live local Supabase stack. See [developer/testing-action-plan.md](developer/testing-action-plan.md) for the milestone-by-milestone testing strategy.

## Deploy

`main` auto-deploys to **staging** (admin-staging.dialtone.menu, kitchen-staging.dialtone.menu, superadmin-staging.dialtone.menu); `prod` auto-deploys to **production** (admin.dialtone.menu, kitchen.dialtone.menu, beverage.dialtone.menu, superadmin.dialtone.menu) via release branches. Branded customer payment links resolve through a wildcard Worker Route (`*.pay.dialtone.menu`) served by the admin Worker. All apps run on Cloudflare Workers with Static Assets; the database + Edge Functions are on Supabase Cloud.

Migrations are NOT auto-applied by the deploy workflow — they go through `.github/workflows/migrate.yml` as a manual gate (staging first, prod second) for any PR that touches `supabase/migrations/`.

The full production-release sequence (including `pnpm release:prod`, migration drift detection SQL, post-deploy smoke checks) lives in [developer/dialtone-git-flow.md](developer/dialtone-git-flow.md). The original M8-era operational lessons (three Stripe environments, CORS preflight, auth init, success_url routing) are preserved in [developer/m8-live-demo-checklist.md](developer/m8-live-demo-checklist.md).
