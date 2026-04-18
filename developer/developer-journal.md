# DialTone — Developer Journal

Chronological record of implementation decisions, changes made, and why. Most recent entry first.

---

## April 18, 2026 — M2: CI/CD foundation

**What was done:**
- Added ESLint (flat config, `eslint.config.mjs`) with `typescript-eslint`, `eslint-plugin-react-hooks`, and `eslint-plugin-react-refresh`. Zero-warning policy enforced via `--max-warnings=0`.
- Added Vitest (`vitest.config.ts`) with `@vitest/coverage-v8`. Coverage gate set to 85% across lines, functions, branches, and statements.
- Added `packages/shared/test/shared.test.ts` — 3 unit tests covering `cn()` (Tailwind merge helper) and `getSentryConfig()` (both production and development branches). Coverage on implemented modules: 100%.
- Added `.github/workflows/ci.yml` with two jobs:
  - **fast-lane** — runs on every push/PR: install → `pnpm ci:fast` (lint + typecheck + unit tests)
  - **full-lane** — runs after fast-lane: `pnpm ci:full` (fast lane + coverage gate) + uploads `coverage/` as a build artifact
- Added root `package.json` scripts: `lint`, `test`, `test:coverage`, `ci:fast`, `ci:full`.
- Added dev dependencies: `eslint`, `@eslint/js`, `typescript-eslint`, `eslint-plugin-react-hooks`, `eslint-plugin-react-refresh`, `globals`, `vitest`, `@vitest/coverage-v8`, `@types/node`.

**Decisions and rationale:**
- Flat ESLint config (`eslint.config.mjs`) used over legacy `.eslintrc` — required by ESLint v9+ and compatible with the installed version.
- Re-export barrel (`packages/shared/src/index.ts`) and Supabase client stubs (`src/supabase/*`) excluded from coverage in `vitest.config.ts`. Barrels have no logic; stubs are placeholder code not yet backed by a real Supabase project (that's M3). The `include`/`exclude` lists in `vitest.config.ts` must be updated as stubs become real code.
- Full lane runs after fast lane (`needs: fast-lane`) to avoid burning coverage minutes on a lint/typecheck failure.
- pnpm version pinned to `10.18.3` in the Actions workflow to match `packageManager` in `package.json`.

---

## April 18, 2026 — M1: Monorepo scaffold

**What was done:**
- Initialized pnpm workspace (`pnpm-workspace.yaml`) with three packages: `apps/admin`, `apps/kitchen`, `packages/shared`.
- Scaffolded both apps with React 19 + Vite + Tailwind v4 (`@tailwindcss/vite`) + Sentry SDK (`@sentry/react`).
- Scaffolded `packages/shared` with:
  - `src/utils.ts` — `cn()` Tailwind merge helper (clsx + tailwind-merge)
  - `src/sentry.ts` — `getSentryConfig()` factory (accepts config object, returns Sentry init params)
  - `src/supabase/client.ts` — `createBrowserSupabaseClient()` factory (accepts URL + anon key — does not read `import.meta.env` directly, keeping the package runtime-agnostic)
  - `src/supabase/types.ts` — placeholder `Database` type scaffold (to be replaced with `supabase gen types` output in M3)
- Added root `tsconfig.base.json` with strict settings inherited by each package.
- Validated with `pnpm check` (typecheck) and `pnpm build` — both pass.

**Decisions and rationale:**
- Shared Supabase client accepts URL and anon key as parameters rather than reading `import.meta.env`. This keeps `packages/shared` free of Vite-specific globals, making it testable without a Vite context and compatible with Edge Functions (Deno).
- Sentry config is a factory function for the same reason — each app passes its own env vars in at boot time.
- `tailwindcss` added as a root dev dependency (not inside each app) because `@tailwindcss/vite` resolves it from the workspace root in a pnpm hoisted layout.
