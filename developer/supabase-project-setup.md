# DialTone — Supabase Project Setup

This guide covers bringing up a **cloud** Supabase project for DialTone. M1–M7 all ran against the local Supabase stack (`pnpm supabase start` + Docker); the cloud project is needed for **M8** (end-to-end demo), where Vapi / Stripe / Telnyx webhooks require publicly reachable Edge Function URLs. See [github/ISSUES/008-m8-end-to-end-demo.md](../github/ISSUES/008-m8-end-to-end-demo.md) for the full M8 operational checklist.

Assumption: you already have a Supabase account. These steps start at project creation, not sign-up.

---

## Goal

Create a **dev** Supabase project for DialTone and link this repo to it so the M8 path can proceed:

- create the Supabase project
- link the repo with the Supabase CLI (already installed as a pinned workspace dev dep)
- push all existing migrations (`0001` through `0006`, which already live under `supabase/migrations/`)
- seed the two-tenant fixture data (Sui's Sushi + Rival Ramen)
- regenerate typed database bindings for `packages/shared`
- wire the frontend env vars for `apps/admin` and `apps/kitchen`
- wire the Edge Function secrets (Stripe, Telnyx) via `supabase/.env.local` for local/dev and project secrets for cloud

Frontend deployment (Cloudflare Workers) is a separate track — see `apps/admin/wrangler.toml`, `apps/kitchen/wrangler.toml`, and `.github/workflows/deploy.yml`.

---

## Prerequisites

- Supabase account with access to an organization
- `pnpm` installed locally (the Supabase CLI rides as a pinned workspace dev dep — no separate install needed)
- this repo checked out and `pnpm install` run at least once
- `pnpm ci:fast` passing locally, as a sanity check before you start mutating a cloud project

The Supabase CLI is pinned in the root `package.json` `devDependencies` and invoked via `pnpm supabase ...`. Do **not** run `npm i -g supabase` — Supabase explicitly does not support global npm install, and we rely on the pinned version for reproducibility (AGENTS.md → Tooling).

Log in once (opens a browser for device flow):

```bash
pnpm supabase login
```

---

## 1. Create The Supabase Project

In the Supabase dashboard:

1. Open your organization.
2. Click `New project`.
3. Use a name like `dialtone-dev`.
4. Set a strong database password and store it somewhere safe.
5. Choose a region close to where you are developing.
6. Create the project and wait for provisioning to finish.

Recommended naming:

- `dialtone-dev`
- later: `dialtone-staging`
- later: `dialtone-prod`

DialTone should use separate Supabase projects per environment. Do not reuse one project for dev and prod.

---

## 2. Capture The Project Values

Once the project is ready, collect these values from the dashboard.

From `Project Settings` → `General`:

- `Project URL`
- `Project ID` / `Project Reference`

From `Project Settings` → `API`:

- `anon public` key
- `service_role` key

What each one is for:

- `Project URL`: browser clients and CLI linking
- `anon public` key: safe for the frontend apps
- `service_role` key: only for trusted server code and Edge Functions

Never put the `service_role` key in client-side `.env` files.

---

## 3. Link This Repo To The Cloud Project

The `supabase/` directory already exists in this repo (config, migrations, functions). You do **not** need to run `supabase init` — that was done in M3.

Link the workspace to the hosted project:

```bash
pnpm supabase link --project-ref <your-project-ref>
```

Replace `<your-project-ref>` with the value from the dashboard. Linking persists the project ref in `supabase/.temp/` (gitignored) so subsequent `db push` / `gen types --linked` calls know where to go.

---

## 4. Apply All Migrations

The migration set lives in [supabase/migrations/](/home/scotton/dev/projects/dialtone/supabase/migrations) and currently contains (in application order):

- `0001_initial.sql` — full schema from `developer/dialtone-schema.sql` (tables, enums, triggers, RLS, `pgvector` + `citext` + `pgcrypto` extensions)
- `0002_realtime.sql` — adds `orders`, `order_items`, `order_item_modifiers`, `reservations` to `supabase_realtime`
- `0003_staff_rls_fix.sql` — fixes a staff-table RLS recursion discovered during M5
- `0004_location_tax.sql` — adds `locations.tax_rate_bps` (integer basis points)
- `0005_finalize_voice_order_fn.sql` — atomic voice-order SQL function
- `0006_m7_payments.sql` — M7 payments schema: `payment_method` / `payment_event_kind` enums, `orders.payment_method` / `orders.created_by_staff_id` / `orders.stripe_payment_url`, `payment_events.kind` + shape-check, `finalize_cash_order` + `create_pending_card_order` RPCs

Push all of them to the linked project with a single command:

```bash
pnpm supabase db push
```

This creates tables, enums, triggers, RLS policies, and installs the `pgcrypto` / `citext` / `vector` extensions. No manual `create extension` step is needed — the migrations handle it.

If you add a new migration later, `pnpm supabase db push` detects and applies only the new files. Never patch the cloud project by hand in the SQL editor; add a numbered migration instead so the set stays replayable against fresh environments.

---

## 5. Load Seed Data

`supabase/seed.sql` runs on `pnpm supabase db reset` locally. Cloud projects don't auto-run it — you push seeds explicitly when you want them.

The seed ships **two tenants** on purpose:

- **Sui's Sushi** — full menu, 7 categories, 25+ items with modifier groups, operating hours, reservation rules, 12 dining tables, 3 staff users
- **Rival Ramen** — minimal menu + one staff user; exists specifically to exercise cross-tenant RLS isolation in `packages/shared/test/db/rls.test.ts`

**Do not remove the second tenant** — the RLS suite will fail. (See AGENTS.md → Testing conventions.)

For a dev cloud project, the simplest approach is to paste `supabase/seed.sql` into the Supabase Studio SQL Editor and run it once. Alternatively, pipe through `psql` with the connection string from `Project Settings → Database → Connection string`:

```bash
psql "postgresql://postgres:<db-password>@db.<project-ref>.supabase.co:5432/postgres" -f supabase/seed.sql
```

For staging/prod, you'll typically load a minimal real-restaurant seed via the admin UI rather than this dev fixture. The test fixture (Sui's / Rival) only belongs in dev.

