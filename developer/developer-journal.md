# DialTone — Developer Journal

Chronological record of implementation decisions, changes made, and why. Most recent entry first.

---

## April 19, 2026 — PR #17 review fixes for M6 voice pipeline

**What was done:**
- Fixed a timezone bug in the voice-call prompt path. `new Date()` in the Deno Edge runtime is UTC, and the original code called `getDay()` / `getHours()` / `getMinutes()` directly — so at 11 pm Sunday Chicago (≈ 4 am Monday UTC) the function fetched Monday's operating hours, `isOpenNow` compared UTC hours against local open/close times, and the rendered prompt said "Monday" to the agent. Added `wallClockIn(date, timeZone)` in `packages/shared/src/voice/hours.ts` backed by `Intl.DateTimeFormat`; derived tz-aware `isOpenNow`, `localDayOfWeek`, and `formatCurrentDateInTz` from it. Threaded `restaurant.restaurant_timezone` through `buildPromptContext` in `supabase/functions/_shared/context.ts`, removed the pre-formatted `current_date_str` from `PromptBuildInputs`, and dropped the premature `formatCurrentDate(now)` call in `vapi_call_start`. Added 9 new unit tests covering UTC-day-boundary, DST transition, and cross-tz consistency.
- Fixed a stack-trace leak in `supabase/functions/_shared/http.ts`. `serverError` was serializing `detail.stack` (plus any error object) into the 500 response body — exposing internal file paths, Postgres error SQL, and implementation details to Vapi and any log aggregator that captured the HTTP body. Rewrote to log the full cause to stderr (where Supabase surfaces it in the function log stream) and return only `{ status: 'server_error', code, request_id }`. The `request_id` is a fresh UUID per 500 so support can correlate a caller-reported error back to the exact server log.
- Removed the module-level Supabase client singleton in `supabase/functions/_shared/supabase.ts`. Deno Deploy reuses V8 isolates across requests, and the cached client would share any future auth/realtime/storage handles across concurrent callers. `createClient` is cheap at this scale and sessions are disabled, so the singleton was buying nothing while making cross-request state a future footgun. `serviceClient()` now returns a fresh client per call; added a doc comment so the next reviewer does not re-introduce the cache as "an obvious optimization."
- Scoped the `modifier_options` query in `supabase/functions/vapi_add_item/index.ts` to the item's specific modifier groups via `IN (...)`, instead of pulling every modifier option in the restaurant on every add. When the item has no modifier groups, the options query is skipped entirely. On a 40-item menu with ≈ 3 groups / 4 options per item (~480 rows), this drops the per-request payload from 480 rows to roughly 4–8.
- Fixed the CI full-lane integration-test job. `.github/workflows/ci.yml` was starting `supabase start` but never `supabase functions serve`, so every voice-pipeline POST hit Kong with no Authorization header and failed with 401 before the function ever ran. Workflow now boots `supabase functions serve --no-verify-jwt` in the background after `supabase start`, polls the gateway until it returns 400 on an empty payload (confirms the runtime booted), kills the PID via `if: always()` cleanup, and dumps the function log on failure for debugging.
- Updated `AGENTS.md` Testing conventions to document the second-shell prerequisite for running `pnpm test:integration` locally, and added new code conventions for timezone handling, `serverError` redaction, and the Deno `.ts` extension requirement on relative imports.

