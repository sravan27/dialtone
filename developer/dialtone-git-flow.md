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
<<<<<<< HEAD
    H --> I["Create Release PR<br/>main → prod"]
    I --> J["CI runs on release PR<br/>(same gates as feature PR)"]
    J -->|FAIL| K["⚠️ Fix in new PR<br/>back to main first"]
    K --> B
    J -->|PASS| L["✅ Release PR green"]
    L --> M["Merge Release PR to prod<br/>(--merge)"]
=======
    H --> I["pnpm release:prod<br/>(scripts/release-to-prod.sh)<br/>Creates release/* branch,<br/>squash-syncs main, opens PR"]
    I --> J["CI runs on release branch<br/>(same gates as feature PR)"]
    J -->|FAIL| K["⚠️ Fix in new PR<br/>back to main first"]
    K --> B
    J -->|PASS| L["✅ Release PR green"]
    L --> M["gh pr merge &lt;n&gt; --squash<br/>(only squash allowed on prod)"]
>>>>>>> origin/main
    M --> N["Auto-deploy to production<br/>(admin.dialtone.menu,<br/>kitchen.dialtone.menu)"]
    
    style A fill:#0277bd,color:#fff
    style F fill:#388e3c,color:#fff
    style L fill:#388e3c,color:#fff
    style H fill:#f57f17,color:#fff
    style N fill:#f57f17,color:#fff
    style D fill:#d84315,color:#fff
    style K fill:#d84315,color:#fff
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
<<<<<<< HEAD
- Create a new PR from `main` → `prod` (manual step)
- Same CI gates run on the release PR
- If release PR fails: create a new PR back to `main`, fix there, then re-create release PR
- Merge release PR to `prod` when green
- GitHub Actions auto-deploys to **production**

## Key Points

- **Protected branches**: `main` and `prod` require all checks to pass
- **No direct pushes**: all changes flow through PRs
- **Idempotent CI**: re-running checks on the same commit produces the same result
- **Staging validates first**: always test in staging before production merge
=======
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

## Key Points

- **Protected branches**: `main` and `prod` require all changes via PR, all checks to pass
- **No direct pushes**: all changes flow through PRs
- **prod merge strategy**: squash only (rebase and merge-commit are both disabled)
- **Idempotent CI**: re-running checks on the same commit produces the same result
- **Staging validates first**: always test in staging before production release
- **Migrations**: NOT auto-deployed — run `.github/workflows/migrate.yml` manually (staging first, then prod) before the matching function deploy
>>>>>>> origin/main
- **Hotfix pattern**: `hotfix/*` branches PR to `prod`, cherry-pick back to `main` after merge
