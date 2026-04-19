# DialTone — Developer Journal

Chronological record of implementation decisions, changes made, and why. Most recent entry first.

---

## April 19, 2026 — Coming-soon landing page live at dialtone.menu on Cloudflare

**What was done:**
- Deployed `index.html` (the coming-soon landing page) to Cloudflare Workers. Now reachable at [dialtone.menu](https://dialtone.menu).
- Noted the deploy in `AGENTS.md`, `docs/project-status.md`, `developer/dialtone-tech-stack.md`, and `README.md` so the status is discoverable from every entry point.

**Decisions and rationale:**
- **Domain:** `dialtone.ai` was unavailable at registration, so the product is registered as **`dialtone.menu`**. This resolves the `.ai`-vs-`.menu` half of the historic PRD-vs-tech-stack discrepancy in favor of `.menu` — not as a preference, but because `.ai` wasn't on the table.
- **Hosting:** shipping the landing page on Cloudflare Workers is a de-facto commitment to the Cloudflare direction of the discrepancy for the marketing origin. The tech-stack doc already specified Cloudflare Workers; the zone sits on Cloudflare DNS, which makes `kitchen.dialtone.menu` and `admin.dialtone.menu` a straight "add Custom Domain" step on each Worker when the apps deploy at M8.
- Swept the PRD (`docs/PRD-DialTone-2026-04-17.md`) in the same session: kitchen/admin platform lines now say `kitchen.dialtone.menu` / `admin.dialtone.menu` (Cloudflare Workers with Static Assets); tech-stack table row changed from `Vercel (frontend) + Supabase Cloud` to `Cloudflare Workers with Static Assets (frontend) + Supabase Cloud`; Phase-1 and Phase-4 deploy steps retargeted to Cloudflare Workers; ops cost table row changed from `Vercel (Pro) $20/mo` to `Cloudflare Workers $0 (Free tier covers v1 scale; $5/mo on Workers Paid if limits grow)`. Discrepancy callouts in `AGENTS.md` and `docs/project-status.md` replaced with a "Deployment target (resolved)" section pointing at the same facts.
- Vercel rationale retained in `developer/dialtone-tech-stack.md` under "What was considered and rejected" — that's historical design context, not a live discrepancy.

**Follow-ups / known issues:**
- Provision `kitchen.dialtone.menu` and `admin.dialtone.menu` as Cloudflare Workers Custom Domains when the M8 app deploys land. DNS and TLS are automatic since the zone is already on Cloudflare.

---

## April 19, 2026 — PR #15 review fixes for admin auth and save flows

**What was done:**
- Fixed the manual order form in `apps/admin/src/pages/orders/new-order-page.tsx` by syncing the RHF `items` field with the externally managed `lineItems` state on every add/remove action. This unblocks the Zod `items.min(1)` validation path so submit now works when the cart has items.
- Added orphan-order cleanup in the same page: if `order_items` insert fails after the `orders` insert succeeds, the newly created order is deleted and the user sees a cleanup-aware error message.
- Fixed silent save failures in `apps/admin/src/pages/hours/hours-page.tsx` by checking Supabase `update` and `insert` errors before clearing the dirty state or showing the success indicator.
- Fixed the same silent failure pattern across all four menu CRUD modals in `apps/admin/src/pages/menu/menu-page.tsx` (`CategoryModal`, `ItemModal`, `ModGroupModal`, `ModOptionModal`) by surfacing Supabase write errors inline and only closing the modal after a successful save.
- Removed the duplicate initial restaurant-context load in `apps/admin/src/lib/auth-context.tsx` by relying on `onAuthStateChange`'s `INITIAL_SESSION` event instead of calling both `getSession()` and the auth listener on mount.

**Decisions and rationale:**
- Kept the manual-order fix inside the existing RHF + Zod flow instead of moving cart validation outside the form schema. The repo already treats Zod as the boundary validator, so syncing `items` into RHF is the smaller fix and keeps one validation path.
- Chose best-effort cleanup for orphaned orders rather than introducing a new RPC or Edge Function in this PR. Atomic server-side order creation is still the better long-term design, but deleting the just-created order closes the user-facing data integrity hole without widening the change surface.
- Error handling in hours and menu stays local to each form/modal. This avoids adding a shared notification system just to address write-failure correctness.
- `loadRestaurantContext` now clears stale restaurant/location/role state when the signed-in user has no active staff row, which is safer during auth transitions than leaving prior tenant context in memory.

**Follow-ups / known issues:**
- Manual order creation is still a two-step client-side write (`orders` then `order_items`). The cleanup path prevents empty paid orders, but a server-side transactional boundary would be stronger if manual orders expand further.

## April 18, 2026 — M3: local Supabase + seed + generated types + integration tests

**What was done:**
- Bootstrapped local Supabase workspace (`supabase/`) via `pnpm supabase init`; Docker stack starts cleanly with `pnpm supabase start`.
- `supabase/migrations/0001_initial.sql` — full schema from `developer/dialtone-schema.sql` (tables, enums, RLS policies, triggers, `pgvector` extension enabled).
- `supabase/migrations/0002_realtime.sql` — Realtime publication for `orders`, `order_items`, `order_item_modifiers`, and `reservations`; extracted to its own migration so it can no-op safely on fresh projects where `supabase_realtime` may not exist until init completes.
- `supabase/seed.sql` — primary tenant **Sui's Sushi** (7 categories, 25+ items, full modifier groups, operating hours, reservation rules, 12 dining tables, 3 staff users) plus **Rival Ramen** (minimal menu + one staff user) for RLS cross-tenant tests.
- Regenerated `packages/shared/src/supabase/types.ts` via `supabase gen types typescript --local` (1476 lines covering all 20 tables, enums, and functions). Replaces the placeholder scaffold from M1.
- Integration test suite (`packages/shared/test/db/`):
  - `helpers.ts` — Supabase test client factory with `signInAs` helper
  - `smoke.test.ts` — 20 migration smoke tests + 12 seed validation assertions
  - `rls.test.ts` — 10 RLS isolation tests (own-tenant read, cross-tenant read denied, cross-tenant write denied)
- Added `vitest.integration.config.ts` — separate config for DB tests; 30 s timeouts; serial execution (`pool: 'forks', maxForks: 1`) to avoid connection-pool contention on the local stack.
- Updated `vitest.config.ts` to exclude `**/test/db/**` from unit runs and to include `supabase/client.ts` in coverage scope (it is now implemented code), while excluding the generated `types.ts` and the `supabase/index.ts` barrel.
- Updated `.github/workflows/ci.yml` full-lane: starts local Supabase, runs `pnpm test:integration`, then stops Supabase with `if: always()` cleanup so a failing test still tears down the stack.
- Added `test:integration` script to root `package.json`.
- Added three unit tests for `createBrowserSupabaseClient` argument validation in `packages/shared/test/shared.test.ts`.
- Added `apps/admin/.env.local.example` and `apps/kitchen/.env.local.example` for onboarding; real `.env.local` files are gitignored.

**Decisions and rationale:**
- **Integration tests are a separate command + config, not tagged tests.** Running them against a live local Supabase takes 30+ seconds (cold Docker start + DB round-trips); gating every `pnpm test` on a Docker stack being up would make the fast lane unusable. Trade-off: developers must remember to run both before pushing — CI enforces it in the full lane.
- **Two-tenant seed is deliberate.** Sui's Sushi alone would not exercise cross-tenant RLS. Rival Ramen exists as the foil for `rls.test.ts` (Restaurant A cannot read or write Restaurant B's rows). Do not remove it when extending the seed — the RLS suite will fail. Captured as a Testing convention in `AGENTS.md`.
- **Realtime extracted to its own migration.** Kept out of `0001_initial.sql` because `alter publication supabase_realtime` can fail silently if the publication has not been created yet (the schema notes document flags this). A second migration lets the schema migration stay re-runnable against any fresh project.
- **Generated `types.ts` committed.** It is generated output, but it is also a consumer contract for `apps/admin` and `apps/kitchen`. Committing it avoids a `supabase gen types` step in CI, makes type-level changes reviewable in PRs, and lets developers see the surface without starting the local stack. Regenerate after every migration change; excluded from coverage because it has no runtime logic.
- **Serial integration runs (`maxForks: 1`).** Avoids two tests racing to sign in as the same user and clobbering session state. Not a performance concern at this scale.
- **Seed branding aligned on Sui's Sushi** across the seed and the Vapi prompt doc's example `{{restaurant_name}}` rendering — earlier scratch material used placeholder names.

