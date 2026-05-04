# AGENTS.md — DialTone

Instructions for AI coding agents working in this repository.

## Current state

**M10 complete** (May 3, 2026). Knowledge Base (RAG) pipeline shipped: migration `0012_m10_knowledge_rpcs.sql` adds `knowledge_replace_chunks()` (atomic delete-then-insert) + `knowledge_lookup()` (kNN cosine via pgvector). Three new Edge Functions: `knowledge_reindex` (JWT-gated chunk + embed + atomic replace), `vapi_lookup_knowledge` (retrieval with per-candidate threshold filtering — preserves dietary-safety while not blocking strong off-category matches), `knowledge_preview` (admin Q&A preview, same retrieval path as voice). Shared modules under `packages/shared/src/voice/`: `embedding.ts` (OpenAI `text-embedding-3-small` with deterministic content-aware mock vectors when key unset), `chunk.ts` (paragraph/sentence-aware chunking with overlap), `knowledge.ts` (mode-aware per-category thresholds + `applyThresholds`). Tool catalog gates `lookup_knowledge` on `knowledge_base_enabled`; dispatcher in `vapi_call_start` routes to the new function. Admin `/settings/knowledge` page with CRUD + reindex + index_status badge + Q&A preview. Seed has narrow topic-per-source FAQ entries calibrated against real OpenAI cosines. `pnpm ci:fast` 279/279, `pnpm test:integration` 109/109.

**Roadmap reshuffled May 3, 2026** — original M11 (Staff + polish + settings) and M12 (Production readiness) pushed down by one to make room for a new M11 (End-to-end testing) between RAG and the polish phase. Rationale: polish work needs a functional codebase to polish, and E2E testing on a feature-complete codebase is the cleanest gate before in-product hardening. New shape: M10 RAG → M11 E2E testing → M12 Staff + polish + settings → M13 Production readiness. Total milestone count grows from 12 to 13.

Next focus: M11 End-to-end testing — Vapi live-call testing against cloud `vapi_call_start`, real-Stripe + real-Telnyx smoke, failure-mode rehearsals, reservation reminder cron live-fire (enable `pg_cron` + `pg_net`, set GUCs), cross-browser/device QA, load + concurrency tests under realistic load (especially the reservation double-booking lock), and a security verification pass. Findings drive the M12 polish fix-list.

See [docs/project-status.md](docs/project-status.md) for milestone tracking and [developer/developer-journal.md](developer/developer-journal.md) for the chronological narrative.

Key artifacts in the repo:

