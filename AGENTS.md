# AGENTS.md — DialTone

Instructions for AI coding agents working in this repository.

## Current state

M3 complete (Apr 18, 2026) — local Supabase stack stood up, Sui's Sushi + Rival Ramen seeded, DB types generated, integration test suite live. Currently working toward M4 (Admin v0.9). See [docs/project-status.md](docs/project-status.md) for milestone tracking.

Key artifacts in the repo:

- [docs/PRD-DialTone-2026-04-17.md](docs/PRD-DialTone-2026-04-17.md) — authoritative product scope for v1
- [developer/](developer/) — schema, schema notes, Vapi prompt, tech-stack rationale, developer journal, testing plan
- [supabase/](supabase/) — local Supabase workspace (`config.toml`, `migrations/`, `seed.sql`)
- [apps/admin/](apps/admin/) and [apps/kitchen/](apps/kitchen/) — React 19 + Vite apps (scaffolded)
- [packages/shared/](packages/shared/) — Supabase browser client factory, generated types, utility helpers
- [index.html](index.html) — coming-soon landing page (live at [dialtone.menu](https://dialtone.menu), served from Cloudflare Workers)

Read the PRD and the four `developer/` docs before making substantive changes. They have been aligned once; keep them that way.

## Authoritative sources

| Question | Source of truth |
|---|---|
| Product scope | [docs/PRD-DialTone-2026-04-17.md](docs/PRD-DialTone-2026-04-17.md) |
| Data model | [developer/dialtone-schema.sql](developer/dialtone-schema.sql) |
| Why the schema looks that way | [developer/dialtone-schema-notes.md](developer/dialtone-schema-notes.md) |
| Voice agent behavior & tool schemas | [developer/dialtone-vapi-prompt.md](developer/dialtone-vapi-prompt.md) |
| Stack + deployment | [developer/dialtone-tech-stack.md](developer/dialtone-tech-stack.md) |

If these disagree, flag it before silently picking one.

### Deployment target (resolved Apr 19, 2026)

Frontend hosting is **Cloudflare Workers with Static Assets**, domain is **`dialtone.menu`**. The PRD, `developer/dialtone-tech-stack.md`, and `docs/project-status.md` are now aligned.

- `dialtone.ai` was unavailable at registration, so the product is registered as `dialtone.menu`.
- Coming-soon landing page is live at [dialtone.menu](https://dialtone.menu) on Cloudflare Workers.
- App subdomains `kitchen.dialtone.menu` and `admin.dialtone.menu` will be provisioned as separate Workers when the apps deploy (targeted at M8).
- Vercel was considered during tech-stack design and rejected — rationale retained in `developer/dialtone-tech-stack.md` under "What was considered and rejected."

## Conventions that carry into code

- Money is always integer `*_cents`. No floats, no `numeric` for money.
- Phone numbers are E.164, normalized at ingestion.
- Every tenant-scoped row carries `restaurant_id` explicitly. Every table has RLS enabled.
- Snapshot historical data (menu `name`/`base_price_cents` on order items, `duration_minutes` on reservations) so schema changes don't rewrite history.
- `finalize_order` is the single source of truth for order totals. The LLM never does arithmetic.
- `check_availability` is the single source of truth for reservation slot availability. The LLM never guesses.
- `service_role` is only used in Edge Functions, never in client code.
- `reservations.table_id` stays null until the host seats the party — table assignment is a seating-time decision, not a booking-time decision.
- Double-booking prevention in `vapi_create_reservation` requires `SELECT ... FOR UPDATE` inside a transaction over the conflicting slot window.

## Testing conventions

- **Unit tests** (`pnpm test`) run against Node with no external services. Live in `packages/*/test/*.test.ts` and `apps/*/test/**/*.test.ts`. Coverage via `@vitest/coverage-v8`; 85% gate on implemented modules in `vitest.config.ts`.
- **Integration tests** (`pnpm test:integration`) run against a live local Supabase instance. Live in `packages/shared/test/db/*.test.ts`. Separate config (`vitest.integration.config.ts`) with 30 s timeouts and serial execution (`pool: 'forks', maxForks: 1`) to avoid connection-pool contention. Prerequisites: `pnpm supabase start` AND `pnpm supabase functions serve --no-verify-jwt` running in a second shell (the voice-pipeline tests in `test/db/voice.test.ts` POST to the Edge Function endpoints). Excluded from unit coverage via `exclude: ['**/test/db/**']` in `vitest.config.ts`.
- Run the two CI scripts locally before opening a PR:
  - `pnpm ci:fast` — lint + typecheck + unit tests (must be green)
  - `pnpm ci:full` — fast lane + coverage gate (must be green). CI full-lane additionally starts Supabase, boots `supabase functions serve --no-verify-jwt` in the background, runs `pnpm test:integration`, and stops both via `if: always()` cleanup.
- Mirror the `src/` path for tests: `src/utils.ts` → `test/utils.test.ts`.
- Only implemented code is included in coverage. Re-export barrels (`index.ts`), generated types (`supabase/types.ts`), and un-implemented stubs are excluded in `vitest.config.ts` — update that file as stubs become real code.
- Seed data in `supabase/seed.sql` includes **two restaurants** (Sui's Sushi + Rival Ramen) specifically to enable RLS cross-tenant isolation tests. Preserve this when extending the seed — removing the second tenant breaks `packages/shared/test/db/rls.test.ts`.
- After any migration change, regenerate DB types: `pnpm supabase gen types typescript --local > packages/shared/src/supabase/types.ts`. The file is committed so apps and CI do not need to regenerate.
- ESLint config is `eslint.config.mjs` at the repo root. Zero warnings policy (`--max-warnings=0`). Do not add `// eslint-disable` without a comment explaining why.
- Full testing strategy and per-milestone coverage goals are in `developer/testing-action-plan.md`.

## Repo conventions

- Project-level AI instructions live in `AGENTS.md`. `CLAUDE.md` is a symlink to this file so Claude Code, Warp, and other agents read the same source. Do not create a standalone `CLAUDE.md`.
- Don't create documentation files that aren't requested.
- Prefer editing existing files over creating new ones.
- Cite file paths (and line numbers where useful) when referencing code or docs.

## Tooling

- **Supabase CLI** is a pinned workspace dev dependency (`supabase` in root `devDependencies`). pnpm 10's default blocks its postinstall (the binary is downloaded from GitHub releases, not shipped in the npm package); the `pnpm.onlyBuiltDependencies` allowlist in root `package.json` permits it. Invoke as `pnpm supabase ...` or via the root scripts: `pnpm db:push`, `pnpm db:reset`, `pnpm fn:deploy`. Do **not** `npm i -g supabase` — Supabase explicitly does not support global npm install. After changing the build allowlist for an already-installed package, use `pnpm rebuild <pkg>` to re-run lifecycle scripts; `pnpm install` alone does not necessarily re-run skipped postinstalls.
- **Local-first Supabase** for M1–M5 development (via `pnpm supabase start` + Docker). The `supabase/` directory is the workspace root (`config.toml`, `migrations/`, `seed.sql`); treat it as the source of truth for local schema and test data. Cloud dev stands up at M6 (voice pipeline) when Vapi, Twilio, and Stripe webhooks need publicly reachable Edge Function URLs. See [docs/project-status.md](docs/project-status.md) for milestone tracking.
