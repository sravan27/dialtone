# M10 — Knowledge Base (RAG)

**Milestone:** M10
**Branch:** feat/m10-rag
**Status:** Complete — implementation landed; PR pending

## Summary

Replace the deferred `lookup_knowledge` tool stub with a real implementation. Owners curate knowledge sources (dietary policies, parking notes, FAQ entries, catering policy, etc.) in the admin app; the voice agent retrieves relevant chunks via OpenAI `text-embedding-3-small` + pgvector cosine similarity at call time and uses them to answer general questions, instead of falling back to pretrained knowledge.

The KB schema (`knowledge_sources`, `knowledge_chunks`, pgvector HNSW index, RLS policies) shipped in M3. The prompt branch and `knowledge_base_enabled` flag shipped in M6. M10 wires the indexing pipeline, the retrieval Edge Function, the admin CRUD UI, and the integration test coverage.

## Driving constraint

From [developer/dialtone_full_call_scenarios.html](developer/dialtone_full_call_scenarios.html) scenario #2 (dietary/allergens): **"AI must never hallucinate allergen safety — escalate if uncertain."** This makes the retrieval similarity threshold load-bearing: too low and the agent confidently answers an allergen question from a barely-related chunk; too high and we miss valid matches and force unnecessary escalations. The threshold-tuning design centers on being able to tighten dietary while staying realistic for FAQ-style topics.

## Changes

### Schema
- `supabase/migrations/0012_m10_knowledge_rpcs.sql` — two SECURITY DEFINER RPCs:
  - `knowledge_replace_chunks(source_id, chunks jsonb)` — atomic delete-then-insert + flips `index_status='ready'`. Avoids a partial-replace window where a query sees `ready` with missing chunks.
  - `knowledge_lookup(restaurant_id, query_embedding, category, limit)` — kNN cosine via the pgvector `<=>` operator. Filters `is_active=true AND index_status='ready'` inside the SQL. Granted to `service_role` only.
- Generated DB types regenerated (`pnpm supabase gen types typescript --local`).

### Shared modules (used by both Edge Functions and tests)
- `packages/shared/src/voice/embedding.ts` — `embedText` / `embedBatch` wrap OpenAI `text-embedding-3-small`. Mock-mode fallback (when `OPENAI_API_KEY` is unset) returns deterministic content-aware 1536-dim L2-normalized vectors built from hashed non-stopword words. `OPENAI_MOCK_MODE=never` disables the fallback for production hardening.
- `packages/shared/src/voice/chunk.ts` — `chunkBody()` paragraph-first / sentence-fallback chunker, target 400 / max 500 / overlap 50 tokens (approximated).
- `packages/shared/src/voice/knowledge.ts` — per-category mode-aware threshold maps + `applyThresholds()` for per-candidate filtering.

### Edge Functions
- `supabase/functions/knowledge_reindex/index.ts` — JWT-gated; verifies the requesting staff member is assigned to the source's restaurant; flips `index_status='indexing'` → chunks → embeds → `knowledge_replace_chunks`. On any failure flips to `'error'` with the message in `index_error`. Browser-callable (uses `handlePreflight`).
- `supabase/functions/vapi_lookup_knowledge/index.ts` — service-role only (called by `vapi_call_start` dispatcher). Resolves `restaurant_id` from `voice_calls.raw_payload`, embeds the question, calls `knowledge_lookup`, applies per-candidate thresholds via `applyThresholds`, returns `{ status, results, top_similarity, debug }`. Appends a `tool_log` entry to the call's `raw_payload` (best-effort).
- `supabase/functions/knowledge_preview/index.ts` — JWT-gated. Powers the admin Q&A preview panel; runs the same retrieval path as `vapi_lookup_knowledge` so what the operator sees in preview is what the agent sees on a call.

### Tool catalog + dispatcher
- `packages/shared/src/voice/tools.ts` — added `lookupKnowledge` ToolSchema; `selectTools()` pushes it when `flags.knowledge_base_enabled`. Order: ordering → reservations → knowledge → end_call.
- `supabase/functions/vapi_call_start/index.ts` `handleToolCalls` — added route for `lookup_knowledge` → `vapi_lookup_knowledge`.

### Admin UI
- `apps/admin/src/pages/settings/knowledge-page.tsx` — list view with index_status badges, modal CRUD form, per-row Reindex / Deactivate / Restore. Save triggers fire-and-poll reindex via the Edge Function. Q&A preview panel below the list.
- `apps/admin/src/lib/schemas.ts` — `KnowledgeSourceSchema` + `KNOWLEDGE_CATEGORIES` const (matches the `knowledge_source_category` Postgres enum).
- `apps/admin/src/app.tsx` — `/settings/knowledge` route under `ManagerRoute`.
- `apps/admin/src/components/layout/app-layout.tsx` — Settings nav section adds "Knowledge base" between "Reservation rules" and the section end.

### Seed data
- `supabase/seed.sql` — Sui's Sushi: one dietary, one parking, three focused FAQ entries (kids menu / payments / hours), one catering. Rival Ramen: one parking source for cross-tenant scoping. All seeded with `index_status='ready'` so `knowledge_base_enabled` flips true at call start. Integration suite reindexes them in `beforeAll` to populate `knowledge_chunks`.

