/**
 * vapi_lookup_knowledge — RAG retrieval over a restaurant's
 * knowledge_chunks. Called by the voice agent (via vapi_call_start's
 * tool dispatcher) when the caller asks a general question — dietary,
 * parking, catering, FAQ, hours rationale, menu detail, about.
 *
 * Pipeline:
 *   1. Resolve `restaurant_id` from the active voice_calls row keyed by
 *      `call_id`. NEVER trust caller-supplied restaurant ids.
 *   2. Embed the question (OpenAI text-embedding-3-small, or a
 *      deterministic mock vector when OPENAI_API_KEY is unset).
 *   3. Run kNN cosine search via the `knowledge_lookup` SQL RPC scoped
 *      on (restaurant_id, is_active=true, index_status='ready').
 *   4. Apply per-candidate similarity thresholds. Each candidate is
 *      judged against its own category's bar after any category_hint
 *      narrowing, preserving dietary safety without blocking strong
 *      off-category FAQ matches.
 *   5. Return up to MAX_RESULTS_TO_AGENT chunks that clear the
 *      threshold. ALWAYS include `top_similarity` (even when results
 *      is empty) — the prompt depends on that contract.
 *   6. Append a tool_log entry to voice_calls.raw_payload and a
 *      knowledge_queries analytics row for audit/tuning.
 *
 * Response shape MUST match
 * developer/dialtone-vapi-prompt.md lines 730-786:
 *   { status: 'ok', results: [{ source_title, content, similarity }],
 *     top_similarity }
 */

import { z } from 'zod';

import {
  MAX_RESULTS_TO_AGENT,
  RAW_FETCH_K,
  applyThresholds,
  pickLogCandidate,
  roundTo,
  toThresholdOverrides,
} from '../../../packages/shared/src/voice/knowledge.ts';
import { embedText } from '../../../packages/shared/src/voice/embedding.ts';
import { resolveMenuItemId } from '../../../packages/shared/src/voice/menu.ts';
import { scrubPii } from '../../../packages/shared/src/sentry.ts';
import { loadCallState, saveCallState } from '../_shared/call-state.ts';
import { serviceClient } from '../_shared/supabase.ts';
import {
  badRequest,
  jsonResponse,
  notFound,
  readJson,
  serverError,
} from '../_shared/http.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    question: z.string().min(1).max(1000),
    category_hint: z.string().min(1).max(40).optional(),
    // #294 slice 2 — when the question is about a specific dish, the agent
    // passes its name; we resolve it to a menu_item_id and scope retrieval.
    item_name: z.string().min(1).max(200).optional(),
  }),
});

