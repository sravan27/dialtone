/**
 * knowledge_reindex — embeds a knowledge_sources row's body into
 * knowledge_chunks. Atomic delete-then-insert via the
 * `knowledge_replace_chunks` SQL function.
 *
 * Auth: caller must be an active staff member of the source's
 * restaurant. We verify the JWT via the anon client, then switch to
 * service_role for the embedding + chunk replacement (keeps service_role
 * off the browser).
 *
 * Lifecycle:
 *   pending|ready|error → indexing → ready (success) | error (failure)
 *
 * Failure modes:
 *   - Empty / whitespace-only body → 400, status='error', helpful message.
 *   - OpenAI HTTP error → status='error', index_error has the truncated message.
 *   - Mock-mode (OPENAI_API_KEY unset) → succeeds with deterministic vectors.
 *
 * Exposed to the admin SPA, so handlePreflight runs first.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database, Json } from '../../../packages/shared/src/supabase/types.ts';
import { chunkBody } from '../../../packages/shared/src/voice/chunk.ts';
import { embedBatch } from '../../../packages/shared/src/voice/embedding.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  notFound,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';

const RequestSchema = z.object({
  source_id: z.string().regex(/^[0-9a-f-]{36}$/i, 'Expected UUID-shaped string'),
});

const SAFE_INDEX_ERROR_FALLBACK = 'Indexing failed. Check configuration and try again.';

function sanitizeIndexError(input: unknown): string {
  const raw = input instanceof Error ? input.message : String(input ?? '');
  const sanitized = raw
    // Never persist provider keys/tokens in operator-facing error text.
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, 'Bearer [redacted-token]')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/\s+/g, ' ')
    .trim();

  return (sanitized || SAFE_INDEX_ERROR_FALLBACK).slice(0, 500);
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
    const { source_id } = parsed.data;

    const service = serviceClient();

    // Load the source + verify the requesting user has access to its restaurant.
    const { data: source, error: sourceErr } = await service
      .from('knowledge_sources')
      .select('id, restaurant_id, body, is_active')
      .eq('id', source_id)
      .maybeSingle();
    if (sourceErr) throw sourceErr;
    if (!source) return notFound(`knowledge_sources row not found: ${source_id}`);

    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', source.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    // Mark indexing — clear any prior error so the admin spinner replaces
    // the old red banner.
    await service
      .from('knowledge_sources')
      .update({ index_status: 'indexing', index_error: null })
      .eq('id', source_id);

    // Validate body and chunk.
    let chunks;
    try {
      chunks = chunkBody(source.body);
    } catch (err) {
      const safeMessage = sanitizeIndexError(err);
      await service
        .from('knowledge_sources')
        .update({ index_status: 'error', index_error: safeMessage })
        .eq('id', source_id);
      return jsonResponse(
        { status: 'validation_error', error: 'empty_body', message: safeMessage },
        400,
      );
    }

    // Embed all chunks. embedBatch falls through to mock vectors when
    // OPENAI_API_KEY is unset.
    let embeddings;
    try {
      embeddings = await embedBatch(chunks.map((c) => c.content));
    } catch (err) {
      const safeMessage = sanitizeIndexError(err);
      await service
        .from('knowledge_sources')
        .update({ index_status: 'error', index_error: safeMessage })
        .eq('id', source_id);
      throw err;
    }

    // Atomic replace via the SQL helper.
    const chunkPayload = chunks.map((c, i) => ({
      chunk_index: c.chunk_index,
      content: c.content,
      embedding: embeddings[i]!.vector,
      token_count: c.token_count,
    })) as unknown as Json;

    const { data: insertedCount, error: rpcErr } = await service.rpc(
      'knowledge_replace_chunks',
      { p_source_id: source_id, p_chunks: chunkPayload },
    );
    if (rpcErr) {
      const safeMessage = sanitizeIndexError(rpcErr.message ?? 'replace_chunks rpc failed');
      await service
        .from('knowledge_sources')
        .update({ index_status: 'error', index_error: safeMessage })
        .eq('id', source_id);
      throw rpcErr;
    }

    return jsonResponse({
      status: 'ok',
      source_id,
      chunks_inserted: insertedCount ?? chunks.length,
      mode: embeddings[0]?.mode ?? 'mock',
    });
  } catch (e) {
    return serverError('knowledge_reindex_failed', e);
  }
});
