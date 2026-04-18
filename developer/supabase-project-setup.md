# DialTone — Supabase Project Setup

This guide is for creating the first DialTone Supabase project now that M1 is complete.

Assumption: you already have a Supabase account. These steps start at project creation, not sign-up.

---

## Goal

Create a **dev** Supabase project for DialTone and connect this repo to it so M3 can proceed:

- create the Supabase project
- link the repo with the Supabase CLI
- apply the initial schema from `developer/dialtone-schema.sql`
- enable the realtime tables needed for the kitchen app
- generate typed database bindings for `packages/shared`
- wire the client env vars for `apps/admin` and `apps/kitchen`

---

## Prerequisites

- Supabase account with access to an organization
- Supabase CLI installed locally
- `pnpm` installed locally
- this repo checked out and M1 already passing (`pnpm check`, `pnpm build`)

If the CLI is not installed yet:

```bash
brew install supabase/tap/supabase
```

Or on Linux:

```bash
npm install -g supabase
```

Then log in once:

```bash
supabase login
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

## 3. Initialize Supabase In This Repo

From the repo root:

```bash
supabase init
```

This creates a local `supabase/` directory for config, migrations, and functions.

Then link the repo to the hosted project:

```bash
supabase link --project-ref <your-project-ref>
```

Replace `<your-project-ref>` with the value from the dashboard.

---

## 4. Add The Initial Migration

The authoritative schema already exists in [developer/dialtone-schema.sql](/home/scotton/dev/projects/dialtone/developer/dialtone-schema.sql).

Create the first migration file inside `supabase/migrations/` and paste the schema into it. Suggested name:

```text
supabase/migrations/0001_initial.sql
```

The simplest workflow is:

1. create `supabase/migrations/0001_initial.sql`
2. copy the contents of `developer/dialtone-schema.sql` into it

Why this matters:

- `developer/dialtone-schema.sql` is the design source of truth right now
- `supabase/migrations/0001_initial.sql` becomes the applied migration source for the project

Keep them aligned until the repo fully transitions to migration-first workflow.

---

## 5. Apply The Schema

Push the migration to the linked dev project:

```bash
supabase db push
```

This should create:

- tables
- enums
- triggers
- RLS policies
- extensions including `vector`

The schema already includes:

- `create extension if not exists "pgcrypto"`
- `create extension if not exists "citext"`
- `create extension if not exists "vector"`

So you should not need to enable `pgvector` separately if the migration applies cleanly.

---

## 6. Enable Realtime Publications

After the schema is applied, run the realtime publication statements manually.

The schema file leaves these as comments on purpose. Run them in the Supabase SQL editor:

```sql
alter publication supabase_realtime add table orders;
alter publication supabase_realtime add table order_items;
alter publication supabase_realtime add table order_item_modifiers;
alter publication supabase_realtime add table reservations;
```

Why manual:

- Supabase environments can differ slightly on first setup
- the publication may not exist yet at migration authoring time
- this avoids silent failure during initial bootstrap

---

## 7. Configure Auth For M4

DialTone plans to use Supabase Auth with email/password.

In the Supabase dashboard:

1. Open `Authentication`.
2. Confirm email/password sign-in is enabled.
3. Leave social auth off for now unless you explicitly want it.

You do not need to build the auth UI yet, but the provider should be enabled before M4 starts.

---

## 8. Wire Frontend Env Vars

Both frontend apps need the same public Supabase values.

Create these files:

- `apps/admin/.env.local`
- `apps/kitchen/.env.local`

Use:

```bash
VITE_SUPABASE_URL=https://<your-project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<your-anon-public-key>
VITE_SENTRY_DSN=
VITE_SENTRY_ENVIRONMENT=development
```

Notes:

- `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are consumed by the apps
- Sentry can stay blank until the project exists
- do not add `service_role` to either app

---

## 9. Generate Database Types

Once the schema is applied, replace the placeholder shared database types.

From the repo root:

```bash
supabase gen types typescript --linked --schema public > packages/shared/src/supabase/types.ts
```

This replaces the M1 placeholder in [packages/shared/src/supabase/types.ts](/home/scotton/dev/projects/dialtone/packages/shared/src/supabase/types.ts) with real generated types.

That step is part of finishing M3 cleanly.

---

## 10. Verify The Setup

Run:

```bash
pnpm check
pnpm build
```

Then verify in the Supabase dashboard:

- the public schema tables exist
- `vector` extension is installed
- RLS is enabled on the expected tables
- `orders`, `order_items`, `order_item_modifiers`, and `reservations` are in `supabase_realtime`

At that point the project is ready for:

- seed data for Sui's Sushi
- auth wiring
- realtime kitchen work
- admin CRUD against real tables

---

## Recommended Next Steps For DialTone

After the project exists, M3 should proceed in this order:

1. add `supabase/migrations/0001_initial.sql`
2. run `supabase db push`
3. enable realtime publications
4. generate `packages/shared` database types
5. seed one dev restaurant, one location, hours, and one staff user

---

## Security Notes

- Use separate Supabase projects for dev, staging, and prod.
- Keep `service_role` out of all client apps.
- Treat `developer/dialtone-schema.sql` as authoritative unless and until migrations become the new single source of truth.
- Do not test Vapi, Stripe, or Twilio against a future production project from local development.