---

## 6. Verify Realtime Publication

`0002_realtime.sql` adds `orders`, `order_items`, `order_item_modifiers`, and `reservations` to `supabase_realtime` during migration push — nothing manual to run.

To verify on the linked project, open **Supabase Studio → SQL Editor** (cloud dashboard, not the local Studio) and run:

```sql
select schemaname, tablename
from pg_publication_tables
where pubname = 'supabase_realtime'
  and tablename in ('orders','order_items','order_item_modifiers','reservations')
order by tablename;
```

Expect four rows. If any are missing, add a follow-up migration rather than patching the remote by hand.

---

## 7. Confirm Auth Configuration

DialTone uses Supabase Auth with email/password (admin + kitchen apps). In the Supabase dashboard:

1. Open `Authentication → Providers`.
2. Confirm email/password sign-in is **enabled**.
3. Leave social auth off unless you explicitly want it.
4. Under `Authentication → URL Configuration`, set `Site URL` to the production admin URL (or `http://localhost:5173` during dev) and add the Cloudflare Workers admin URL (`https://admin.dialtone.menu`) to the redirect allow-list once it's provisioned.

---

## 8. Wire Frontend Env Vars

Both frontend apps need the same public Supabase values. Create:

- `apps/admin/.env.local`
- `apps/kitchen/.env.local`

Contents of each:

```bash
VITE_SUPABASE_URL=https://<your-project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<your-anon-public-key>
VITE_SENTRY_DSN=
VITE_SENTRY_ENVIRONMENT=development
```

Notes:

- `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are consumed by the apps.
- Sentry can stay blank until the project exists.
- Do **not** add `service_role` to either app. Repo convention: `service_role` is only used in Edge Functions.

For the Cloudflare Workers production deploy, set the same three `VITE_*` vars in `apps/admin/wrangler.toml` / `apps/kitchen/wrangler.toml` `[vars]` blocks (or via `wrangler secret put` for anything sensitive).

---

## 9. Wire Edge Function Secrets

Edge Functions need non-Supabase secrets for Stripe and Telnyx. For **local dev**, put them in `supabase/.env.local` (gitignored):

```bash
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...

TELNYX_API_KEY=KEY...
# Use ONE of the following two — messaging profile wins if both are set.
# TELNYX_MESSAGING_PROFILE_ID is required for US 10DLC compliance.
TELNYX_MESSAGING_PROFILE_ID=...
# TELNYX_FROM_NUMBER=+16296001047   # fallback for pre-10DLC / test sends
```

Then `pnpm supabase functions serve --env-file supabase/.env.local --no-verify-jwt` for local testing.

When any of these is **unset**, `_shared/stripe.ts` and `_shared/telnyx.ts` fall through to deterministic mock mode — intentional so the local stack runs end-to-end without vendor accounts. See AGENTS.md → Conventions. The hardening knobs `STRIPE_MOCK_MODE=never` / `TELNYX_MOCK_MODE=never` turn mock mode off.

For the **cloud project**, set the same keys as function secrets:

```bash
pnpm supabase secrets set \
  STRIPE_SECRET_KEY=sk_live_... \
  STRIPE_WEBHOOK_SECRET=whsec_... \
  TELNYX_API_KEY=KEY... \
  TELNYX_MESSAGING_PROFILE_ID=... \
  STRIPE_MOCK_MODE=never \
  TELNYX_MOCK_MODE=never