### Tests
- **+43 unit tests** across `embedding.test.ts`, `chunk.test.ts`, `knowledge.test.ts`, plus updates to `prompt.test.ts` and `schemas.test.ts` for the new tool list and `KnowledgeSourceSchema`.
- **+17 integration tests** in `packages/shared/test/db/knowledge.test.ts` covering: reindex round-trip, atomic chunk replacement, empty-body 400, 401 / 403 auth gates, dietary safety happy path (gluten-free question returns the dietary chunk including the shared-grill caveat), dietary safety load-bearing case (off-topic question does NOT return dietary chunk), category narrowing via `category_hint`, FAQ retrieval (kids menu), catering, threshold-empty results, tool_log audit, cross-tenant scoping (Sui's vs Rival Ramen), inactive/non-ready source filtering, and the `vapi_call_start` dispatcher wiring.

### Tooling
- `OPENAI_API_KEY` slot in `supabase/.env.local` (gitignored) — optional for local dev; mock-mode fallback handles missing keys. Production deploy will set this via Supabase Dashboard secrets and add `OPENAI_MOCK_MODE=never` to harden.

## Key design decisions

1. **Per-candidate threshold filtering**, not "use top candidate's category". Each chunk in the kNN result is judged against its own category's bar via `applyThresholds()`. Why: a weak dietary match (top-ranked but below 0.55) gets dropped — preserving the safety property — but a strong FAQ chunk that ranked second still surfaces above its own 0.40 bar. The original "use top's category" plan would let a weak dietary top-ranker block legitimate FAQ matches.
2. **Mode-aware thresholds (live vs mock)**. Real OpenAI `text-embedding-3-small` cosines for owner-curated 100-word chunks vs short queries top out around 0.5-0.65 for relevant matches — the originally-planned 0.78/0.70/0.65 thresholds were calibrated against an idealized model. Recalibrated against real seeded fixtures: live `dietary=0.55, parking/location/catering=0.45, faq/menu_detail/about/other=0.40`; mock `0.30/0.25/0.20`. The dietary > parking > faq ordering invariant is what's load-bearing, not the absolute numbers.
3. **Edge-Function-driven indexing** over DB triggers or sync save. Edge Function gives synchronous error surfacing to the admin UI without dragging save latency on a 1-3 s OpenAI roundtrip (UI fires-and-polls). DB trigger would need `pg_net` and a job-row state machine — overbuilt for v1.
4. **Cross-tenant scoping enforced in SQL, not the Edge Function.** `knowledge_lookup` filters on `restaurant_id` derived from the call's `voice_calls.raw_payload` row. Caller-supplied params do not include `restaurant_id`. Same trust model as every other `vapi_*` function.
5. **Owner-facing nudge toward narrow, single-topic sources.** OpenAI embeddings produce low cosines for multi-topic chunks vs single-topic queries. The seed and the admin form copy guide toward one topic per source.

## Acceptance criteria

- [x] Migration `0012_m10_knowledge_rpcs.sql` applied; types regenerated.
- [x] `knowledge_reindex` Edge Function — chunks + embeds + atomic replace; index_status lifecycle (`pending|ready|error → indexing → ready/error`).
- [x] `vapi_lookup_knowledge` Edge Function — per-candidate threshold filtering; preserves dietary-safety property; appends `tool_log` audit entry.
- [x] `knowledge_preview` Edge Function — same retrieval path as voice; powers admin Q&A preview.
- [x] Tool catalog gates `lookup_knowledge` on `knowledge_base_enabled`; dispatcher routes correctly.
- [x] Admin `/settings/knowledge` page with CRUD + reindex + Q&A preview.
- [x] Seed includes Sui's Sushi (5 sources across 4 categories) + Rival Ramen (1 source for cross-tenant testing).
- [x] 43 unit tests + 17 integration tests covering the dietary-safety load-bearing case, category narrowing, threshold-empty, cross-tenant scoping, inactive/non-ready filtering, reindex round-trip + atomic chunk replacement.
- [x] `pnpm ci:fast` 279/279.
- [x] `pnpm test:integration` 109/109 against live local Supabase + functions stack.
- [ ] PR opened against `main`.

## Deferred

| Item | Target milestone | Reason |
|---|---|---|
| Per-restaurant threshold override (`restaurants.knowledge_thresholds jsonb`) | M12 | No real-call data yet to justify per-tenant tuning. Hardcoded category defaults are the right level of abstraction until M11 voice-testing surfaces a counterexample. |
| Query activity log table | M12 | Don't yet know what fields are useful (top_similarity? threshold applied? whether the agent escalated?). M11 voice-testing data informs the schema. Audit trail goes into `voice_calls.raw_payload.tool_log` for now. |
| Live OpenAI calibration on a wider corpus | M11 | Seeded fixtures are calibration enough for v1; M11 is where we observe real owner-written content and tune. |

## Test plan (post-merge, M11)

1. Owner adds a dietary policy via admin; agent answers a gluten-free question correctly with the cross-contact caveat from the chunk.
2. Caller asks an off-topic question (e.g. "what time do you open"); agent does NOT return the dietary chunk; falls back to time-of-day prompt context.
3. Owner deactivates an FAQ source; subsequent questions on that topic return empty results and the agent says it doesn't have that information.
4. Owner edits a source body; reindex completes; agent answers reflect the new content within seconds.
5. Cross-tenant: a call to Restaurant A never returns chunks from Restaurant B's KB even with similar content.
6. Q&A preview in admin matches what the agent retrieves on a real call.
