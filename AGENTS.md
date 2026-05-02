# AGENTS.md — DialTone

Instructions for AI coding agents working in this repository.

## Current state

M8 code complete (Apr 20, 2026) — Cloudflare Workers deployment config and GitHub Actions deploy workflow delivered. New pieces: `apps/admin/wrangler.toml` + `apps/kitchen/wrangler.toml` (Workers with Static Assets, `not_found_handling = "single-page-application"` for React Router, `production` + `preview` environments); `wrangler@4.83.0` added as workspace dev dependency; `deploy:admin`, `deploy:kitchen`, `deploy:fns`, `deploy:all` scripts in root `package.json`; `.github/workflows/deploy.yml` with three parallel jobs (`deploy-admin`, `deploy-kitchen`, `deploy-functions`) triggered on `workflow_dispatch` and auto-on-CI-pass for `main`; `checkout.session.expired → failed` failure-mode integration test added to `payment.test.ts`; post-MVP backlog in `github/ISSUES/008-m8-end-to-end-demo.md`. Operational live-vendor validation (cloud Supabase, Stripe live keys, Telnyx number + 10DLC, Vapi assistant) is pending — see the issue for the step-by-step checklist. Currently working toward M9 (Reservations). See [docs/project-status.md](docs/project-status.md) for milestone tracking.

Key artifacts in the repo:

- [docs/PRD-DialTone-2026-04-17.md](docs/PRD-DialTone-2026-04-17.md) — authoritative product scope for v1
- [developer/](developer/) — schema, schema notes, Vapi prompt, tech-stack rationale, developer journal, testing plan, planned migrations (`planned-migrations/`)
- [supabase/](supabase/) — local Supabase workspace (`config.toml`, `migrations/`, `seed.sql`, `functions/` — Vapi ordering Edge Functions)
- [apps/admin/](apps/admin/) — admin dashboard (M4: auth, role-aware routing, menu CRUD, hours, manual orders, order history)
- [apps/kitchen/](apps/kitchen/) — kitchen tablet (M5: realtime board, sound alerts, optimistic state transitions)
- [packages/shared/](packages/shared/) — Supabase browser client factory, generated types, utility helpers, and the voice module (`src/voice/`) imported by Edge Functions via relative `.ts` paths

