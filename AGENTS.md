# AGENTS.md — DialTone

Instructions for AI coding agents working in this repository.

## Current state

Pre-implementation. No application code exists yet. The repo holds design artifacts:

- [docs/PRD-DialTone-2026-04-17.md](docs/PRD-DialTone-2026-04-17.md) — authoritative product scope for v1
- [developer/](developer/) — schema, schema notes, Vapi prompt, tech-stack rationale
- [index.html](index.html) — coming-soon landing page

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

### Known outstanding discrepancy

The PRD table says `Vercel` for frontend hosting and uses `dialtone.ai` subdomains; `developer/dialtone-tech-stack.md` uses Cloudflare Workers with Static Assets and `dialtone.menu` subdomains with a deliberate rationale. Do not auto-resolve — ask which direction to align.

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

- Test runner is **Vitest** (`pnpm test`). Coverage is collected via `@vitest/coverage-v8`.
- Run the two CI scripts locally before opening a PR:
  - `pnpm ci:fast` — lint + typecheck + unit tests (must be green)
  - `pnpm ci:full` — fast lane + `pnpm test:coverage` with 85% gate (must be green)
- Tests live in `packages/*/test/` and `apps/*/test/`. Mirror the `src/` path: `src/utils.ts` → `test/utils.test.ts`.
- Only implemented code is included in coverage. Re-export barrels (`index.ts`) and un-implemented stubs are excluded in `vitest.config.ts` — update that file's `include`/`exclude` list as stubs become real code.
- ESLint config is `eslint.config.mjs` at the repo root. Zero warnings policy (`--max-warnings=0`). Do not add `// eslint-disable` without a comment explaining why.
- Full testing strategy and per-milestone coverage goals are in `developer/testing-action-plan.md`.

## Repo conventions

- Project-level AI instructions live in `AGENTS.md`. `CLAUDE.md` is a symlink to this file so Claude Code, Warp, and other agents read the same source. Do not create a standalone `CLAUDE.md`.
- Don't create documentation files that aren't requested.
- Prefer editing existing files over creating new ones.
- Cite file paths (and line numbers where useful) when referencing code or docs.
