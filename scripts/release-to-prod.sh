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
# Recurring conflict files are ALWAYS resolved by taking main — they diverge
# every release because squash merge creates a new commit not in main's history.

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

echo "→ Squash-merging origin/main..."
git merge --squash origin/main || true

echo "→ Resolving recurring conflict files by taking main..."
git checkout origin/main -- \
  developer/developer-journal.md \
  packages/shared/src/voice/prompt.ts \
  supabase/functions/vapi_call_start/index.ts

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

Conflicts resolved by taking \`origin/main\` for:
- \`developer/developer-journal.md\`
- \`packages/shared/src/voice/prompt.ts\`
- \`supabase/functions/vapi_call_start/index.ts\`

**After CI passes:** \`gh pr merge <number> --squash\`"

echo ""
echo "✓ Done. Wait for CI to go green, then: gh pr merge --squash"
