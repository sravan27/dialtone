# DialTone Git Flow

Visual model of the protected-branch CI/CD workflow for DialTone development and deployment.

```mermaid
flowchart TD
    A["Create feature branch<br/>(feat/*, fix/*, chore/*)"] --> B["Push & Create PR to main"]
    B --> C["CI: Fast lane<br/>(lint + typecheck + unit)"]
    C -->|FAIL| D["⚠️ Fix issues<br/>commit & push"]
    D --> C
    C -->|PASS| E["CI: Full lane<br/>(integration + coverage)"]
    E -->|FAIL| D
    E -->|PASS| F["✅ All checks green"]
    F --> G["Merge PR to main<br/>(--merge --delete-branch)"]
    G --> H["Auto-deploy to staging<br/>(admin-staging, kitchen-staging)"]
    H --> H2{"PR adds<br/>supabase/migrations/<br/>00XX_*.sql?"}
    H2 -->|Yes| H3["⚠️ MANUAL<br/>gh workflow run migrate.yml<br/>-f environment=staging<br/>-f confirm=staging"]
    H2 -->|No| I
    H3 --> I["pnpm release:prod<br/>(scripts/release-to-prod.sh)<br/>Creates release/* branch,<br/>squash-syncs main, opens PR"]
    I --> J["CI runs on release branch<br/>(same gates as feature PR)"]
    J -->|FAIL| K["⚠️ Fix in new PR<br/>back to main first"]
    K --> B
    J -->|PASS| L["✅ Release PR green"]
    L --> M["gh pr merge &lt;n&gt; --squash<br/>(only squash allowed on prod)"]
    M --> N["Auto-deploy to production<br/>(admin.dialtone.menu,<br/>kitchen.dialtone.menu)"]
    N --> N2{"Release contained<br/>a migration?"}
    N2 -->|Yes| N3["⚠️ MANUAL<br/>gh workflow run migrate.yml<br/>-f environment=production<br/>-f confirm=production"]
    N2 -->|No| Z["Done"]
    N3 --> Z

    style A fill:#0277bd,color:#fff
    style F fill:#388e3c,color:#fff
    style L fill:#388e3c,color:#fff
    style H fill:#f57f17,color:#fff
    style N fill:#f57f17,color:#fff
    style D fill:#d84315,color:#fff
    style K fill:#d84315,color:#fff
    style H3 fill:#c2185b,color:#fff
    style N3 fill:#c2185b,color:#fff
```

## Stages

### 1. Feature Development
- Create a feature/fix/chore branch from `main`
- Push and create a PR targeting `main`

### 2. CI Gates (Sequential)
- **Fast lane**: lint (ESLint), typecheck (tsc), unit tests (vitest)
- **Full lane**: integration tests (Supabase live), coverage gate (85% on implemented)
- Any failure loops back: fix → commit → push → re-run

### 3. Merge to Main
- When all checks pass, merge PR with `--merge --delete-branch`
- GitHub Actions auto-deploys to **staging** environment

### 4. Release to Production
- Run `pnpm release:prod` (wraps `scripts/release-to-prod.sh`)
  - Creates a `release/main-to-prod-<date>` branch off `origin/prod`
  - Squash-merges `origin/main` into it (single non-merge commit)
  - Auto-resolves recurring conflict files by taking `main`
  - Pushes the branch and opens a PR targeting `prod`
- Same CI gates run on the release branch
- If release PR fails: fix in a new PR to `main`, then re-run `pnpm release:prod`
- When CI is green: `gh pr merge <number> --squash`
- GitHub Actions auto-deploys to **production**

> **Why a release branch instead of `main → prod` directly?**  
> The `prod` ruleset prohibits merge commits and requires changes via PR. A direct
> `main → prod` PR produces a merge commit when merged. The `--squash` strategy on
> a release branch avoids this but structurally diverges `prod` from `main` on
> every release (same 3 files conflict each time). The release script handles that
> automatically. Rebase and auto-merge are both disabled on this repo.

## Production release checklist

The actionable sequence end-to-end. Use this verbatim when shipping a release.

### Pre-release sanity

1. On `main`, working tree clean. CI on `main` is green. All PRs intended for this release are merged.
2. `pnpm ci:fast` locally — confirms lint + typecheck + unit tests pass against current main.

### Stage the release

1. From `main`, run:

   ```bash
   pnpm release:prod
   ```

   Creates `release/main-to-prod-YYYY-MM-DD`, squash-syncs main into it, auto-resolves the three recurring conflict files (developer journal, `prompt.ts`, `vapi_call_start/index.ts`), pushes, and opens the PR into `prod`. Note the PR number printed at the end.

