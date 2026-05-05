# DialTone — Git Policy

**In effect from:** May 5, 2026

This document is authoritative for branching, commits, pull requests, merges, and rollbacks. It supersedes any informal practice that came before. Both human and AI contributors follow these rules; deviations require an explicit decision recorded in the relevant PR or Issue.

---

## 1. Branch model

```
prod  ←──────── (release PR) ─────────  main  ←──── (PR) ────  feat/<topic>
                                                       │
                                                       └──── (PR) ────  fix/<topic>
                                                       │
                                                       └──── (PR) ────  chore/<topic>
```

| Branch | Deploys to | Source of changes | Can be force-pushed? |
|---|---|---|---|
| `prod` | **production cloud** | only release PRs from `main`, or `hotfix/*` PRs in emergencies | NO |
| `main` | **staging cloud** | feature, fix, and chore PRs from short-lived branches | NO |
| `feat/<topic>` | nowhere | local development | YES (force-with-lease only) |
| `fix/<topic>` | nowhere | local development | YES (force-with-lease only) |
| `chore/<topic>` | nowhere | local development | YES (force-with-lease only) |
| `hotfix/<topic>` | nowhere | branched from `prod` for emergency fixes | YES (force-with-lease only) |

`main` and `prod` are protected:
- No direct commits.
- No force-pushes.
- Required status check: CI must pass.
- Linear history (squash merges only — see §4).

---

## 2. Branch naming

Format: `<type>/<short-topic-slug>`

| Type | When to use |
|---|---|
| `feat/` | new functionality, new endpoints, new UI surfaces |
| `fix/` | bug fixes for incorrect behavior |
| `chore/` | infra, build, test, doc maintenance, refactors with no behavior change |
| `hotfix/` | emergency fix branched from `prod` (see §7) |

**Rules:**
- Lowercase only. Hyphenated words. No underscores.
- Topic slug describes what the branch does, in 2–6 words. Don't include milestone tags (`m11-`, `m12-`); milestones drift.
- Examples that pass review:
  - `feat/voice-agent-name`
  - `fix/m11-tool-call-shape` ← **anti-example**, includes milestone prefix
  - `fix/vapi-tool-call-shape` ← **good**
  - `chore/staging-deploy-workflow`
  - `hotfix/stripe-webhook-signature-drift`
- Examples that fail review:
  - `temp-thing`
  - `wip`
  - `claude-fix`
  - `mike-changes`

Long branches that span many days are an anti-pattern. If a branch is older than a week and not in a PR yet, either close it or push the WIP to a draft PR for visibility.

---

## 3. Commit messages

Format: **conventional commits**, with subject line ≤72 chars.

```
<type>(<scope>): <imperative summary>

<optional body — wrap at 72 chars per line>

<optional footer — Refs, Co-Authored-By, etc.>
```

### Types

| Type | Use for |
|---|---|
| `feat` | new feature visible to a user or to another developer |
| `fix` | bug fix |
| `chore` | infra, deps, tooling, anything that isn't a feat or fix |
| `docs` | documentation only |
| `test` | test-only changes |
| `refactor` | restructure without behavior change |
| `perf` | performance improvement |
| `revert` | revert of a previous commit |

### Scopes (use sparingly, when they help)

| Scope | What it covers |
|---|---|
| `voice` | voice agent prompt, tools, dispatcher |
| `vapi` | Vapi-specific integration code |
| `payment` | Stripe checkout / webhook |
| `kitchen` | kitchen tablet app |
| `admin` | admin app |
| `branding` | per-restaurant branding |
| `infra` | CI/CD, deploy workflows, environment config |

### Examples

Good:
```
fix(vapi): parse tool-calls in production OpenAI shape
chore(infra): split deploy workflow for staging vs prod
feat(voice): per-restaurant voice_agent_name
docs: clean-start project status snapshot
```

Bad:
```
update stuff
fix bug
WIP
asdf
[skip ci] (without a clear reason)
```

### Body conventions

- Lead with **what** changed and **why**, not the implementation. The diff already shows the implementation.
- If fixing a bug, name the symptom and the root cause.
- If touching infra, document the operational impact.
- If reverting, link the commit being reverted.

---

## 4. Pull requests

### 4.1 Every PR must reference an Issue

This is a hard rule. **No PRs without a corresponding Issue first** — even one-line doc fixes get an Issue. The Issue is the gate; the PR is the implementation.

- Open the Issue first. Describe the problem, proposed approach, file paths, expected diff scope, test plan, and rollback notes.
- The PR title and body link the Issue: `Closes #N` (for full resolution) or `Refs #N` (for partial work).
- A PR without a linked Issue must not be merged. CI / branch protection should enforce this where possible; reviewer enforces it otherwise.
- The same discipline applies whether the human or Claude is writing the PR.

### 4.2 Feature/fix/chore PRs target `main`

