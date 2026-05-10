#!/usr/bin/env bash
# scripts/release-to-prod.sh
#
# One-command release: squash-syncs main into prod via a PR that satisfies
# prod branch rules (PR-only, no merge commits, squash merge only).
#
# Usage:
#   pnpm release:prod
#   # or directly: bash scripts/release-to-prod.sh
#
# After the script completes:
#   - A release branch is pushed and a PR is opened against prod
#   - Copy the PR URL printed at the end
#   - When CI goes green, run:  gh pr merge <number> --squash
#
# Conflict resolution policy: for a release squash, the right answer is
# always to take origin/main. Prod cannot semantically diverge from main
# in this repo — hotfixes are cherry-picked back to main, direct prod
# commits are blocked by the ruleset, and prod's only inbound flow is
# this script. The script enforces the policy automatically:
#
#   1. `git merge --squash -X theirs origin/main` — content-level conflicts
#      auto-resolve toward main during the merge.
#   2. `git checkout origin/main -- .` — belt-and-suspenders for tree-level
#      edge cases (rename/rename, add/add, etc.) that -X theirs doesn't
#      cover. Idempotent.
#   3. Fail-loud guard — exits non-zero if any unresolved conflict markers
#      remain. Catches the case where both auto-resolves missed something
#      rather than silently committing conflict markers (which has
#      happened twice — see issue #116 for the post-mortems).

set -euo pipefail

DATE=$(date +%Y-%m-%d)
BRANCH="release/main-to-prod-${DATE}"

# Allow a counter suffix if a same-day release already exists
if git ls-remote --exit-code origin "refs/heads/${BRANCH}" &>/dev/null; then
  BRANCH="${BRANCH}-2"
fi

echo "→ Fetching origin..."
git fetch origin

echo "→ Creating release branch ${BRANCH} from origin/prod..."
git checkout -b "${BRANCH}" origin/prod

echo "→ Squash-merging origin/main (preferring main on any conflict)..."
# -X theirs tells git's merge algorithm to take "theirs" (origin/main)
# for every content-level conflict. The merge command may still exit
# non-zero on tree-level edge cases (add/add, rename/rename); the
# checkout below covers those. We tolerate the non-zero exit here.
git merge --squash -X theirs origin/main || true

echo "→ Aligning working tree to origin/main..."
# Belt-and-suspenders: replace any file in the working tree whose
# content still differs from origin/main (typically the tree-level
# edge cases -X theirs misses). Idempotent — no-ops where files
# already match.
git checkout origin/main -- .

echo "→ Verifying no unresolved conflicts..."
# Hard guard. If anything is still in the unresolved state, fail loud
# rather than commit conflict markers. This bug has bitten this repo
# twice in production (issue #116 has the receipts).
unmerged=$(git diff --name-only --diff-filter=U)
if [ -n "$unmerged" ]; then
  echo "" >&2
  echo "ERROR: Unresolved conflicts remain after auto-resolve:" >&2
  echo "$unmerged" >&2
  echo "" >&2
  echo "This shouldn't happen given the -X theirs + tree-level checkout combo." >&2
  echo "Resolve the listed files manually (typically:" >&2
  echo "  git checkout origin/main -- <files>" >&2
  echo "), commit, push, and re-open the PR — or investigate why both" >&2
  echo "auto-resolve steps missed them." >&2
  exit 1
fi

echo "→ Staging all changes..."
git add -A

echo "→ Committing release squash..."
git commit -m "Release: sync main into prod (${DATE})"

echo "→ Pushing release branch..."
git push -u origin "${BRANCH}"

echo "→ Opening PR into prod..."
gh pr create \
  --base prod \
  --head "${BRANCH}" \
  --title "Release: main → prod (${DATE})" \
  --body "Automated release squash via \`scripts/release-to-prod.sh\`.

Any conflicts encountered during the squash were auto-resolved by
preferring \`origin/main\` (\`-X theirs\` strategy), with a tree-level
checkout against \`origin/main\` as a belt-and-suspenders catch for
edge cases. The script fails loud if any markers still remain — so
if this PR exists, the working tree was clean at commit time.

**After CI passes:** \`gh pr merge <number> --squash\`"

echo ""
echo "✓ Done. Wait for CI to go green, then: gh pr merge --squash"