```

(Use `TELNYX_FROM_NUMBER=+1...` instead of `TELNYX_MESSAGING_PROFILE_ID` only if you're sending from a single DID — not recommended for US production, which requires 10DLC via a messaging profile.)

`STRIPE_WEBHOOK_SECRET` comes from either:

- Stripe Dashboard → Developers → Webhooks → endpoint → `Signing secret` (once you've registered the Edge Function URL as a webhook endpoint), or
- Stripe CLI `stripe listen --forward-to <edge-url>` output (for local testing with real Stripe).

---

## 10. Deploy Edge Functions

Once migrations are pushed and secrets are set, deploy the Edge Functions:

```bash
pnpm supabase functions deploy vapi_call_start
pnpm supabase functions deploy vapi_get_menu
pnpm supabase functions deploy vapi_add_item
pnpm supabase functions deploy vapi_remove_last_item
pnpm supabase functions deploy vapi_finalize_order
pnpm supabase functions deploy vapi_call_end
pnpm supabase functions deploy stripe_webhook
pnpm supabase functions deploy admin_create_manual_order
```

Or use the convenience script:

```bash
pnpm fn:deploy
```

Each gets a URL like `https://<project-ref>.supabase.co/functions/v1/<function-name>`. Register `stripe_webhook`'s URL as a webhook endpoint in the Stripe Dashboard before live-mode testing — without that, Stripe events never reach the function.

---

## 11. Generate Database Types

From the repo root:

```bash
pnpm supabase gen types typescript --linked --schema public > packages/shared/src/supabase/types.ts
```

This replaces the committed types with types generated against your linked cloud project. In practice, local types generated via `--local` are what live in the repo — they should match after a clean `db push`, so if the file diffs you likely have a drift between local migrations and what's applied on the cloud project.

---

## 12. Verify The Setup

Run:

```bash
pnpm ci:fast
pnpm ci:full
```

Then verify in the Supabase dashboard:

- the public schema tables exist (20 tables per `0001_initial.sql`)
- `vector`, `citext`, `pgcrypto` extensions are installed
- RLS is enabled on every tenant-scoped table
- `orders`, `order_items`, `order_item_modifiers`, `reservations` are in `supabase_realtime`
- `Edge Functions` tab lists all 8 deployed functions
- `Authentication → Providers` shows email/password enabled

Ready for:

- Vapi assistant wired to the Edge Functions URLs
- Stripe webhook endpoint registered and test-mode payments flowing
- Telnyx number with 10DLC-registered messaging profile and live SMS delivery
- Cloudflare Workers deploy of the admin + kitchen apps (`.github/workflows/deploy.yml`)

---

## Recommended Next Steps

After the cloud project exists and `db push` + `fn:deploy` succeed:

1. Register the `stripe_webhook` URL in the Stripe Dashboard and confirm test events arrive (`stripe listen --forward-to <edge-url>` for local bridging, direct endpoint for cloud).
2. Wire the Vapi assistant to the 6 `vapi_*` Edge Function URLs.
3. Onboard Telnyx (10DLC brand + campaign + messaging profile registration is the longest lead time — start early).
4. Run the M8 end-to-end demo checklist: [github/ISSUES/008-m8-end-to-end-demo.md](../github/ISSUES/008-m8-end-to-end-demo.md).
5. Deploy the admin + kitchen apps to Cloudflare Workers via `.github/workflows/deploy.yml` (manual `workflow_dispatch` the first time, then auto-on-CI-pass).

---

## Security Notes

- Use separate Supabase projects for dev, staging, and prod. Never point dev code at a prod project.
- Keep `service_role` out of all client apps — it is only consumed by Edge Functions via injected env, never `VITE_` vars.
- Treat the committed `supabase/migrations/*.sql` as authoritative; `developer/dialtone-schema.sql` is the design-doc mirror and may drift during a feature branch.
- Do not test Vapi, Stripe, or Telnyx against a production Supabase project from local development. Use the dev project with Stripe test-mode credentials and a Telnyx test-only DID.
- When rotating Stripe/Telnyx keys, rotate them in **both** `supabase/.env.local` (local dev) and the cloud project's function secrets (`pnpm supabase secrets set`).