2. Wait for the release PR's CI to go green (Fast lane + Full lane).

### Verify prod migration state

1. Open Supabase Dashboard → **prod project** → SQL Editor. Run:

   ```sql
   select version, name
   from supabase_migrations.schema_migrations
   order by version desc
   limit 15;
   ```

2. Compare the top result against the highest-numbered file in `supabase/migrations/` on `main`:

   ```bash
   git ls-tree -r origin/main -- supabase/migrations/ | awk '{print $4}' | sort | tail -3
   ```

   They should match.

3. **If there's a gap** — trigger [`migrate.yml`](../.github/workflows/migrate.yml) with `environment=production` (see [Per-environment commands](#per-environment-commands) below). Re-run the SQL above to confirm the latest applied version now matches the code. **Never skip this step on a release with new migration files** — `deploy.yml` does NOT run migrations, and a new function landing against a missing table is a 500-fest.

### Merge + deploy

1. Squash-merge the release PR:

   ```bash
   gh pr merge <release-pr-number> --squash
   ```

   Squash is the only merge style the `prod` branch ruleset allows. Don't use `--merge` or `--rebase`.

2. Watch [`deploy.yml`](../.github/workflows/deploy.yml) in Actions. It pushes admin + kitchen apps + every Edge Function to production (~3-5 minutes). End state should be green.

### Post-deploy smoke test

1. Visit [admin.dialtone.menu](https://admin.dialtone.menu), sign in, confirm the orders page loads without errors.
2. For releases touching payment, carrier, or voice paths: place a real end-to-end test order against a sandbox-friendly restaurant in prod.
3. Spot-check Supabase Dashboard → prod → Edge Functions → recent invocations for any 500 spike.

---

## Migrations (manual gate)

Migrations are the one piece of the deploy chain that is **not** automated.
`.github/workflows/migrate.yml` is `workflow_dispatch`-only — auto-deploy never
runs it. This is intentional: schema changes are one-way and can lose data, so
they're gated by explicit human action.

### When to run

Run `migrate.yml` whenever a PR adds a new file under `supabase/migrations/`.
Otherwise: don't.

| Diff includes | Run migrate.yml? |
| --- | --- |
| New file `supabase/migrations/00XX_*.sql` | **Yes — staging then prod** |
| Edits to an already-applied migration file | No (don't edit applied migrations — write a new one) |
| Only TypeScript / React / Edge Functions / tests / docs | No |
| Only `packages/shared/src/supabase/types.ts` regen | No (the regen is the local view of an already-applied migration) |

### Per-environment commands

Staging (after merge to `main`):

```bash
gh workflow run migrate.yml -f environment=staging -f confirm=staging
```

Production (after merge to `prod`):

```bash
gh workflow run migrate.yml -f environment=production -f confirm=production
```

The `confirm=` value must literally match the environment name — typo guard
against accidental prod migrations.

### Order of operations

Per environment, the safe order is:

1. PR merges → Deploy auto-fires → admin / kitchen / Edge Functions land on cloud
2. **At this moment** the new code expects the new schema, but the database is
   still on the old schema. Voice/manual orders may 5xx until step 3 completes.
3. Run `migrate.yml` against that environment
4. Smoke-test

The gap between step 1 and step 3 is short (minutes). For changes where the new
code immediately exercises the new schema (e.g. an Edge Function calling a new
RPC parameter), get steps 1 and 3 done in quick succession.

### Why not auto

This pattern has bitten the project several times — see AGENTS.md follow-up #5.
The trade-off: an auto-migrate-on-merge would mean any accidentally-merged
broken migration immediately corrupts staging or prod. The manual gate forces
a human to read the SQL diff before firing it. Future hardening options
(dry-run report, PR-label-gated auto-apply) are tracked but not yet implemented.

## Key Points

- **Protected branches**: `main` and `prod` require all changes via PR, all checks to pass
- **No direct pushes**: all changes flow through PRs
- **prod merge strategy**: squash only (rebase and merge-commit are both disabled)
- **Idempotent CI**: re-running checks on the same commit produces the same result
- **Staging validates first**: always test in staging before production release
- **Migrations**: see [Migrations (manual gate)](#migrations-manual-gate) above — run `migrate.yml` manually (staging first, then prod) for any PR adding a new `supabase/migrations/00XX_*.sql` file
- **Hotfix pattern**: `hotfix/*` branches PR to `prod`, cherry-pick back to `main` after merge
