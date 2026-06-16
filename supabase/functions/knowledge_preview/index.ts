/**
 * knowledge_preview — admin-facing version of vapi_lookup_knowledge.
 *
 * The settings page lets an operator type a question and see exactly
 * what `lookup_knowledge` would return on a real call. Same retrieval
 * path, same threshold rules — but invoked without a voice_calls row,
 * so we can't pull restaurant_id from the call. Instead the staff
 * member's authenticated session establishes which restaurant they're
 * scoped to.
 *
 * Auth: JWT-gated (admin SPA). Verifies the requesting user is active
 * staff for `restaurant_id`. Enforces cross-tenant scoping at the
 * staff-row level, matching admin_create_manual_order's pattern.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import {
  MAX_RESULTS_TO_AGENT,
  RAW_FETCH_K,
  applyThresholds,
  type KnowledgeThresholdOverrides,
} from '../../../packages/shared/src/voice/knowledge.ts';
import { embedText } from '../../../packages/shared/src/voice/embedding.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';

const RequestSchema = z.object({
  restaurant_id: z.string().regex(/^[0-9a-f-]{36}$/i, 'Expected UUID-shaped string'),
  question: z.string().min(1).max(1000),
  category_hint: z.string().min(1).max(40).optional(),
  // #294 slice 2 — optional item scope so operators can preview the
  // item-scoped retrieval the agent gets. The admin form passes a real
  // menu_item_id straight from its loaded menu (no name resolution needed).
  menu_item_id: z.string().regex(/^[0-9a-f-]{36}$/i, 'Expected UUID-shaped string').optional(),
});

interface KnowledgeRow {
  chunk_id: string;
  source_id: string;
  source_title: string;
  source_category: string;
  content: string;
  similarity: number;
}

interface ThresholdRow {
  knowledge_threshold_faq: number | null;
  knowledge_threshold_dietary: number | null;
  knowledge_threshold_catering: number | null;
  knowledge_threshold_parking: number | null;
  knowledge_threshold_location: number | null;
  knowledge_threshold_menu_detail: number | null;
  knowledge_threshold_about: number | null;
  knowledge_threshold_other: number | null;
}

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    // Auth-first / schema-second (#136): an unauthenticated caller with
    // a malformed body gets 401, not a 400 that leaks the expected schema
    // shape via Zod's flattened error.
    const authHeader = req.headers.get('authorization');
    if (!authHeader) return jsonResponse({ status: 'unauthorized' }, 401);

    const authedClient = createClient<Database>(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_ANON_KEY'),
      {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      },
    );

    const { data: userRes, error: userErr } = await authedClient.auth.getUser();
    if (userErr || !userRes.user) return jsonResponse({ status: 'unauthorized' }, 401);

    // Now (and only now) parse the body — schema details only flow to
    // authenticated principals.
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { restaurant_id, question, category_hint, menu_item_id } = parsed.data;

    const service = serviceClient();

    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    const { data: thresholdRow, error: thresholdErr } = await service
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
      .eq('id', restaurant_id)
      .single();
    if (thresholdErr) throw thresholdErr;
    const thresholdOverrides = toThresholdOverrides(thresholdRow);

    const { vector, mode } = await embedText(question);
    const embeddingStr = `[${vector.join(',')}]`;

    const { data: rawData, error: rawErr } = await service.rpc('knowledge_lookup', {
      p_restaurant_id: restaurant_id,
      p_query_embedding: embeddingStr,
      p_limit: RAW_FETCH_K,
      p_menu_item_id: menu_item_id ?? null,
    });
    if (rawErr) throw rawErr;

    const rows = (rawData ?? []) as KnowledgeRow[];
    const { passed, effectiveThreshold, topSimilarity, categoryUsed } = applyThresholds(
      rows,
      category_hint ?? null,
      mode,
      thresholdOverrides,
    );
    const accepted = passed.slice(0, MAX_RESULTS_TO_AGENT);
    const threshold = effectiveThreshold;
    const topCandidate = accepted[0] ?? topCandidateForLog(rows, category_hint ?? null);

    try {
      const { error: queryLogErr } = await service
        .from('knowledge_queries')
        .insert({
          restaurant_id,
          voice_call_id: null,
          question,
          category_hint: category_hint ?? null,
          top_similarity: topCandidate ? round3(topCandidate.similarity) : null,
          top_source_id: topCandidate?.source_id ?? null,
          top_category: topCandidate?.source_category ?? null,
          result_count: accepted.length,
          was_empty: accepted.length === 0,
        });
      if (queryLogErr) throw queryLogErr;
    } catch (queryLogErr) {
      console.error('[knowledge_preview] knowledge_queries insert failed (non-fatal)', queryLogErr);
    }

    return jsonResponse({
      status: 'ok',
      results: accepted.map((r) => ({
        source_title: r.source_title,
        source_category: r.source_category,
        content: r.content,
        similarity: round4(r.similarity),
      })),
      top_similarity: round4(topSimilarity),
      debug: {
        threshold,
        category_used: categoryUsed,
        embedding_mode: mode,
        raw_candidates: rows.length,
      },
    });
  } catch (e) {
    return serverError('knowledge_preview_failed', e);
  }
});

function toThresholdOverrides(row: ThresholdRow | null): KnowledgeThresholdOverrides | null {
  if (!row) return null;
  return {
    faq: row.knowledge_threshold_faq,
    dietary: row.knowledge_threshold_dietary,
    catering: row.knowledge_threshold_catering,
    parking: row.knowledge_threshold_parking,
    location: row.knowledge_threshold_location,
    menu_detail: row.knowledge_threshold_menu_detail,
    about: row.knowledge_threshold_about,
    other: row.knowledge_threshold_other,
  };
}

function topCandidateForLog(
  rows: KnowledgeRow[],
  categoryHint: string | null,
): KnowledgeRow | null {
  if (!categoryHint) return rows[0] ?? null;
  return rows.find((r) => r.source_category === categoryHint) ?? null;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
