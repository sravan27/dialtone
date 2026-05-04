-- M11 — Per-restaurant TTS voice override
-- =====================================================================
-- Adds a nullable `voice_id` column to `restaurants`. When set, the
-- voice agent uses this 11labs voice ID for the call's TTS; when null,
-- the agent falls back to the tone→voice map in
-- supabase/functions/vapi_call_start/index.ts.
--
-- Why a column rather than a Vapi-dashboard binding:
--   - Multi-tenant friendly: still one Vapi assistant binding for all
--     restaurants. Voice differs per restaurant via this column.
--   - Versioned + reviewable: voice changes go through DB writes, the
--     same way menu / hours / branding changes already do.
--   - Lets the operator try a custom-cloned voice without forcing every
--     restaurant onto the brand-default tone map.
--
-- Provider is implicit (11labs) for v1. If we ever need a non-11labs
-- voice (e.g. a PlayHT voice or an OpenAI TTS voice), promote this to a
-- jsonb column with `{provider, voiceId}` shape, OR add a separate
-- `voice_provider text` column. Not worth doing speculatively.
-- =====================================================================

alter table restaurants
  add column if not exists voice_id text;
