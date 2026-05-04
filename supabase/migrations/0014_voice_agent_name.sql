-- M11 — Per-restaurant voice agent name
-- =====================================================================
-- Adds a nullable `voice_agent_name` column to `restaurants`. When set,
-- the LLM introduces itself by this name when a caller asks ("what's
-- your name?", "who am I speaking with?"). When null, the LLM picks
-- a plausible name on its own (current behavior).
--
-- The column stores what the agent should *say* — operators handle
-- non-standard pronunciation by spelling phonetically (e.g. "My-tay"
-- instead of "Maite", "Show-vahn" instead of "Siobhán"). For
-- pathological cases, ElevenLabs honors inline SSML phoneme tags:
--   <phoneme alphabet="ipa" ph="ˈmaɪteɪ">Maite</phoneme>
-- Vapi forwards inline SSML to the TTS provider, so an operator can
-- store the SSML form here when they need exact IPA control.
--
-- Single-column design (rather than name + name_pronunciation) is
-- intentional for v1: we only have a voice surface, so what's stored
-- is what's spoken. If we ever add a non-voice display surface that
-- needs the "real" written name (caller-ID display, voicemail
-- transcript), promote this to two columns then.
-- =====================================================================

alter table restaurants
  add column if not exists voice_agent_name text;
