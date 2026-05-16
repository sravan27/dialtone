-- =====================================================================
-- 0027 — restaurants.voice_agent_closed_greeting
-- =====================================================================
-- Optional operator override for the closed-restaurant greeting played
-- at call start when `is_currently_open=false`. When null, the voice
-- pipeline falls back to a tone-driven default (warm_casual / polished /
-- fast_efficient) that includes today's hours and the next opening
-- time. Mirrors the pattern of `voice_agent_greeting` (open-state
-- override).
--
-- Length cap: 200 chars matches the spoken-line ceiling for the closed
-- turn. Anything longer than ~3 sentences feels stilted on a hangup
-- and pushes Vapi TTS cost without operator benefit.
--
-- See #183 for the closed-state gate design. Wired by `vapi_call_start`
-- when `is_currently_open=false`: the closed firstMessage is rendered
-- from this column (or the tone default), and the agent's tool catalog
-- is stripped of order-taking tools so an order conversation cannot
-- happen even if the LLM tried.

alter table restaurants
  add column voice_agent_closed_greeting text
    check (
      voice_agent_closed_greeting is null
      or char_length(voice_agent_closed_greeting) <= 200
    );

comment on column restaurants.voice_agent_closed_greeting is
  'Optional override for the spoken greeting when the restaurant is closed at call start. When null, falls back to a tone-driven default that includes today''s hours and the next opening label. ≤ 200 chars.';