interface KnowledgeRow {
  chunk_id: string;
  source_id: string;
  source_title: string;
  source_category: string;
  content: string;
  similarity: number;
}

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id, arguments: args } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    // Fetch the per-restaurant threshold overrides and the voice_calls FK id
    // in parallel — they're independent, and serializing them adds caller-
    // perceived dead air on the voice path. restaurant_id already comes from
    // the loaded call state, so the voice_calls read only needs `id` and is
    // best-effort: a miss logs the analytics row with a null call id rather
    // than failing the lookup the caller is waiting on.
    const [thresholdRes, voiceCallRes] = await Promise.all([
      client
        .from('restaurants')
        .select(`
          knowledge_threshold_faq,
          knowledge_threshold_dietary,
          knowledge_threshold_catering,
          knowledge_threshold_parking,
          knowledge_threshold_location,
          knowledge_threshold_menu_detail,
          knowledge_threshold_about,
          knowledge_threshold_other
        `)
        .eq('id', state.restaurant_id)
        .single(),
      client.from('voice_calls').select('id').eq('vapi_call_id', call_id).maybeSingle(),
    ]);
    // Non-fatal: overrides are an enhancement over the calibrated platform
    // defaults, and most restaurants run defaults anyway. A transient read
    // error must not 500 a live lookup the caller is waiting on — degrade to
    // defaults and log. Genuine failures downstream (embed, kNN RPC) still throw.
    if (thresholdRes.error) {
      console.error(
        '[vapi_lookup_knowledge] threshold override fetch failed (non-fatal, using platform defaults)',
        thresholdRes.error,
      );
    }
    const thresholdOverrides = thresholdRes.error ? null : toThresholdOverrides(thresholdRes.data);
    const voiceCallId = voiceCallRes.data?.id ?? null;

    // #294 slice 2 — when the agent names a specific item, conservatively
    // resolve it to a menu_item_id to scope retrieval. Unresolvable /
    // ambiguous names fall through to un-scoped retrieval (no behavior
    // change), so a bad name never blocks an answer — worst case it just
    // doesn't get the item boost.
    let scopedItemId: string | null = null;
    if (args.item_name) {
      const { data: items } = await client
        .from('menu_items')
        .select('id, name')
        .eq('restaurant_id', state.restaurant_id)
        .eq('is_active', true);
      scopedItemId = resolveMenuItemId(items ?? [], args.item_name);
    }

    // Embed the caller's question. Mock-mode falls through automatically.
    const { vector, mode } = await embedText(args.question);

    // First pass: unfiltered search — top RAW_FETCH_K candidates ordered
    // by cosine distance ascending. pgvector accepts the string form
    // `[v1,v2,...]` when posted via PostgREST.
    const embeddingStr = `[${vector.join(',')}]`;
    const { data: rawData, error: rawErr } = await client.rpc('knowledge_lookup', {
      p_restaurant_id: state.restaurant_id,
      p_query_embedding: embeddingStr,
      p_limit: RAW_FETCH_K,
      p_menu_item_id: scopedItemId,
    });
    if (rawErr) throw rawErr;

    const rows = (rawData ?? []) as KnowledgeRow[];

    // Per-candidate threshold filtering: each chunk is judged against
    // its own category's bar, not the top-ranker's. Preserves the
    // dietary-safety property (a weak dietary match still gets dropped)
    // without blocking a strong FAQ chunk that happens to rank below
    // a weaker dietary chunk.
    //
    // DIALTONE_DEBUG_MODE=true forces mock-mode thresholds (roughly half
    // of live values) so dev/staging calls with real OpenAI vectors still
    // surface results when the corpus is sparse. Never set in production.
    const debugMode = Deno.env.get('DIALTONE_DEBUG_MODE') === 'true';
    const effectiveMode = debugMode ? 'mock' : mode;
    const { passed, effectiveThreshold, topSimilarity, categoryUsed } = applyThresholds(
      rows,
      args.category_hint ?? null,
      effectiveMode,
      thresholdOverrides,
    );
    const accepted = passed.slice(0, MAX_RESULTS_TO_AGENT);
    const threshold = effectiveThreshold;
    const topCandidate = pickLogCandidate(accepted, rows, args.category_hint ?? null);

    const responseBody = {
      status: 'ok' as const,
      results: accepted.map((r) => ({
        source_title: r.source_title,
        content: r.content,
        similarity: roundTo(r.similarity, 4),
      })),
      top_similarity: roundTo(topSimilarity, 4),
      debug: {
        threshold,
        category_used: categoryUsed,
        embedding_mode: mode,
        raw_candidates: rows.length,
        // #294 slice 2 — surface whether the named item resolved, so a
        // mis-named item that fell back to un-scoped is visible in logs.
        item_scope:
          args.item_name == null
            ? 'none'
            : scopedItemId
              ? 'resolved'
              : 'unresolved',
      },
    };

    // Audit: append a small entry to voice_calls.raw_payload.tool_log.
    // Best-effort — a tool_log persistence error must not derail the
    // retrieval response back to the agent.
    try {
      state.tool_log.push({
        tool: 'lookup_knowledge',
        at: new Date().toISOString(),
        summary: `q="${args.question.slice(0, 60)}" hits=${accepted.length} top=${roundTo(topSimilarity, 4)} cat=${categoryUsed}`,
      });
      await saveCallState(client, call_id, state);
    } catch (logErr) {
      console.error('[vapi_lookup_knowledge] tool_log append failed (non-fatal)', logErr);
    }

    try {
      const { error: queryLogErr } = await client
        .from('knowledge_queries')
        .insert({
          restaurant_id: state.restaurant_id,
          voice_call_id: voiceCallId,
          question: scrubPii(args.question),
          category_hint: args.category_hint ?? null,
          top_similarity: topCandidate ? roundTo(topCandidate.similarity, 3) : null,
          top_source_id: topCandidate?.source_id ?? null,
          top_category: topCandidate?.source_category ?? null,
          result_count: accepted.length,
          was_empty: accepted.length === 0,
        });
      if (queryLogErr) throw queryLogErr;
    } catch (queryLogErr) {
      console.error('[vapi_lookup_knowledge] knowledge_queries insert failed (non-fatal)', queryLogErr);
    }

    return jsonResponse(responseBody);
  } catch (e) {
    return serverError('lookup_knowledge_failed', e);
  }
});
