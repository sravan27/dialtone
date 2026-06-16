# DialTone

Multi-tenant SaaS platform that gives restaurants an AI-powered phone ordering and reservation system. A caller reaches the restaurant's number, an AI voice agent takes their food order or books a reservation, and the result flows to the right place: paid orders appear on a real-time kitchen display, reservations land on the host's list with an SMS confirmation and an auto-assigned table.

**Status:** M1–M11 complete (11 of 13 milestones). **M12 (staff + polish + settings) in build.** Shipped so far: self-serve Settings (branding editor + logo Storage bucket, tax/delivery config, staff invites with last-owner guard), Sentry observability across Edge Functions + browser apps, the M11 reliability fixes (#387–#392), and order/state-consistency polish. Several tracks shipped off-roadmap: DoorDash Drive carrier delivery (voice + admin paths, customer SMS, admin cancel/retry), Beverage KDS (per-item station routing + independent dual-console completion, #441/#454), Tap to Pay / Stripe Connect onboarding (#302 — shipped to prod but gated off, no live charges yet), branded per-restaurant payment subdomains (#395), and walk-up reservations + optional-phone manual orders (#457/#458). See [AGENTS.md](AGENTS.md) for full current state and [docs/project-status.md](docs/project-status.md) for milestone-by-milestone tracking.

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
| [supabase/migrations/](supabase/migrations/) | Applied migrations through `0057_manual_order_phone_optional` — full M1–M11 schema, M12 settings/branding/staff, Phase 3 carrier delivery (`carrier_deliveries`), Beverage KDS station routing + dual-console completion (`0051`–`0055`), Tap to Pay MVP + Stripe Connect (`0054`), walk-up + optional-phone reservations/orders (`0056`/`0057`) |
| [supabase/functions/](supabase/functions/) | Edge Functions: Vapi voice path (`vapi_call_start` + ordering + reservation tools + knowledge lookup + callback request), `stripe_webhook` (post-charge carrier accept + Connect `account.updated`), admin ops (`admin_create_manual_order`/`_reservation`, `admin_cancel_order`, `admin_retry_carrier_dispatch`, `admin_resend_payment_link`/`_sms`, `admin_resolve_callback`, `admin_invite_staff`/`_update_staff`), KDS (`kitchen_advance_order` + per-station `kds_advance_station`), Stripe Connect onboarding (`stripe_connect_start`/`_status`/`_terminal_location`) + Tap-to-Pay POS (`pos_connection_token`, `pos_create_payment`), three pg_cron dispatchers (reservation reminders, pending-payment alert + sweeper), knowledge pipeline (`knowledge_reindex`, `knowledge_preview`), DoorDash carrier pipeline (`carrier_quote`, `carrier_quote_for_order`, `carrier_accept_quote`, `carrier_webhook`), plus `_shared/` helpers (CORS preflight, Telnyx SMS, Stripe Checkout + signature, DoorDash JWT minter, Sentry forwarder, env, logged SMS dispatch) |
| [packages/shared/src/voice/](packages/shared/src/voice/) | Shared voice module — prompt renderer, cart math, modifier validation, menu normalization, tz-aware hours helpers, readback generator, knowledge retrieval thresholds + chunking + embeddings |
| [packages/shared/src/payment/](packages/shared/src/payment/) | Stripe Checkout builder, Web Crypto webhook signature verifier, SMS body templates |
| [packages/shared/src/carrier/](packages/shared/src/carrier/) | Carrier provider interface + DoorDash Drive client (HS256 JWT minter, quote/accept/cancel, mock-mode fallback) |
| [packages/shared/src/branding/](packages/shared/src/branding/) | Per-restaurant branding helpers (safe font/color rendering, fallbacks) |
| [packages/shared/src/sentry.ts](packages/shared/src/sentry.ts) | Pure DSN-parse / event-build / PII-scrub logic shared by the Edge + browser Sentry wiring (#188) |
| [apps/admin/](apps/admin/) | Admin dashboard — auth, role-aware routing, menu CRUD (incl. `spoken_name` + station), hours, manual orders, **manual + walk-up reservations**, order history + drill-down, reservation list/timeline with auto-assigned tables + reassignment, Settings (Branding, Tables, Knowledge Base, Staff invites, Payments/Stripe Connect, tax + delivery), customer-facing `/orders/:id/{paid,cancel}` post-payment pages, `/p/<short_code>` payment landing page with tip + driver tip + DoorDash quote |
| [apps/kitchen/](apps/kitchen/) | Kitchen Display System — realtime board, sound alerts, optimistic state transitions. Same app deploys twice via `VITE_KDS_STATION`: the **kitchen** board (`kitchen.dialtone.menu`) and the **beverage/bar** board (`beverage.dialtone.menu`), gated per-restaurant by `beverage_console_enabled` |
| [AGENTS.md](AGENTS.md) | Instructions for AI coding agents working in this repo (conventions, gotchas, open follow-ups) |

The marketing site at [dialtone.menu](https://dialtone.menu) lives in a separate repo (`dialtone_menu/`, Worker `dawn-pine-d058`) and is deployed independently. **Customer-facing post-payment pages do NOT live there** — they're in the admin app at `admin.dialtone.menu`, branded per-restaurant.

## Stack

React 19 + Vite · Supabase (Postgres + Auth + Realtime + RLS + Vault + pg_cron + pg_net + pgvector) · Supabase Edge Functions (Deno) · Vapi + ElevenLabs (voice) · OpenAI `text-embedding-3-small` (knowledge base RAG) · **Telnyx** (SMS — Twilio swapped out May 1, 2026) · Stripe Checkout + Stripe Connect (Standard) onboarding + Stripe Terminal / Tap to Pay (gated off in prod — see [tap-to-pay-status.md](developer/tap-to-pay-status.md)) · DoorDash Drive (carrier delivery — Uber Direct slotted as future provider) · Sentry (error observability) · Cloudflare Workers deployment for admin + kitchen/beverage apps.

See [developer/dialtone-tech-stack.md](developer/dialtone-tech-stack.md) for the rationale behind each choice and what was considered and rejected.

## Testing

| Command | What it does |
|---|---|
| `pnpm test` | Run unit tests with Vitest (no coverage) |
| `pnpm test:coverage` | Run tests with v8 coverage report + 85% gate |
| `pnpm test:integration` | Run integration tests against live local Supabase + Edge Functions. Requires `pnpm supabase start` **and** `pnpm supabase functions serve --no-verify-jwt` running in a second shell |
| `pnpm ci:fast` | Lint + typecheck + unit tests (fast lane) |
| `pnpm ci:full` | Fast lane + coverage gate (mirrors GitHub Actions fast + full lanes; CI additionally runs `test:integration` against Supabase) |
| `pnpm lint` | ESLint across the workspace (zero-warning policy) |

Tests live in `packages/*/test/` and `apps/*/test/` (~788 unit tests currently green). Unit coverage is enforced at 85% on all implemented modules. Integration tests (`packages/shared/test/db/`) exercise schema migrations, RLS, seed validation, the full voice-pipeline ordering scenario suite, the reservation lifecycle (booking + reminder cron + cancel), the carrier delivery pipeline (quote, accept, webhook, admin retry), the knowledge-base RAG retrieval path, and Stripe Connect / Tap-to-Pay flows against the live local Supabase stack. See [developer/testing-action-plan.md](developer/testing-action-plan.md) for the milestone-by-milestone testing strategy.

## Deploy

`main` auto-deploys to **staging** (admin-staging.dialtone.menu, kitchen-staging.dialtone.menu); `prod` auto-deploys to **production** (admin.dialtone.menu, kitchen.dialtone.menu, beverage.dialtone.menu) via release branches. Branded customer payment links resolve through a wildcard Worker Route (`*.pay.dialtone.menu`) served by the admin Worker. All apps run on Cloudflare Workers with Static Assets; the database + Edge Functions are on Supabase Cloud.

Migrations are NOT auto-applied by the deploy workflow — they go through `.github/workflows/migrate.yml` as a manual gate (staging first, prod second) for any PR that touches `supabase/migrations/`.

The full production-release sequence (including `pnpm release:prod`, migration drift detection SQL, post-deploy smoke checks) lives in [developer/dialtone-git-flow.md](developer/dialtone-git-flow.md). The original M8-era operational lessons (three Stripe environments, CORS preflight, auth init, success_url routing) are preserved in [developer/m8-live-demo-checklist.md](developer/m8-live-demo-checklist.md).
