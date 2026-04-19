# M3 — Supabase local stack, seed data, and generated types

**Milestone:** M3
**Branch:** feat/m3-supabase-seed-types
**Status:** Complete

## Summary

Bootstrapped the local Supabase development stack, applied the initial schema migration, seeded the Sui's Sushi demo restaurant with a full menu and staff, replaced placeholder database types with generated TypeScript bindings, and established an integration test suite for schema smoke, seed validation, and RLS isolation.

## Changes

### Supabase workspace
- `supabase init` — initialized `supabase/` directory with `config.toml`
- `supabase/migrations/0001_initial.sql` — full schema from `developer/dialtone-schema.sql` (tables, enums, RLS policies, triggers)
- `supabase/migrations/0002_realtime.sql` — Realtime publication for `orders`, `order_items`, `order_item_modifiers`, `reservations`
- `supabase/seed.sql` — Sui's Sushi: full menu (7 categories, 25+ items, modifier groups), operating hours, reservation rules, 12 dining tables, 3 staff users; Rival Ramen: minimal data for RLS cross-tenant tests

### Database types
- `packages/shared/src/supabase/types.ts` — replaced placeholder scaffold with `supabase gen types typescript --local` output (1476 lines covering all 20 tables, enums, and functions)

### Testing
- `packages/shared/test/db/helpers.ts` — Supabase test client factory with `signInAs` helper for RLS tests
- `packages/shared/test/db/smoke.test.ts` — 20 migration smoke tests + 12 seed validation assertions
- `packages/shared/test/db/rls.test.ts` — 10 RLS isolation tests (own-tenant read, cross-tenant read denied, cross-tenant write denied)
- `vitest.integration.config.ts` — separate Vitest config targeting `test/db/**` with 30s timeout
- `packages/shared/test/shared.test.ts` — added 3 unit tests for `createBrowserSupabaseClient` validation

### Config and CI
- `vitest.config.ts` — added `supabase/client.ts` to coverage scope; removed stub exclusion; excluded generated `types.ts` and barrel `index.ts`
- `package.json` — added `test:integration`, `db:push`, `db:reset`, `fn:deploy` scripts
- `.github/workflows/ci.yml` — full-lane now starts local Supabase, runs integration tests, and stops Supabase (with `always()` cleanup)

### Frontend env
- `apps/admin/.env.local` and `apps/kitchen/.env.local` — local Supabase URL and anon key (gitignored)
- `apps/admin/.env.local.example` and `apps/kitchen/.env.local.example` — templates for onboarding

## Test credentials (local dev only)

| Email | Password | Role | Restaurant |
|---|---|---|---|
| owner@suissushi.test | DevPassword1! | owner | Sui's Sushi |
| manager@suissushi.test | DevPassword1! | manager | Sui's Sushi |
| staff@suissushi.test | DevPassword1! | staff | Sui's Sushi |
| owner@rivalramen.test | DevPassword1! | owner | Rival Ramen |

## Acceptance criteria

- [x] Local Supabase starts cleanly with `pnpm supabase start`
- [x] Both migrations apply without errors
- [x] Seed data loads (Sui's Sushi full menu + Rival Ramen minimal)
- [x] `pgvector` extension installed; Realtime publication includes 4 tables
- [x] `packages/shared/src/supabase/types.ts` contains generated types for all 20 tables
- [x] `pnpm test:integration` passes (migration smoke + seed validation + RLS)
- [x] `pnpm ci:fast` and `pnpm ci:full` pass (unit + coverage)
- [x] Shared package coverage >= 85%