- [docs/PRD-DialTone-2026-04-17.md](docs/PRD-DialTone-2026-04-17.md) — authoritative product scope for v1
- [developer/](developer/) — schema, schema notes, Vapi prompt, tech-stack rationale, developer journal, testing plan, planned migrations (`planned-migrations/`)
- [supabase/](supabase/) — local Supabase workspace (`config.toml`, `migrations/`, `seed.sql`, `functions/` — Vapi ordering + reservation Edge Functions)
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
- **Browser-callable Edge Functions need CORS preflight handling.** `_shared/http.ts` exports `handlePreflight(req)` — call it as the very first thing inside `Deno.serve(async (req) => { ... })` for any function the admin or kitchen apps invoke. Server-to-server callers (Vapi, Stripe webhook) ignore the CORS headers, so adding the call is harmless even where it isn't strictly needed. M6 originally assumed Vapi-only traffic; M7's `admin_create_manual_order` exposed the gap.
- **Auth init must bootstrap from `getSession()` AND subscribe to `onAuthStateChange`.** Both `apps/admin/src/lib/auth-context.tsx` and `apps/kitchen/src/app.tsx` follow this pattern: `void supabase.auth.getSession().then(handleSession)` + listener early-returns on `INITIAL_SESSION` to avoid duplicate DB queries. Relying on `INITIAL_SESSION` alone wedges the spinner forever in some browser/SDK combinations (PR #1).
- **Per-restaurant branding lives on `restaurants` (six nullable columns: `display_name`, `logo_url`, `primary_color`, `secondary_color`, `font`, `tagline`).** See [developer/branding.md](developer/branding.md) for the schema, fallback rules, and access patterns. For unauthenticated surfaces (the customer-facing `/orders/:id/{paid,cancel}` pages), use the `get_restaurant_branding(order_id uuid)` SECURITY DEFINER RPC granted to `anon` — it's scoped by the opaque order_id and returns only the safe brand subset. For admin/kitchen surfaces, the branding columns ride along on the `restaurants` row already loaded by `useAuth()`. Pure helpers for safe rendering live in `apps/admin/src/lib/branding.ts` (`safeFontFamily`, `googleFontHref`, `hexToRgba`, fallback constants).
- **Customer-facing post-payment routes live in the admin app at `admin.dialtone.menu`, NOT the marketing site.** `/orders/:id/paid` and `/orders/:id/cancel` are registered as PUBLIC routes above the `ProtectedRoute` wrapper in [apps/admin/src/app.tsx](apps/admin/src/app.tsx) — customers paying via SMS link have no admin session. The Edge Function default for `DIALTONE_PUBLIC_BASE_URL` is `https://admin.dialtone.menu` (changed from `https://dialtone.menu` in PR #4); both `admin_create_manual_order` and `vapi_finalize_order` use it to build `success_url` + `cancel_url`. The marketing site at dialtone.menu has no `/orders/...` routes — never wire it as a redirect target.
- **Stripe has three parallel environments per account** (live mode, legacy `/test/...` test mode, Workbench Sandboxes). API keys + webhooks must come from the SAME env or events fire in env A and look for a webhook in env B (silent failure, `pending_webhooks: 0`). The reliable resolution pattern: register webhooks via Stripe Workbench's Shell tab using `stripe webhook_endpoints create ...` — the Shell runs in whatever env you're currently viewing. Captured in [developer/m8-live-demo-checklist.md](developer/m8-live-demo-checklist.md) "Lessons learned".
- **Reservation reminders run as a scheduled Edge Function**, not pure plpgsql. `dispatch_reservation_reminders` is service-role gated, reuses `dispatchSms` (so the Telnyx + mock-mode path stays single-source), and is idempotent via `WHERE status='confirmed' AND reminded_at IS NULL`. Migration `0011_m9_reminder_loop.sql` ships the `cron.schedule` row that POSTs to it once per minute. Production deploys must enable `pg_cron` + `pg_net` (Supabase Dashboard → Database → Extensions) and set GUCs `app.functions_url` + `app.service_role_key` before the cron will actually fire — the migration's `do $$ … if to_regnamespace('cron') is not null then …` guard keeps `db reset` working locally where the extensions are absent.
- **Reservation double-booking is prevented by `SELECT … FOR UPDATE` on `reservation_rules`**, not on the reservations rows themselves. The rules row is a natural single-row-per-location sentinel — locking it serializes every concurrent booking attempt for that location through a single queue, and each waiter re-runs `check_reservation_availability` inside the lock before inserting. Don't replace this with row-level locks on `reservations` (no row exists yet) or with advisory locks (less self-documenting). Tested by the parallel-create race in `packages/shared/test/db/reservations.test.ts`.
- **Embedding mock-mode pattern (M10).** `packages/shared/src/voice/embedding.ts`'s `embedText` / `embedBatch` fall through to deterministic content-aware mock vectors when `OPENAI_API_KEY` is unset. The mock is a hashed-word-bag built from non-stopword words in the input — semantically dumb, but produces stable cosines so two inputs sharing keywords score higher than two with disjoint vocabulary. Set `OPENAI_MOCK_MODE=never` in production to harden. CI integration tests run in mock mode (no OpenAI key needed); a developer with a key set in `supabase/.env.local` runs against live OpenAI automatically.
- **Knowledge retrieval thresholds are per-category AND per-mode.** In `packages/shared/src/voice/knowledge.ts`: live-mode (real OpenAI) is `dietary=0.55`, `parking/location/catering=0.45`, `faq/menu_detail/about/other=0.40`. Mock-mode is roughly half: `0.30/0.25/0.20`. The dietary > parking > faq ordering is the load-bearing safety property — dietary requires the tightest semantic alignment, so an off-topic question loosely matching a dietary chunk doesn't return it. Per-restaurant overrides deferred to M12 (no real-call data yet).
- **Knowledge retrieval uses per-candidate threshold filtering, not "use top candidate's category".** Each chunk in the kNN result is judged against its own category's bar via `applyThresholds()` in `packages/shared/src/voice/knowledge.ts`. Why: a weak dietary match (top-ranked but below 0.55) gets dropped — preserving the safety property — but a strong FAQ chunk that ranked second still surfaces above its own 0.40 bar. Earlier "use top's category" design rejected for letting a weak dietary top-ranker block legitimate FAQ matches.
- **Cross-tenant scoping in `vapi_lookup_knowledge` is enforced by the `knowledge_lookup` SQL RPC**, which scopes on `restaurant_id` derived from `voice_calls.raw_payload`, NOT from caller-supplied params. The RPC bypasses RLS via SECURITY DEFINER, so the SQL `where c.restaurant_id = $1` is the only thing standing between Sui's Sushi and Rival Ramen here. Same trust model as the other `vapi_*` functions; tested in `packages/shared/test/db/knowledge.test.ts` cross-tenant case.
- **Knowledge sources should be narrow, single-topic.** OpenAI `text-embedding-3-small` produces low cosines for multi-topic chunks vs single-topic queries. A multi-topic FAQ blob (kids menu + wifi + payments + Mondays) tops out around 0.37 for any individual sub-topic — below the FAQ threshold. The seed splits FAQ entries into one source per topic and the admin form copy guides owners toward the same pattern.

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

## Open follow-ups (May 3, 2026)

Tracked here so a future agent can pick up without re-discovering. All are pre-launch hardening, not pre-demo blockers — Path A demo is shipped and live.

1. ~~**Admin chrome branding.**~~ **DONE (PR #10, merged May 3, 2026).** Admin sidebar wordmark uses `display_name`/`primary_color`, nav active state uses brand color, body font + Google Fonts injected dynamically. Primary `Button` reads `--brand-primary` CSS var with `#10b981` fallback.

2. **Kitchen "Ready" SMS dispatch.** When kitchen taps Preparing or Ready, an SMS fires to the customer. Replaced the kitchen app's direct DB write with a new `kitchen_advance_order` Edge Function (auth check → optimistic-concurrency status update → `dispatchSms` → return updated order). **`restaurants.sms_status_updates` opt-out is NOT yet wired** — the column does not exist. SMS fires unconditionally for now. Originally tagged M11 in this doc; after the May 3, 2026 roadmap reshuffle this falls under **M12 Staff + polish + settings**.

   **M12 requirement:** Add `ALTER TABLE restaurants ADD COLUMN sms_status_updates boolean NOT NULL DEFAULT true` migration + Settings UI toggle. Then gate the `dispatchSms` call inside `kitchen_advance_order/index.ts` (between the optimistic-concurrency UPDATE and the `dispatchSms(...)` call) on the new column.

3. ~~**Path B — Vapi voice integration.**~~ **DONE (PR #8, merged May 3, 2026).** `vapi_call_start` is now a dispatcher on `message.type` that returns the correct Vapi `assistant-request` response shape (`{ assistant: { firstMessage, model: { messages, tools, functions } } }`), handles `tool-calls` (routes to existing Edge Functions, returns `{ results: [...] }`), `end-of-call-report` (patches call row, propagates errors as 500), and `status-update`/`hang` (no-op `{ received: true }`). Integration tests updated to assert against Vapi's documented schema (18/18 passing). Point the Vapi assistant's Server URL at `vapi_call_start` to go live.

4. **Production cron config for reservation reminders.** Migration `0011_m9_reminder_loop.sql` ships the `cron.schedule(...)` call but it only runs when `pg_cron` is installed (gated by `to_regnamespace('cron')`). To activate in cloud Supabase: enable `pg_cron` + `pg_net` extensions in the Dashboard, then `alter database postgres set app.functions_url = '<project-functions-url>'` and `alter database postgres set app.service_role_key = '<service-role-jwt>'`, then re-apply the migration so the schedule INSERT runs against the now-present `cron` schema. Until that's done in cloud, reminder SMS won't fire — the Edge Function works, the cron just never invokes it.
