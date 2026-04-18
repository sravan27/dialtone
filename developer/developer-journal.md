# DialTone — Developer Journal

Chronological record of implementation decisions, changes made, and why. Most recent entry first.

---

## April 18, 2026 — PR review fixes for diagrams

**What was done:**
- Replaced placeholder Mermaid node labels in `docs/functional-process-flow.md` with readable step descriptions so the flow renders as a usable business-process diagram.
- Updated broken architecture references in `README.md`, `docs/PRD-DialTone-2026-04-17.md`, and `docs/project-status.md` to point to `developer/architecture-diagram.md`, which is the actual canonical file in this branch.

**Decisions and rationale:**
- Kept the architecture diagram in `developer/` rather than creating a second copy in `docs/`, because the user explicitly requested the recreated architecture diagram live at `developer/architecture-diagram.md`.
- Fixed references instead of duplicating files to avoid drift between two copies of the same Mermaid diagram.

---

## April 18, 2026 — Mermaid documentation expansion completed

**What was done:**
- Expanded the functional Mermaid flow in `docs/functional-process-flow.md` to include admin data updates, kitchen order lifecycle, Stripe webhook handling, and knowledge-base answer/fallback branching.
- Added a second Mermaid diagram in `docs/technical-system-architecture.md` describing system components and integration boundaries (Twilio, Vapi, Stripe, OpenAI, Supabase, frontend apps, and Sentry).
- Added references to both diagrams in:
  - `README.md` (Functional Flow section)
  - `docs/PRD-DialTone-2026-04-17.md` (Process Flow References subsection)
  - `docs/project-status.md` (Source Of Truth list)

**Decisions and rationale:**
- Kept functional flow and system architecture as separate documents to avoid mixing business-process detail with runtime topology.
- Linked diagrams from PRD and status docs instead of duplicating Mermaid blocks to keep one canonical source for each diagram.

---

## April 18, 2026 — Functional flow doc extraction and queued follow-ups

**What was done:**
- Moved the Mermaid functional process flow out of the README and into `docs/functional-process-flow.md`.
- Updated README to link to the dedicated functional flow document instead of embedding the diagram inline.

**Queued next (requested):**
- Add a second Mermaid diagram for technical system architecture.
- Add/replicate functional flow references into the PRD and project status docs.
- Expand the functional flow with deeper admin, kitchen, and webhook details.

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
