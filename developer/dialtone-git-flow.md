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
    H --> I["Create Release PR<br/>main → prod"]
    I --> J["CI runs on release PR<br/>(same gates as feature PR)"]
    J -->|FAIL| K["⚠️ Fix in new PR<br/>back to main first"]
    K --> B
    J -->|PASS| L["✅ Release PR green"]
    L --> M["Merge Release PR to prod<br/>(--merge)"]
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
- **Hotfix pattern**: `hotfix/*` branches PR to `prod`, cherry-pick back to `main` after merge
