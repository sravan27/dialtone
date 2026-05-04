#!/usr/bin/env bash
# scripts/cloud-reindex-kb.sh
#
# Reindexes Sui's Sushi knowledge sources in the cloud. Run AFTER you've
# applied scripts/cloud-seed-kb.sql via the Supabase SQL editor (six
# knowledge_sources rows present with index_status='pending').
#
# Each source is fed through the knowledge_reindex Edge Function, which
# chunks the body, embeds via OpenAI text-embedding-3-small, and inserts
# the chunks atomically via the knowledge_replace_chunks RPC. On success
# the row flips to index_status='ready' and the next voice call's prompt
# context will expose lookup_knowledge in the tool list.
#
# Required env vars:
#   SUPABASE_URL        cloud project URL (e.g. https://klzznfagrtormretqsgb.supabase.co)
#   SUPABASE_ANON_KEY   anon JWT (Supabase Dashboard → Project Settings → API)
#   STAFF_EMAIL         a Sui's Sushi staff user email (owner role recommended)
#   STAFF_PASSWORD      that user's password
#
# Usage:
#   SUPABASE_URL=https://klzznfagrtormretqsgb.supabase.co \
#   SUPABASE_ANON_KEY=eyJ... \
#   STAFF_EMAIL=owner@suissushi.test \
#   STAFF_PASSWORD='...' \
#   bash scripts/cloud-reindex-kb.sh
#
# Exit 0 if all sources reindex; non-zero if any fail.

set -euo pipefail

# ---------------------------------------------------------------------------
# Validate env
# ---------------------------------------------------------------------------

require_env() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    echo "error: env var $name is required" >&2
    exit 2
  fi
}

require_env SUPABASE_URL
require_env SUPABASE_ANON_KEY
require_env STAFF_EMAIL
require_env STAFF_PASSWORD

if ! command -v jq >/dev/null 2>&1; then
  echo "error: jq is required (apt: jq, brew: jq)" >&2
  exit 2
fi

# ---------------------------------------------------------------------------
# Sign in to get a staff JWT
# ---------------------------------------------------------------------------

echo "==> Signing in as $STAFF_EMAIL"

SIGNIN_RESPONSE=$(curl -sS -X POST \
  "$SUPABASE_URL/auth/v1/token?grant_type=password" \
  -H "apikey: $SUPABASE_ANON_KEY" \
  -H 'content-type: application/json' \
  -d "$(jq -n --arg e "$STAFF_EMAIL" --arg p "$STAFF_PASSWORD" '{email:$e, password:$p}')")

ACCESS_TOKEN=$(echo "$SIGNIN_RESPONSE" | jq -r '.access_token // empty')

if [ -z "$ACCESS_TOKEN" ]; then
  echo "error: sign-in failed" >&2
  echo "$SIGNIN_RESPONSE" | jq . >&2
  exit 1
fi

echo "    got access_token: ${ACCESS_TOKEN:0:24}…"

# ---------------------------------------------------------------------------
# Reindex each source
# ---------------------------------------------------------------------------

SOURCES=(
  "d1000000-0000-0000-0000-000000000001:Allergens & dietary"
  "d1000000-0000-0000-0000-000000000002:Parking & directions"
  "d1000000-0000-0000-0000-000000000003:Kids menu"
  "d1000000-0000-0000-0000-000000000004:Catering & large parties"
  "d1000000-0000-0000-0000-000000000005:Payment methods"
  "d1000000-0000-0000-0000-000000000006:Hours and walk-ins"
)

ok_count=0
fail_count=0

for entry in "${SOURCES[@]}"; do
  source_id="${entry%%:*}"
  title="${entry#*:}"
  echo ""
  echo "==> Reindexing: $title ($source_id)"

  RESPONSE=$(curl -sS -w "\n__HTTP__%{http_code}" -X POST \
    "$SUPABASE_URL/functions/v1/knowledge_reindex" \
    -H "authorization: Bearer $ACCESS_TOKEN" \
    -H "apikey: $SUPABASE_ANON_KEY" \
    -H 'content-type: application/json' \
    -d "$(jq -n --arg s "$source_id" '{source_id:$s}')")

  body="${RESPONSE%__HTTP__*}"
  status="${RESPONSE##*__HTTP__}"

  if [ "$status" = "200" ]; then
    chunks=$(echo "$body" | jq -r '.chunks_inserted // "?"')
    mode=$(echo "$body" | jq -r '.mode // "?"')
    echo "    OK — $chunks chunks (embedding mode: $mode)"
    ok_count=$((ok_count + 1))
  else
    msg=$(echo "$body" | jq -r '.message // .error // .' 2>/dev/null || echo "$body")
    echo "    FAIL — HTTP $status: $msg"
    fail_count=$((fail_count + 1))
  fi
done

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

echo ""
echo "==> Done — ok=$ok_count, fail=$fail_count"

if [ "$fail_count" -gt 0 ]; then
  echo ""
  echo "Common causes for FAIL:"
  echo "  - 401 unauthorized: sign-in worked but no staff row for this user. Check"
  echo "    'select id, role, is_active from staff where user_id=auth.uid()' in SQL editor."
  echo "  - 403 forbidden: the user is not assigned to Sui's Sushi (restaurant_id mismatch)."
  echo "  - 500 with OpenAI mention: OPENAI_API_KEY missing or invalid in cloud Supabase secrets."
  echo "    Set via: supabase secrets set OPENAI_API_KEY=sk-... (then redeploy functions)."
  exit 1
fi

echo ""
echo "All sources are now index_status='ready' with chunks. Place a call to"
echo "+16296001047 and try a question like 'do you have a kids menu?' — the agent"
echo "should now return the kids-menu chunk via lookup_knowledge."