**Decisions and rationale:**
- Chose `Intl.DateTimeFormat` over shipping a tz library. `Intl` is in the Deno + Node + browser standard library, has no dependency footprint, and the conversion we need (project a UTC instant into a named IANA tz's wall clock) is exactly what `formatToParts` is designed for. DST is handled by the platform tz database without our code having to know about it.
- Kept `isOpenNow` backwards-compatible by making `timeZone` optional (falls back to system tz when omitted) so the existing unit tests continue to exercise the same code path in Node. The Edge Function call site always passes the tz — the fallback exists purely for tests and for any future non-tz caller.
- Returned a per-request `request_id` from `serverError` instead of a fully silent 500. A stable correlation ID is cheap, does not leak internals, and lets a caller-reported error be matched against the server log without asking the operator to eyeball timestamps.
- Kept the Supabase client cache removal minimal — one-line change, no refactor. If per-request client creation ever becomes a measurable cost, the right fix is request-scoped lifetimes (e.g. a `Map<request, client>` cleared at request end), not module-scoped caching.
- Left `badRequest` as-is; it returns Zod validation details, which are useful to the agent (so it can retry with a corrected payload) and are not sensitive. Only 500s were leaking.

**Follow-ups / known issues:**
- The CI workflow assumes `supabase functions serve` survives past its ready probe. It does in practice because the wait loop only returns after the gateway is accepting requests, but if the runtime ever drops connections transiently we would want a retry step.
- `serviceClient()` not being cached means every Edge Function call constructs a fresh `SupabaseClient`. No observable cost at M6 scale (single-restaurant dev); revisit if p99 latency on tool endpoints becomes a concern under real Vapi traffic.

## April 19, 2026 — M6 voice pipeline delivered

**What was done:**
- Landed the six Vapi-facing Edge Functions in `supabase/functions/`: `vapi_call_start` (looks up restaurant by Twilio destination number, renders the Vapi prompt + tool list + first message, inserts the `voice_calls` row), `vapi_get_menu` (returns the normalized menu filtered by `is_available` / `is_active`, optionally scoped to a category), `vapi_add_item` (validates modifier selections and appends a line to the in-call cart), `vapi_remove_last_item` (pops the most recent line), `vapi_finalize_order` (computes totals server-side, writes the order tree atomically, returns the spoken readback and a deterministic placeholder Stripe URL), and `vapi_call_end` (patches the `voice_calls` row with duration, transcript, recording URL, cost, and ended reason).
- Built the shared voice module at `packages/shared/src/voice/`: `types.ts`, `prompt.ts` (mustache-lite renderer over the Vapi system-prompt template with conditional sections for open/closed, delivery, reservations, returning customer, KB toggle, and all three tone presets), `tools.ts` (tool catalog + gated `selectTools`), `menu.ts` (flat-to-nested menu normalizer with availability/active filtering), `modifiers.ts` (required/min/max validator returning structured errors the agent can recover from), `cart.ts` (line-total math, subtotal, tax by basis points, totals breakdown, spoken readback composer), `numbers.ts` (spoken cents-to-dollars formatter plus Oxford-comma list joiner), `hours.ts` (operating-hours formatter and open/closed check), and `index.ts` (barrel). 136 unit tests cover these modules at 97 % coverage.
- Added `supabase/migrations/0004_location_tax.sql` (new `locations.tax_rate_bps` column, integer basis points with a range check) and seeded Sui's Sushi and Rival Ramen at 1025 bps (10.25 %). Added `supabase/migrations/0005_finalize_voice_order_fn.sql` — a `finalize_voice_order(...)` PL/pgSQL function that performs the customer upsert, `orders` insert, `order_items` expansion, `order_item_modifiers` expansion, and the `voice_calls.order_id` patch inside a single Postgres transaction. Grants execute to `service_role` only; revokes from `public`.
- Added `supabase/functions/_shared/`: `env.ts` (required/optional env accessors), `supabase.ts` (service-role client factory), `http.ts` (`jsonResponse`, `badRequest`, `serverError`, `notFound`, `readJson`), `context.ts` (assembles `PromptContext` from database rows — restaurant + location lookup by Twilio destination number, customer lookup by caller ID, hours row for today, menu summary, reservation rules, knowledge-base readiness), and `call-state.ts` (serializes the in-call cart onto `voice_calls.raw_payload`).
- Added 16 integration tests in `packages/shared/test/db/voice.test.ts` exercising every Edge Function against the live local Supabase + functions stack. Total test count across the repo: 145 unit + 60 integration.
- Added `apps/kitchen/test/board.test.ts` was already present; added the `voice` test directory and updated `vitest.config.ts` coverage includes to cover `packages/shared/src/voice/*.ts` while excluding the barrel.
- Wired up the supporting dev pieces: `supabase/functions/deno.json` with npm specifier imports for `@supabase/supabase-js` and `zod`; `supabase/.env.local` (gitignored) for future non-Supabase secrets; seeded Twilio destination numbers (`+15551110100` and `+15551110200`) on both restaurants.
- Updated `tsconfig.base.json` to add `"allowImportingTsExtensions": true` and removed `emitDeclarationOnly` from `packages/shared/tsconfig.json` so TypeScript accepts the same relative `.ts` imports that Deno requires.

**Decisions and rationale:**
- **In-call cart state lives on `voice_calls.raw_payload` (JSONB), not a separate table.** Big-O is equivalent at realistic cart sizes (1–20 items); the JSONB approach halves migration/RLS surface and keeps the finalize path inside one row update. Documented the tradeoff in the schema notes so a future scale event (web-cart persistence across sessions) has a clear "revisit this" marker.
- **`finalize_order` writes the order tree via a `security definer` PL/pgSQL function rather than four sequential Supabase client calls.** This gives atomicity (a mid-way failure leaves the database clean) and keeps the client code straightforward. Grant/revoke statements lock the function to `service_role` so authenticated callers cannot bypass RLS via the function.
- **The Stripe payment link is a deterministic placeholder (`https://buy.stripe.test/pending/{order_id}`) in M6.** Real Stripe wiring is explicitly M7; stubbing the shape now lets the integration tests assert against it, and the swap is one-line when M7 lands. `orders.stripe_payment_link_id` stays null until then.
- **The prompt renderer is template + mustache-lite (no third-party library).** The surface is small, behavior needs to be stable across Deno + Node, and owning the renderer means the system-prompt template lives in one authoritative string that matches `developer/dialtone-vapi-prompt.md` line-for-line.
- **Reservation tool endpoints (`check_availability`, `create_reservation`, `cancel_reservation`) and `lookup_knowledge` are deliberately NOT in M6 — but the prompt renderer exercises those branches.** This catches upstream prompt drift before M9/M10 without shipping endpoints we do not yet need. `selectTools` currently returns the M6 ordering subset regardless of flags; the signature is stable for M9/M10 to plug in without caller changes.
- **Zod `.uuid()` was relaxed to a structural regex (`^[0-9a-f]{8}-...-[0-9a-f]{12}$`) for Vapi-inbound UUIDs.** Zod v4's stricter UUID validator rejects our structured seed IDs (e.g. `b1000000-0000-0000-0000-000000000001`) because the version nibble is `0` rather than `1–5`. The Postgres foreign key is the authoritative validator; the Zod check is a structural guard against obvious garbage.
- **Edge Functions import shared code via relative `.ts` paths.** Deno's resolver requires the extension; root `tsconfig.base.json` now has `allowImportingTsExtensions: true` so the same paths type-check in Node/Vitest. Trade-off: `packages/shared` lost its declaration-emit build because `noEmit` is now inherited — downstream consumers import source directly via the existing `paths` entries, which they were already doing.
- **Tax on `locations`, not `restaurants`.** Sales tax is collected at the pickup/delivery origin; multi-location restaurants can have different rates per location. Integer basis points instead of a numeric percent keeps arithmetic compatible with the "no floats for money" rule.

**Follow-ups / known issues:**
- Stripe payment-link generation and the payment-method toggle in manual order entry (cash vs SMS link) are M7 work per the scope refinement — see `docs/project-status.md` for the updated M7 plan.
- Admin Settings surface (tax rate, delivery settings, reservation rules, voice tone, branding) folded into M11; branding migration stub queued at `developer/planned-migrations/m11-restaurant-branding.sql`.
- `supabase.ts` cache was removed in the follow-up PR review pass — see the next journal entry above.

---

## April 19, 2026 — M5 rollback selection fix for completed orders

**What was done:**
- Fixed a kitchen-board regression in `apps/kitchen/src/app.tsx` where optimistic completion cleared the detail panel selection before the write finished, but a failed update only rolled the order back into the `Ready` column and did not restore the selection.
- Added a `selectedOrderId` ref so the completion path can tell whether it actually cleared the currently viewed order, then restore that selection on rollback without overriding any newer user selection made while the request was in flight.

**Decisions and rationale:**
- Kept the fix local to the completion flow instead of adding new shared helper state. The bug was specifically caused by optimistic selection clearing around the async update boundary, so the smallest correct fix is to track whether that selection was cleared and restore only in that case.

**Follow-ups / known issues:**
- None for this specific regression. `pnpm ci:fast` should stay green after the fix.

## April 19, 2026 — M5 kitchen tablet completed and validated

**What was done:**
- Completed the M5 kitchen tablet pass by manually validating the live kitchen board on a real tablet over the LAN preview path.
- Verified the full operator workflow end to end: authenticated sign-in, realtime arrival of new paid orders, explicit sound arming and test playback, unread/new order indication, and tap-to-advance transitions through `paid` -> `preparing` -> `ready` -> `completed`.
- Adjusted the header controls in `apps/kitchen/src/app.tsx` so the unread/new indicator is passive and a dedicated `Test sound` action exists for manual QA, removing the misleading clickable `NEW` behavior.
- Returned `apps/kitchen/.env.local` to the normal localhost Supabase URL after tablet QA completed.

**Decisions and rationale:**
- Kept the `New` label as a passive indicator instead of a button because it represents unread paid tickets, not an action. The dedicated sound-test control makes QA explicit and avoids an ambiguous no-op click target.
- Used the temporary LAN Supabase URL only for manual device validation, then restored localhost immediately after the QA pass so day-to-day development remains predictable.

**Follow-ups / known issues:**
- M5 is complete. Next milestone is M6 (voice pipeline).

## April 19, 2026 — Staff RLS recursion fix discovered during M5 validation

**What was done:**
- While validating the kitchen app against the live local Supabase stack, found that the authenticated `staff` lookup used by both admin and kitchen failed with `infinite recursion detected in policy for relation "staff"`.
- Added `supabase/migrations/0003_staff_rls_fix.sql` to harden the helper path: `user_restaurant_ids()` now runs with `row_security = off`, and a new `user_owned_restaurant_ids()` helper backs owner-only `staff_modify` checks without querying `staff` recursively inside the policy.
- Updated `developer/dialtone-schema.sql` to keep the authoritative schema doc aligned with the applied fix.
- Added a regression test in `packages/shared/test/db/rls.test.ts` proving authenticated staff can read the active `staff` rows for their own restaurant without triggering policy recursion.

**Decisions and rationale:**
- Chose an additive migration instead of rewriting the existing migration history, because the local Supabase project had already applied `0001_initial.sql` and needed a forward fix.
- Kept `staff_select` restaurant-scoped rather than self-only. The product model explicitly allows staff visibility within the restaurant, and the kitchen/admin boot path only requires same-restaurant access.
- Moved owner authorization into a dedicated security-definer helper so future staff-management work does not inherit the same recursion trap.

**Follow-ups / known issues:**
- After applying the migration, the local Supabase DB needs a reset or migration push before the kitchen validation should be rerun.

## April 19, 2026 — M5 kitchen tablet implementation started

**What was done:**
- Replaced the `apps/kitchen/src/app.tsx` scaffold with a working kitchen tablet flow: in-app staff sign-in, active-staff restaurant lookup, realtime board columns (`New`, `Preparing`, `Ready`), unread paid-order badge, order detail panel, and touch-sized advance actions.
- Added `apps/kitchen/src/lib/supabase.ts` so the kitchen app now uses the shared browser client factory the same way the admin app does, but without introducing a second env/config pattern.
- Added `apps/kitchen/src/lib/board.ts` for the kitchen board state rules: visible statuses, column mapping, next-status transitions, alert eligibility, and upsert/removal behavior.
- Added `apps/kitchen/test/board.test.ts` and updated `vitest.config.ts` so kitchen utility tests run in the workspace unit suite.
- Updated `docs/project-status.md` to move M5 from "next" to "in progress" now that real implementation work has landed.

**Decisions and rationale:**
- Kept kitchen auth lightweight and local to the app instead of pulling in routing/form libraries or trying to share the admin auth context directly. The important constraint is authenticated staff access under RLS; a simple sign-in gate satisfies that without widening the dependency surface.
- Scoped the realtime board to the authenticated staff member's restaurant via normal Supabase auth and the existing RLS model rather than introducing any `service_role` shortcut or environment-based tenant override.
- Used optimistic UI for state transitions (`paid` -> `preparing` -> `ready` -> `completed`) and rolled back on write failure. This keeps the board responsive on cheap tablets while still preserving correctness when writes fail.
- Split pure kitchen board rules into a small tested helper module so duplicate-event handling, column logic, and transition behavior are validated without needing full browser/component tests first.

**Follow-ups / known issues:**
- The visual/touch-first validation step in M5 is still manual. The code is now in place, but an actual budget-tablet QA pass remains to be done before M5 can be called complete.
- Audio alerts rely on browser audio permissions and may require the staff user to tap "Enable sound" once before the browser allows playback. The unread badge remains the fallback signal.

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
