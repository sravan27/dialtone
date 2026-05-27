# DialTone

Multi-tenant SaaS platform that gives restaurants an AI-powered phone ordering and reservation system. A caller reaches the restaurant's number, an AI voice agent takes their food order or books a reservation, and the result flows to the right place: paid orders appear on a real-time kitchen display, reservations land on the host's list with an SMS confirmation and an auto-assigned table.

**Status:** M1–M10 complete. M11 (end-to-end testing) at 5/7 — reservation reminder cron live-fire verified in production 2026-05-25 (cron flips `confirmed` → `reminded`, dispatches SMS), security + RLS audit closed, load + concurrency closed, Vapi live calls + real-Stripe + real-Telnyx smokes done. Remaining: failure-mode rehearsals (#255) and formal cross-browser/device QA pass (#256). Phase 3 DoorDash Drive carrier delivery shipped end-to-end (voice + admin paths, customer SMS, admin cancellation with $5-fee warning, admin retry for stuck post-charge dispatches). See [AGENTS.md](AGENTS.md) for full current state and [docs/project-status.md](docs/project-status.md) for milestone-by-milestone tracking.

## Functional flow

- Functional process flow: [docs/functional-process-flow.md](docs/functional-process-flow.md)
- Technical system architecture: [developer/architecture-diagram.md](developer/architecture-diagram.md)
- Branch + release workflow: [developer/dialtone-git-flow.md](developer/dialtone-git-flow.md) (includes the production release checklist + migration drift detection SQL)

## Where things live

| Path | What it is |
|---|---|
| [docs/PRD-DialTone-2026-04-17.md](docs/PRD-DialTone-2026-04-17.md) | Product requirements — authoritative v1 scope |
| [developer/dialtone-schema.sql](developer/dialtone-schema.sql) | Original schema reference (live schema is in `supabase/migrations/`) |
| [developer/dialtone-schema-notes.md](developer/dialtone-schema-notes.md) | Design decisions behind the schema |
| [developer/dialtone-vapi-prompt.md](developer/dialtone-vapi-prompt.md) | Vapi system prompt + tool schemas |
| [developer/dialtone-tech-stack.md](developer/dialtone-tech-stack.md) | Stack choices and rationale |
| [developer/dialtone-git-flow.md](developer/dialtone-git-flow.md) | Branch policy, deploy targeting, production release checklist |
| [developer/branding.md](developer/branding.md) | Per-restaurant branding system (schema, RPC, render-time fallback rules) |
| [developer/doordash-drive-plan.md](developer/doordash-drive-plan.md) | Phase 3 carrier delivery integration plan (DoorDash → Uber Direct interface) |
| [developer/dialtone-transaction-pricing.md](developer/dialtone-transaction-pricing.md) | DialTone pricing model + Tap to Pay reconciliation |
| [developer/tap-to-pay-plan.md](developer/tap-to-pay-plan.md) | iOS Tap to Pay (Stripe Terminal) POS rollout plan |
| [developer/m11-action-plan.md](developer/m11-action-plan.md) | M11 issue sequencing + failure-mode rehearsal runbook |
| [developer/planned-migrations/](developer/planned-migrations/) | Migrations designed but not yet applied — currently empty |
| [supabase/migrations/](supabase/migrations/) | Applied migrations through `0038_table_autoassign_duration` — full M1–M10 schema, M11 hardening, Phase 3 carrier delivery (`carrier_deliveries`, audit + webhook idempotency), admin manual reservation entry, table auto-assignment + per-table duration |
| [supabase/functions/](supabase/functions/) | Edge Functions: Vapi voice path (`vapi_call_start` + ordering + reservation tools + knowledge lookup), `stripe_webhook` (with post-charge carrier accept), `admin_create_manual_order` + `admin_create_manual_reservation` + `admin_cancel_order` + `admin_retry_carrier_dispatch`, `kitchen_advance_order`, three pg_cron-invoked dispatchers (reservation reminders, pending-payment alert + sweeper), DoorDash carrier pipeline (`carrier_quote`, `carrier_quote_for_order`, `carrier_accept_quote`, `carrier_webhook`), plus `_shared/` helpers (CORS preflight, Telnyx SMS, Stripe Checkout + signature, DoorDash JWT minter, env, logged SMS dispatch) |
| [packages/shared/src/voice/](packages/shared/src/voice/) | Shared voice module — prompt renderer, cart math, modifier validation, menu normalization, tz-aware hours helpers, readback generator, knowledge retrieval thresholds + chunking |
| [packages/shared/src/payment/](packages/shared/src/payment/) | Stripe Checkout builder, Web Crypto webhook signature verifier, SMS body templates |
| [packages/shared/src/carrier/](packages/shared/src/carrier/) | Carrier provider interface + DoorDash Drive client (HS256 JWT minter, quote/accept/cancel, mock-mode fallback) |
| [apps/admin/](apps/admin/) | Admin dashboard — auth, menu CRUD, hours, manual orders, **manual reservations**, order history, reservation list with auto-assigned tables + reassignment, Settings → Tables (per-table duration editor), Settings → Knowledge Base, customer-facing `/orders/:id/{paid,cancel}` post-payment pages, `/p/<short_code>` payment landing page with tip selection + driver tip + DoorDash quote |
| [apps/kitchen/](apps/kitchen/) | Kitchen tablet — realtime board, sound alerts, optimistic state transitions |
| [AGENTS.md](AGENTS.md) | Instructions for AI coding agents working in this repo (conventions, gotchas, open follow-ups) |

The marketing site at [dialtone.menu](https://dialtone.menu) lives in a separate repo (`dialtone_menu/`, Worker `dawn-pine-d058`) and is deployed independently. **Customer-facing post-payment pages do NOT live there** — they're in the admin app at `admin.dialtone.menu`, branded per-restaurant.

## Stack

React 19 + Vite · Supabase (Postgres + Auth + Realtime + RLS + Vault + pg_cron + pg_net) · Supabase Edge Functions (Deno) · Vapi + ElevenLabs (voice) · OpenAI `text-embedding-3-small` (knowledge base RAG) · **Telnyx** (SMS — Twilio swapped out May 1, 2026) · Stripe Checkout (per-restaurant Stripe Connect routing in flight — see [tap-to-pay-plan.md](developer/tap-to-pay-plan.md)) · DoorDash Drive (carrier delivery — Uber Direct slotted as future provider). Cloud Workers deployment for admin + kitchen apps.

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

Tests live in `packages/*/test/` and `apps/*/test/`. Unit coverage is enforced at 85% on all implemented modules. Integration tests (`packages/shared/test/db/`) exercise schema migrations, RLS, seed validation, the full voice-pipeline ordering scenario suite, the reservation lifecycle (booking + reminder cron + cancel), and the carrier delivery pipeline (quote, accept, webhook, admin retry) against the live local Supabase stack. See [developer/testing-action-plan.md](developer/testing-action-plan.md) for the milestone-by-milestone testing strategy.

## Deploy

`main` auto-deploys to **staging** (admin-staging.dialtone.menu, kitchen-staging.dialtone.menu); `prod` auto-deploys to **production** (admin.dialtone.menu, kitchen.dialtone.menu) via release branches. Both apps run on Cloudflare Workers with Static Assets; the database + Edge Functions are on Supabase Cloud.

Migrations are NOT auto-applied by the deploy workflow — they go through `.github/workflows/migrate.yml` as a manual gate (staging first, prod second) for any PR that touches `supabase/migrations/`.

The full production-release sequence (including `pnpm release:prod`, migration drift detection SQL, post-deploy smoke checks) lives in [developer/dialtone-git-flow.md](developer/dialtone-git-flow.md). The original M8-era operational lessons (three Stripe environments, CORS preflight, auth init, success_url routing) are preserved in [developer/m8-live-demo-checklist.md](developer/m8-live-demo-checklist.md).