- Branched from latest `main`.
- Single concern per PR. Don't bundle infra with features. Don't bundle five fixes into one PR. (PR #25/#26/#27 from May 4 2026 violated this and contributed to a regression chain — don't repeat.)
- PR title follows the same conventional-commits format as the squash commit message.
- PR body sections:
  - **Summary** — 1-3 bullets on what changed and why
  - **Closes #N** or **Refs #N** — required Issue link (see §4.1)
  - **Test plan** — list of verifications (links to integration tests, manual call scripts, etc.)
  - **Risk + rollback** — when applicable

### 4.3 Release PRs (`main → prod`)

- Both human and AI contributors must agree `main` is bug-free before merging to `prod`.
- Required: smoke checklist (see §5) ticked off in the PR description.
- Required: link to any related Issue numbers in the umbrella tracking issue (#34).
- Required: CI passing on the release PR's HEAD.
- One reviewer (human). Greptile counts as a second-pair-of-eyes substitute, not a replacement.

### 4.4 Hotfix PRs (`hotfix/* → prod`)

- See §7 for the full flow. The Issue-first rule (§4.1) still applies — file the Issue before the PR, even in a hurry. The Issue can be 3 lines if the situation is urgent.

### 4.5 Draft PRs

- For long-running work or design discussions. Use them — visibility is good.
- Convert to "ready for review" only when CI is green and you've self-reviewed the diff.

---

## 5. Smoke checklist for `main → prod` releases

Every release PR must include this checklist in its body, with each item ticked off by the human reviewer. Until #33 (staging) lands, this checklist runs against the only cloud environment, with the explicit acknowledgment that production users are at risk during testing.

Once staging exists, every item runs against staging first; prod only sees commits that already passed against staging.

```markdown
## Smoke checklist

- [ ] Place test call to staging Telnyx number, verify "Hello, ..." greeting
- [ ] Order 2 menu items, verify both appear in `voice_calls.raw_payload.cart` after `add_item_to_order`
- [ ] Trigger `get_cart_state` verification step, verify items read back correctly
- [ ] Provide name + confirm phone number, agent passes `customer_name` (and `sms_phone` if corrected) to `finalize_order`
- [ ] Hear `readback_text` (no wait time) before SMS consent ask
- [ ] Consent to SMS, verify Stripe Checkout URL arrives via SMS
- [ ] Pay with Stripe test card `4242 4242 4242 4242` (or live card for prod-only)
- [ ] `stripe_webhook` flips order to `paid`, kitchen app shows the order
- [ ] Kitchen advances paid → preparing, customer SMS confirms
- [ ] Kitchen advances preparing → ready, customer SMS confirms
- [ ] Decline path: separate call where caller says "no" to SMS consent — verify `cancel_order` runs, NO SMS sent
- [ ] CI green on release PR HEAD
```

---

## 6. Merge policy

- **Squash merge only.** Each PR collapses to a single commit on `main` or `prod`. Linear history is required for clean rollback.
- **Delete the branch after merge.** Stale branches accumulate.
- The squash commit message uses the PR title (already in conventional-commits format) as the subject. The body is the PR description's "Summary" section.
- Greptile review comments on the merged PR are addressed before merge, OR the human explicitly accepts the risk in a reply on the comment thread.

---

## 7. Hotfix flow

Used when `prod` has a critical bug and `main` is mid-feature (so a normal `main → prod` PR isn't safe).

```
prod (broken)  ──── branch ────  hotfix/<topic>  ──── PR ────  prod
                                       │
                                       └── (after prod merge) cherry-pick onto main
```

**Steps:**

1. Branch off `prod`, not `main`:
   ```
   git fetch origin
   git checkout -b hotfix/<topic> origin/prod
   ```
2. Make the **narrowest possible fix.** No drive-by improvements. Tests for the regression added in the same PR.
3. Open PR `hotfix/<topic> → prod`. Title: `hotfix: <description>`.
4. CI green + Greptile review + human approval → merge.
5. **Cherry-pick the hotfix commit onto `main`** so `main` doesn't regress against `prod`:
   ```
   git checkout main && git pull
   git cherry-pick <hotfix-commit-sha>
   git push
   ```
6. Verify `main`'s CI stays green after the cherry-pick.

If the cherry-pick conflicts (because `main` has diverged enough that the fix doesn't apply cleanly), open a follow-up `fix/<topic>` PR against `main` that re-applies the same intent in the new context.

---

## 8. Migrations

Migrations live in `supabase/migrations/` with sequential gap-free numbering (`0001_…`, `0002_…`, etc.).

**Local development:** automatic on `pnpm supabase db reset`.

**Cloud migrations DO NOT auto-deploy.** This is intentional — destructive migrations need a human gate. Until #33 / `migrate.yml` lands, the manual procedure is:

```bash
pnpm supabase db push --linked       # against staging first
# verify staging functions work
pnpm supabase db push --linked       # against prod when ready
```

Once `migrate.yml` lands (#33 sub-task H), the manual procedure is replaced by:

```
GitHub Actions → migrate.yml → workflow_dispatch → choose env → run
```

**Migration naming:** `<sequence>_<short_description>.sql`. Examples:
- `0014_voice_agent_name.sql`
- `0013_restaurant_voice_id.sql`

**One migration per PR.** A PR that adds a migration AND substantial code is hard to roll back; split.

---

## 9. Rollback

### 9.1 Code rollback (production)

Revert the offending PR's squash commit on `prod`:

```bash
git checkout prod && git pull
git revert <prod-commit-sha>
git push
```

Deploy fires automatically. Cloud picks up the previous behavior within ~3 minutes.

### 9.2 Code rollback (staging)

Same procedure, against `main`. Less urgent than prod rollback because staging has no real customers, but still useful so you don't have to debug a known-bad state.

### 9.3 Migration rollback

There's currently **no automated migration-down path.** Reverting a migration commit on `prod` will not undo the schema change in cloud. Manual options:

1. Write a forward-only "undo" migration (`0015_revert_0014.sql`) that explicitly drops or reverses what was added.
2. Use Supabase's point-in-time restore (Pro tier feature) for catastrophic schema drift.

The forward-only undo migration is preferred for tracked, reviewed reversal. PIT restore is the break-glass option.

---

## 10. Who does what

This codifies the governance rules from the May 5, 2026 reset.

| Action | Human | Claude (AI) |
|---|---|---|
| Edit files | yes | yes |
| `git add` / `git commit` / `git push` | yes | **no, unless explicitly asked in the moment** |
| Open PRs (`gh pr create`) | yes | **no — file Issues instead** |
| Merge PRs (`gh pr merge`) | yes | **no, unless explicitly asked in the moment** |
| Reply to PR review comments | yes | yes (encouraged) |
| File Issues (`gh issue create`) | yes | yes (preferred) |
| Manage migrations | yes | yes (file edits only; user runs `db push`) |
| Touch external service config (Vapi, Stripe, Telnyx, Cloudflare) | yes | **no — user always; Claude proposes via Issue** |
| Rotate secrets | yes | **no** |

**Exception clause:** if the user explicitly says *"go ahead and merge"* or *"commit this"*, that authorization stands for that scope only. It does not generalize to future similar actions.

---

## 11. Anti-patterns (don't repeat)

These come from real regressions in this repo. Each one is a learned lesson, not theoretical.

1. **Speculative fixes against external APIs without staging verification.** Vapi, Stripe, and Telnyx APIs evolve under us. PRs #28→#30 (May 4–5 2026) shipped three consecutive speculative fixes against Vapi's `serverMessages` field, two of which broke the live call path before being reverted. Until staging exists, no behavior change against an external API ships without explicit risk acknowledgment in the PR.

2. **Bundling unrelated changes in one PR.** PR #25 touched five concerns (filler audio, finalize flow split, 10DLC consent, prompt restructure, decline path). Hard to review, harder to revert. Single concern per PR.

3. **Self-merging without Greptile review.** Greptile catches contract regressions and PII leaks that human reviewers miss after staring at the same diff for hours. If Greptile flags P1, address it or explicitly accept the risk in a reply. Don't ignore.

4. **Mixing infra changes with feature changes.** `serverMessages` was added in a PR (#28) whose title was about subscribing to events — but the actual scope spilled into a runtime config field that broke the call path. Infra deserves its own PRs with explicit infra-only test plans.

5. **Skipping the cherry-pick on hotfixes.** A hotfix that lands in `prod` but never lands in `main` means `main` is missing the fix. Next `main → prod` release re-introduces the bug. Always cherry-pick.

6. **Long-lived branches.** A branch open for 2 weeks against a moving `main` is going to merge-conflict in painful ways. If a branch can't ship within 3–5 days, either ship a smaller increment or close the branch.

7. **Force-pushing to `main` or `prod`.** Hard no. Both are protected.

---

## 12. References

- [docs/project-status2.md](./project-status2.md) — operational reset and governance context
- [docs/project-status.md](./project-status.md) — milestone tracker
- [AGENTS.md](../AGENTS.md) — repo conventions and open follow-ups
- [developer/m8-runbook.md](../developer/m8-runbook.md) — operational runbook (deploy + rollback)
- Issue #34 — prod-bug-resistance umbrella checklist

---

## 13. Changing this policy

This document is itself versioned. To change git policy:

1. Open a `chore/git-policy-<topic>` PR against `main`.
2. PR description explains what's changing and why.
3. Update the **In effect from** date at the top.
4. Merge requires the same gates as any other PR — CI green, review, smoke checklist when applicable.

Policy changes go through the same process as code changes. No "I'm just updating the rules" exceptions.
