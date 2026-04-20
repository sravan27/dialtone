# DialTone

Multi-tenant SaaS platform that gives restaurants an AI-powered phone ordering and reservation system. A caller reaches the restaurant's number, an AI voice agent takes their food order or books a reservation, and the result flows to the right place: paid orders appear on a real-time kitchen display, reservations land on the host's list with an SMS confirmation.

**Status:** M1–M7 complete (scaffolding, CI/CD, Supabase + seed, Admin v0.9, kitchen tablet v1.0, voice pipeline, Stripe + SMS wiring). Next: M8 — end-to-end demo. See [docs/project-status.md](docs/project-status.md) for milestone details and per-task progress.

## Functional Flow

- Functional process flow: [docs/functional-process-flow.md](docs/functional-process-flow.md)
- Technical system architecture: [developer/architecture-diagram.md](developer/architecture-diagram.md)

## Where things live

| Path | What it is |
|---|---|
| [docs/PRD-DialTone-2026-04-17.md](docs/PRD-DialTone-2026-04-17.md) | Product requirements — authoritative v1 scope |
| [developer/dialtone-schema.sql](developer/dialtone-schema.sql) | Supabase schema (tables, enums, RLS policies) |
| [developer/dialtone-schema-notes.md](developer/dialtone-schema-notes.md) | Design decisions behind the schema |
| [developer/dialtone-vapi-prompt.md](developer/dialtone-vapi-prompt.md) | Vapi system prompt + tool schemas |
| [developer/dialtone-tech-stack.md](developer/dialtone-tech-stack.md) | Stack choices and rationale |
| [developer/planned-migrations/](developer/planned-migrations/) | Migrations designed but not yet applied (e.g. `m11-restaurant-branding.sql`) |
| [supabase/migrations/](supabase/migrations/) | Applied migrations (schema, realtime publication, RLS fixes, `tax_rate_bps`, `finalize_voice_order`) |
| [supabase/functions/](supabase/functions/) | Vapi ordering Edge Functions (`vapi_call_start`, `vapi_get_menu`, `vapi_add_item`, `vapi_remove_last_item`, `vapi_finalize_order`, `vapi_call_end`) + `_shared/` helpers |
| [packages/shared/src/voice/](packages/shared/src/voice/) | Shared voice module — prompt renderer, cart math, modifier validation, menu normalization, tz-aware hours helpers, readback generator |
| [apps/admin/](apps/admin/) | Admin dashboard — auth, menu CRUD, hours, manual orders, order history |
| [apps/kitchen/](apps/kitchen/) | Kitchen tablet — realtime board, sound alerts, optimistic state transitions |
| [landing/](landing/) | Marketing site (`index.html`, `privacy.html`) — live at [dialtone.menu](https://dialtone.menu) (Cloudflare Workers, auto-deployed via `.github/workflows/deploy-landing.yml`) |
| [AGENTS.md](AGENTS.md) | Instructions for AI coding agents working in this repo |

## Stack

React 19 + Vite · Supabase (Postgres + Auth + Realtime + RLS) · Supabase Edge Functions (Deno) · Vapi + Twilio + ElevenLabs · Stripe Connect (Standard, planned for M7).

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

Tests live in `packages/*/test/` and `apps/*/test/`. Unit coverage is enforced at 85% on all implemented modules. Integration tests (`packages/shared/test/db/`) exercise schema migrations, RLS, seed validation, and the full voice-pipeline ordering scenario suite against the live local Supabase stack. See [developer/testing-action-plan.md](developer/testing-action-plan.md) for the milestone-by-milestone testing strategy.