**Follow-ups / known issues:**
- `docs/project-status.md` still references `roadmap.md`, but the file is not in the working tree or tracked by git. Either restore the roadmap doc or update the status-doc references before onboarding a new collaborator.
- Milestone numbering has drifted: earlier `roadmap.md` drafts used M1–M11 (no dedicated CI milestone), while `docs/project-status.md` uses M1–M12 (CI/CD split out as M2, which shifts everything after it by one). Status doc is the tracking source of truth; stale numbers elsewhere (including earlier journal entries) should not be rewritten retroactively but new references should use the M1–M12 numbering.

---

## April 18, 2026 — Roadmap draft + Supabase CLI install

**What was done:**
- Rewrote `roadmap.md` from a scratch draft into a milestone-driven plan. Splits PRD v1 into MVP (M1–M7, ordering-only demo for client conversations), v1.0 (M8–M10, reservations + RAG to match full PRD v1), and v1.1 (M11, production hardening). Long-lead items — A2P 10DLC registration, Stripe Connect activation, Sentry setup, and the `.ai` vs `.menu` domain decision — are called out as parallel day-1 tracks rather than end-of-list tasks.
- Installed Supabase CLI as a pinned workspace dev dependency: `pnpm add -D -E -w supabase@2.92.1`.
- Added `pnpm.onlyBuiltDependencies: ["supabase"]` to root `package.json` so pnpm 10's strict default allows the Supabase postinstall script to download the actual binary from GitHub releases.
- Added `db:push`, `db:reset`, `fn:deploy` scripts to root `package.json` wrapping the CLI.
- Updated `AGENTS.md` with a `Tooling` section documenting the Supabase CLI install pattern, the pnpm 10 postinstall gotcha, and the local-first-then-cloud-at-M5 development approach.

**Decisions and rationale:**
- **Local-first Supabase for M1–M4**, cloud dev stood up at M5. Keeps iteration fast during kitchen-tablet and admin-v0.9 work where Vapi/Twilio/Stripe aren't in the loop yet. Webhooks need public URLs, which forces the cloud transition at M5 — not M11.
- **Supabase CLI as a pinned pnpm dev dep** rather than `npm i -g` (explicitly unsupported by Supabase) or `npx` (re-resolves on every invocation). Pinned version in the lockfile gives parity across machines and CI.
- **`pnpm rebuild <pkg>`** is the correct command to re-run lifecycle scripts after changing the build allowlist. Plain `pnpm install` does not necessarily re-run a previously skipped postinstall for an already-installed package; `pnpm install <pkg>` just re-verifies the pinned version.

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