The marketing site at [dialtone.menu](https://dialtone.menu) is **not** in this repo — it lives in the sibling `dialtone_menu/` repo (Worker `dawn-pine-d058`) and is deployed independently. Do not add marketing pages, landing configs, or the `deploy:landing` script back here.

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
- Coming-soon landing page is live at [dialtone.menu](https://dialtone.menu) on Cloudflare Workers (source in the separate `dialtone_menu/` repo).
- App subdomains `kitchen.dialtone.menu` and `admin.dialtone.menu` have `wrangler.toml` configs ready (`apps/admin/wrangler.toml`, `apps/kitchen/wrangler.toml`). Custom domain binding in the Cloudflare Workers dashboard and the first `deploy.yml` run are the remaining one-time setup steps.
- Vercel was considered during tech-stack design and rejected — rationale retained in `developer/dialtone-tech-stack.md` under "What was considered and rejected."

## Conventions that carry into code

- Money is always integer `*_cents`. No floats, no `numeric` for money.
- Tax rate is integer basis points on `locations.tax_rate_bps` (e.g. 875 = 8.75%). `finalize_voice_order()` computes `tax_cents = round(subtotal_cents * tax_rate_bps / 10000)` server-side; the LLM never does arithmetic.
- Phone numbers are E.164, normalized at ingestion.
- Every tenant-scoped row carries `restaurant_id` explicitly. Every table has RLS enabled.
- Snapshot historical data (menu `name`/`base_price_cents` on order items, `duration_minutes` on reservations) so schema changes don't rewrite history.
- `finalize_order` is the single source of truth for order totals. The LLM never does arithmetic.
- `check_availability` is the single source of truth for reservation slot availability. The LLM never guesses.
- `service_role` is only used in Edge Functions, never in client code.
- `reservations.table_id` stays null until the host seats the party — table assignment is a seating-time decision, not a booking-time decision.
- Double-booking prevention in `vapi_create_reservation` requires `SELECT ... FOR UPDATE` inside a transaction over the conflicting slot window.
- In-call cart state lives on `voice_calls.raw_payload` (JSONB) keyed by `vapi_call_id`. `finalize_voice_order` is the atomic handoff that converts it into `orders` / `order_items` / `order_item_modifiers` rows.
- `vapi_call_start` is idempotent on `vapi_call_id` (`upsert(..., { ignoreDuplicates: true })`). A Vapi retry mid-call must NOT wipe the in-progress cart — any change to that contract needs a corresponding test in `packages/shared/test/db/payment.test.ts`.
- Time-of-day logic (`isOpenNow`, day-of-week operating-hours lookup, `current_date` prompt substitution) MUST pass `restaurants.timezone` through `packages/shared/src/voice/hours.ts`. `new Date()` in the Deno Edge runtime is UTC — raw `getHours()` / `getDay()` on it is a correctness bug.
- `serverError` in `supabase/functions/_shared/http.ts` logs the full error to stderr and returns only `{ status, code, request_id }` to the caller. Never add stack traces, SQL strings, or file paths to the HTTP body.
- Edge Functions (Deno) import shared code via relative `.ts` paths — e.g. `../../../packages/shared/src/voice/prompt.ts`. Do **not** drop the `.ts` extension; Deno's resolver requires it. Root `tsconfig.base.json` has `allowImportingTsExtensions: true` so Node/Vitest accept the same paths.
- Stripe webhook signature verification uses the Web Crypto API (`packages/shared/src/payment/stripe-signature.ts`). Never ingest raw webhook JSON without `verifyStripeSignature` — the request body must be read as raw bytes *before* JSON-parse, or HMAC drift off.
- Every order money state change goes through one of: `finalize_voice_order` (voice, card), `finalize_cash_order` (admin, cash), `create_pending_card_order` (admin, card), or the `stripe_webhook` handler (pending→paid via Stripe). Client-side multi-row inserts into `orders` + `order_items` are banned — use an RPC so the boundary stays transactional.
- Stripe secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) and Telnyx secrets (`TELNYX_API_KEY`, plus **one of** `TELNYX_MESSAGING_PROFILE_ID` or `TELNYX_FROM_NUMBER`) live in `supabase/.env.local` (gitignored) for dev. When unset, `_shared/stripe.ts` and `_shared/telnyx.ts` fall through to deterministic mock mode — this is by design so the local stack works end-to-end without vendor test accounts. Set `STRIPE_MOCK_MODE=never` / `TELNYX_MOCK_MODE=never` to harden for production deployment.
- Telnyx sender resolution: if `TELNYX_MESSAGING_PROFILE_ID` is set, it wins — the Messages API POST sends `messaging_profile_id` and Telnyx routes across the 10DLC-registered number pool attached to the profile. Otherwise we fall back to `TELNYX_FROM_NUMBER` and post `from=<E.164>`. US production sending must use the messaging profile path for carrier compliance; direct `from` numbers are for non-US or pre-10DLC sends.
- The persisted SMS columns are still named `sms_messages.twilio_sid` / `twilio_status` (M3 schema artifact, retained to avoid a rename migration). Treat them as provider-agnostic message-id / status fields; they store Telnyx values now.
- Payment events (`payment_events.kind`): `stripe_webhook` rows require `stripe_event_id` + `stripe_event_type` (UNIQUE on `stripe_event_id` gates idempotency); `cash_at_counter` rows have both null and exist only as a manual-entry audit trail. The `payment_events_shape_chk` check constraint enforces this invariant.
- Stripe money fields must be integer cents. Any `line_total_cents / quantity`-style derivation MUST pass through `Math.round()` before going into a Stripe request — the division is mathematically an integer under our cart invariant but IEEE-754 can drift by a fractional cent, which Stripe rejects with a 400 and leaves the order stuck at `pending_payment`.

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
- **Local-first Supabase** for M1–M8 development (via `pnpm supabase start` + `pnpm supabase functions serve --no-verify-jwt` + Docker). The `supabase/` directory is the workspace root (`config.toml`, `migrations/`, `seed.sql`, `functions/`); treat it as the source of truth for local schema, test data, voice pipeline, and payment pipeline. Stripe and Telnyx run in mock mode locally (see Conventions). Cloud deployment infrastructure (wrangler configs + deploy workflow) is ready; live cloud stack setup is the M8 operational checklist in `github/ISSUES/008-m8-end-to-end-demo.md`. See [docs/project-status.md](docs/project-status.md) for milestone tracking.
- **Edge Function env vars.** Supabase injects `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` automatically at runtime — do not try to set them via `--env-file`; the CLI rejects env names starting with `SUPABASE_`. For non-Supabase secrets (Stripe, Telnyx, OpenAI), add them to `supabase/.env.local` (gitignored) and pass via `--env-file`. Missing keys gracefully fall through to mock mode unless `STRIPE_MOCK_MODE=never` / `TELNYX_MOCK_MODE=never` is set.
- **Stripe CLI for live webhook testing.** When developing against a real Stripe test account, run `stripe listen --forward-to http://127.0.0.1:54321/functions/v1/stripe_webhook` in a separate shell. The CLI prints a `whsec_...` secret — put that in `supabase/.env.local` as `STRIPE_WEBHOOK_SECRET` and re-serve functions. With `STRIPE_WEBHOOK_SECRET` unset the function accepts unsigned bodies for integration-test convenience.
- **Wrangler** (`wrangler@4.83.0`) is a pinned workspace dev dependency. Use `pnpm deploy:admin`, `pnpm deploy:kitchen`, `pnpm deploy:fns`, or `pnpm deploy:all` to deploy. The `deploy.yml` GitHub Actions workflow runs these automatically on push to `main`. Requires `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `SUPABASE_ACCESS_TOKEN`, and `SUPABASE_PROJECT_REF` GitHub Actions secrets.
- **Planned migrations** that are designed but not yet ready to apply live in `developer/planned-migrations/`. The file-number sequence in `supabase/migrations/` must remain gap-free and strictly ordered, so a migration is not promoted into `supabase/migrations/` until the milestone that owns it starts. Current queue: empty (`m11-restaurant-branding.sql` was promoted ahead of M11 to `0007_restaurant_branding.sql` because the customer-facing post-payment pages depend on per-restaurant branding — see `developer/branding.md`).
