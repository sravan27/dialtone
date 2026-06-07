-- =====================================================================
-- M12 #420 — per-item pronunciation override for the voice agent
-- =====================================================================
-- `name` is the canonical item label: it's snapshotted onto
-- `order_items.name` at order time and shown on kitchen tickets, SMS
-- receipts, and the admin UI. Encoding pronunciation in `name` (e.g.
-- "Cà Phê Sữa Đá (kah feh ssu-ah dah)") therefore leaks the phonetic
-- guide onto all of those surfaces, and the TTS tends to read it twice.
--
-- `spoken_name` is an optional phonetic respelling (or inline SSML) used
-- ONLY on the voice/TTS path — the agent SAYS it, but `name` is what gets
-- recorded everywhere. Same pattern as `restaurants.voice_agent_name`.
-- Null = read `name` as written (today's behavior).
-- =====================================================================

alter table menu_items
  add column spoken_name text
    check (spoken_name is null or char_length(spoken_name) <= 200);

comment on column menu_items.spoken_name is
  'Optional phonetic respelling / SSML for how the voice agent should SAY this item (e.g. "kah feh ssu-ah dah"). Voice/TTS path only — order_items.name, kitchen tickets, and SMS receipts always use the canonical name. Null = read name as written.';
