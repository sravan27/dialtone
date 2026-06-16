/**
 * M10 Knowledge Base integration suite — exercises the reindex pipeline
 * and the lookup retrieval (with category-aware threshold enforcement)
 * against the live local Supabase stack and Edge Functions.
 *
 * Prerequisites (same as voice.test.ts):
 *   pnpm supabase start
 *   pnpm supabase functions serve --no-verify-jwt   (second shell)
 *
 * The seed inserts knowledge sources with `index_status='pending'`. The
 * `beforeAll` hook here reindexes them through the Edge Function so the
 * tests exercise the real pipeline end-to-end. Mock embeddings via
 * mockEmbed in `embedding.ts` — no OpenAI key required.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  RIVAL_RAMEN_ID,
  SUIS_SUSHI_ID,
  SUIS_SUSHI_LOCATION_ID,
  anonClient,
  serviceClient,
  signInAs,
} from './helpers';

const FUNCTIONS_BASE =
  process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';

const SUIS_DESTINATION = '+16296001047';

// Seeded source IDs — fixed UUIDs in seed.sql.
const SUIS_DIETARY_SOURCE = 'd1000000-0000-0000-0000-000000000001';
const SUIS_PARKING_SOURCE = 'd1000000-0000-0000-0000-000000000002';
const SUIS_KIDS_FAQ_SOURCE = 'd1000000-0000-0000-0000-000000000003';
const SUIS_CATERING_SOURCE = 'd1000000-0000-0000-0000-000000000004';
const SUIS_PAYMENT_FAQ_SOURCE = 'd1000000-0000-0000-0000-000000000005';
const SUIS_HOURS_FAQ_SOURCE = 'd1000000-0000-0000-0000-000000000006';
const RIVAL_PARKING_SOURCE = 'd2000000-0000-0000-0000-000000000001';

const SUIS_SOURCES = [
  SUIS_DIETARY_SOURCE,
  SUIS_PARKING_SOURCE,
  SUIS_KIDS_FAQ_SOURCE,
  SUIS_CATERING_SOURCE,
  SUIS_PAYMENT_FAQ_SOURCE,
  SUIS_HOURS_FAQ_SOURCE,
];

async function callFn<T = unknown>(
  name: string,
  body: unknown,
  authHeader?: string,
): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authHeader) headers['authorization'] = authHeader;
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  return { status: res.status, json };
}

async function accessTokenFor(email: string): Promise<string> {
  const { data, error } = await anonClient.auth.signInWithPassword({
    email,
    password: 'DevPassword1!',
  });
  if (error ?? !data.session) {
    throw new Error(`accessTokenFor(${email}) failed: ${error?.message ?? 'no session'}`);
  }
  return data.session.access_token;
}

async function reindex(sourceId: string, token: string): Promise<void> {
  const res = await callFn<{ status: string }>(
    'knowledge_reindex',
    { source_id: sourceId },
    `Bearer ${token}`,
  );
  if (res.status !== 200 || res.json.status !== 'ok') {
    throw new Error(`reindex(${sourceId}) failed: ${JSON.stringify(res)}`);
  }
}

function uniqueCallId(tag: string): string {
  return `test-kb-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function startCall(callId: string, callerPhone = '+15555550000'): Promise<void> {
  const res = await callFn<{ assistant?: { firstMessage?: string } }>('vapi_call_start', {
    message: {
      type: 'assistant-request',
      call: {
        id: callId,
        customer: { number: callerPhone },
        phoneNumber: { number: SUIS_DESTINATION },
      },
    },
  });
  if (res.status !== 200 || !res.json.assistant?.firstMessage) {
    throw new Error(`call_start failed: ${res.status} ${JSON.stringify(res.json)}`);
  }
}

async function cleanupCall(callId: string): Promise<void> {
  await serviceClient.from('voice_calls').delete().eq('vapi_call_id', callId);
}

let suisToken = '';
let rivalToken = '';

// Wide-open hours for `startCall` paths in the lookup tests below —
// #206's closed branch returns `firstMessage=''` and `startCall`
// treats that as a failure. Snapshot restored in afterAll so other
// test files reading seed shape still see the original hours.
type HoursSnapshot = {
  day_of_week: number;
  open_time: string;
  close_time: string;
  is_closed: boolean;
};
let hoursSnapshot: HoursSnapshot[] = [];

beforeAll(async () => {
  // Probe edge functions are reachable.
  try {
    const res = await fetch(`${FUNCTIONS_BASE}/knowledge_reindex`, { method: 'POST', body: '{}' });
    if (res.status === 0) throw new Error('functions unreachable');
  } catch {
    throw new Error(
      `Edge Functions not reachable at ${FUNCTIONS_BASE}. Run \`pnpm supabase functions serve\` in a separate shell.`,
    );
  }

  // Sign in two staff users — one per restaurant — and reindex the seeded sources.
  suisToken = await accessTokenFor('owner@suissushi.test');
  rivalToken = await accessTokenFor('owner@rivalramen.test');

  for (const id of SUIS_SOURCES) {
    await reindex(id, suisToken);
  }
  await reindex(RIVAL_PARKING_SOURCE, rivalToken);

  const { data: hoursRows } = await serviceClient
    .from('operating_hours')
    .select('day_of_week, open_time, close_time, is_closed')
    .eq('location_id', SUIS_SUSHI_LOCATION_ID);
  hoursSnapshot = (hoursRows as HoursSnapshot[]) ?? [];
  await serviceClient
    .from('operating_hours')
    // `00:00 → 00:00` is the always-open sentinel: isOpenNow treats
    // close <= open as cross-midnight (open every minute). A literal
    // `23:59:59` close left a one-minute hole at 23:59 local — when CI ran
    // in that minute every startCall test failed closed.
    .update({ open_time: '00:00:00', close_time: '00:00:00', is_closed: false })
    .eq('location_id', SUIS_SUSHI_LOCATION_ID);
});

afterAll(async () => {
  // Reset any seeded sources that integration tests deactivated mid-run
  // so a subsequent test run is deterministic. The seed will fully
  // recreate them via db reset, but in same-shell repeat runs the row
  // state survives.
  for (const id of [...SUIS_SOURCES, RIVAL_PARKING_SOURCE]) {
    await serviceClient
      .from('knowledge_sources')
      .update({ is_active: true, index_status: 'ready' })
      .eq('id', id);
  }

  if (hoursSnapshot.length > 0) {
    for (const row of hoursSnapshot) {
      await serviceClient
        .from('operating_hours')
        .update({
          open_time: row.open_time,
          close_time: row.close_time,
          is_closed: row.is_closed,
        })
        .eq('location_id', SUIS_SUSHI_LOCATION_ID)
        .eq('day_of_week', row.day_of_week);
    }
    hoursSnapshot = [];
  }
});

// ===========================================================================
// Reindex pipeline
// ===========================================================================

describe('knowledge_reindex', () => {
  it('produces chunks and flips index_status=ready', async () => {
    // Already reindexed in beforeAll; just assert state.
    const { data } = await serviceClient
      .from('knowledge_sources')
      .select('index_status, indexed_at')
      .eq('id', SUIS_DIETARY_SOURCE)
      .single();
    expect(data?.index_status).toBe('ready');
    expect(data?.indexed_at).toBeTruthy();

    const { count } = await serviceClient
      .from('knowledge_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('source_id', SUIS_DIETARY_SOURCE);
    expect(count).toBeGreaterThanOrEqual(1);
  });

  it('replaces chunks atomically when the body changes', async () => {
    const { data: before } = await serviceClient
      .from('knowledge_chunks')
      .select('id, content')
      .eq('source_id', SUIS_HOURS_FAQ_SOURCE);

    const newBody =
      'We accept reservations for any party size up to eight people. Walk-ins are welcome at the bar. Our wifi password is `dialtone`.';
    await serviceClient
      .from('knowledge_sources')
      .update({ body: newBody })
      .eq('id', SUIS_HOURS_FAQ_SOURCE);

    await reindex(SUIS_HOURS_FAQ_SOURCE, suisToken);

    const { data: after } = await serviceClient
      .from('knowledge_chunks')
      .select('id, content')
      .eq('source_id', SUIS_HOURS_FAQ_SOURCE);

    // No prior chunk id should remain — atomic replace.
    const beforeIds = new Set(before?.map((r) => r.id));
    const afterIds = new Set(after?.map((r) => r.id));
    for (const id of beforeIds) {
      expect(afterIds.has(id)).toBe(false);
    }
    expect(after?.[0]?.content).toContain('reservations');
  });

  it('sets index_status=error on empty body', async () => {
    // Use a throwaway source so we don't break later tests.
    const { data: row } = await serviceClient
      .from('knowledge_sources')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        title: 'empty-test',
        category: 'other',
        body: '   ',
        is_active: true,
      })
      .select('id')
      .single();
    const id = row!.id;

    const res = await callFn<{ status: string }>(
      'knowledge_reindex',
      { source_id: id },
      `Bearer ${suisToken}`,
    );
    expect(res.status).toBe(400);
    expect(res.json.status).toBe('validation_error');

    const { data: after } = await serviceClient
      .from('knowledge_sources')
      .select('index_status, index_error')
      .eq('id', id)
      .single();
    expect(after?.index_status).toBe('error');
    expect(after?.index_error).toBeTruthy();

    await serviceClient.from('knowledge_sources').delete().eq('id', id);
  });

  it('returns 401 without auth', async () => {
    const res = await callFn('knowledge_reindex', { source_id: SUIS_DIETARY_SOURCE });
    expect(res.status).toBe(401);
  });

  it('returns 403 when staff is not assigned to the source restaurant', async () => {
    const res = await callFn(
      'knowledge_reindex',
      { source_id: SUIS_DIETARY_SOURCE },
      `Bearer ${rivalToken}`,
    );
    expect(res.status).toBe(403);
  });
});

// ===========================================================================
// Admin Q&A preview — knowledge_preview
//
// Same retrieval path as vapi_lookup_knowledge, but JWT-gated and scoped
// by the caller's staff row instead of a voice_calls row. #258 (M11
// security verification) flagged this function as the one cross-tenant
// Edge Function with no 403 integration coverage.
// ===========================================================================

describe('knowledge_preview', () => {
  it('returns 401 without auth', async () => {
    const res = await callFn('knowledge_preview', {
      restaurant_id: SUIS_SUSHI_ID,
      question: 'do you have parking',
    });
    expect(res.status).toBe(401);
  });

  it('returns 403 when staff is not assigned to the restaurant', async () => {
    // Cross-tenant guard (#258): Rival's owner cannot preview Sui's KB.
    const res = await callFn(
      'knowledge_preview',
      { restaurant_id: SUIS_SUSHI_ID, question: 'do you have parking' },
      `Bearer ${rivalToken}`,
    );
    expect(res.status).toBe(403);
  });

  it("returns results for the caller's own restaurant", async () => {
    // Proves the 403 above is a tenant boundary, not a broken function.
    const res = await callFn<{
      status: string;
      results: unknown[];
      debug: { embedding_mode: string };
    }>(
      'knowledge_preview',
      { restaurant_id: SUIS_SUSHI_ID, question: 'is the salmon gluten free' },
      `Bearer ${suisToken}`,
    );
    expect(res.status).toBe(200);
    expect(res.json.status).toBe('ok');
    expect(Array.isArray(res.json.results)).toBe(true);
    expect(res.json.debug.embedding_mode).toBeTruthy();
  });

  it('logs preview queries with no voice_call_id', async () => {
    const question = `preview salmon gluten free ${Date.now()}`;
    try {
      const res = await callFn<{
        status: string;
        results: unknown[];
      }>(
        'knowledge_preview',
        { restaurant_id: SUIS_SUSHI_ID, question },
        `Bearer ${suisToken}`,
      );
      expect(res.status).toBe(200);
      expect(res.json.status).toBe('ok');

      const { data, error } = await serviceClient
        .from('knowledge_queries')
        .select('restaurant_id, voice_call_id, question, result_count, was_empty')
        .eq('restaurant_id', SUIS_SUSHI_ID)
        .eq('question', question)
        .single();
      expect(error).toBeNull();
      expect(data?.voice_call_id).toBeNull();
      expect(data?.result_count).toBe(res.json.results.length);
      expect(data?.was_empty).toBe(res.json.results.length === 0);
    } finally {
      await serviceClient.from('knowledge_queries').delete().eq('question', question);
    }
  });
});

// ===========================================================================
// Lookup retrieval — runs through vapi_lookup_knowledge
// ===========================================================================

describe('vapi_lookup_knowledge', () => {
  let callId: string;

  beforeAll(async () => {
    callId = uniqueCallId('lookup');
    await startCall(callId);
  });

  afterAll(async () => cleanupCall(callId));

  it('returns the dietary chunk for a gluten-free question with shared-grill caveat', async () => {
    const res = await callFn<{
      status: string;
      results: { source_title: string; content: string; similarity: number }[];
      top_similarity: number;
      debug: { threshold: number; category_used: string };
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'is the salmon gluten free' },
    });
    expect(res.status).toBe(200);
    expect(res.json.results.length).toBeGreaterThan(0);
    const top = res.json.results[0]!;
    expect(top.source_title).toBe('Allergens & dietary');
    expect(top.content).toContain('shared grill');
    expect(top.similarity).toBeGreaterThanOrEqual(res.json.debug.threshold);
  });

  it('honors a per-restaurant dietary threshold override', async () => {
    try {
      // Override value (0.65) is decoupled from the 0.55 safety floor: it
      // just needs to be a valid override that provably changes behavior.
      // 0.65 sits above the dietary cosine in BOTH mock (~0.30) and live
      // (~0.55) modes, so raising it reliably empties the previously-passing
      // gluten-free lookup — a real demonstration in every mode.
      await serviceClient
        .from('restaurants')
        .update({ knowledge_threshold_dietary: 0.65 })
        .eq('id', SUIS_SUSHI_ID);

      const res = await callFn<{
        status: string;
        results: unknown[];
        top_similarity: number;
        debug: { threshold: number; category_used: string };
      }>('vapi_lookup_knowledge', {
        call_id: callId,
        arguments: { question: 'is the salmon gluten free' },
      });

      expect(res.status).toBe(200);
      expect(res.json.status).toBe('ok');
      expect(res.json.debug.category_used).toBe('dietary');
      expect(res.json.debug.threshold).toBe(0.65);
      expect(res.json.results).toHaveLength(0);
      expect(res.json.top_similarity).toBeLessThan(res.json.debug.threshold);
    } finally {
      await serviceClient
        .from('restaurants')
        .update({ knowledge_threshold_dietary: null })
        .eq('id', SUIS_SUSHI_ID);
    }
  });

  it('does NOT answer an off-topic question with the dietary chunk', async () => {
    // Load-bearing safety test. Even though dietary is in the KB, an
    // unrelated question must NOT trigger that chunk above the dietary
    // threshold.
    const res = await callFn<{
      results: unknown[];
      top_similarity: number;
      debug: { threshold: number; category_used: string };
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'how late are you open on saturday' },
    });
    // If anything matches it'd be FAQ-category at most; dietary at 0.78 should not clear.
    if (res.json.results.length > 0) {
      // any returned chunk must NOT be dietary content
      for (const r of res.json.results as { source_title: string }[]) {
        expect(r.source_title).not.toBe('Allergens & dietary');
      }
    }
  });

  it('matches a parking question to the parking source', async () => {
    const res = await callFn<{
      results: { source_title: string }[];
      debug: { threshold: number; category_used: string };
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'where do I park near the restaurant' },
    });
    expect(res.json.results[0]?.source_title).toBe('Parking & directions');
    expect(res.json.debug.category_used).toBe('parking');
    expect(res.json.debug.threshold).toBeGreaterThan(0);
  });

  it('honors category_hint to narrow retrieval', async () => {
    const res = await callFn<{
      results: { source_title: string }[];
      debug: { category_used: string; threshold: number };
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'parking', category_hint: 'parking' },
    });
    expect(res.json.debug.category_used).toBe('parking');
    for (const r of res.json.results) {
      expect(r.source_title).toBe('Parking & directions');
    }
  });

  it('matches a kids-menu question to the kids-menu FAQ source', async () => {
    const res = await callFn<{
      results: { source_title: string }[];
      debug: { category_used: string };
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'do you have a kids menu' },
    });
    expect(res.json.results[0]?.source_title).toBe('Kids menu');
  });

  it('matches a large-party question to catering', async () => {
    const res = await callFn<{
      results: { source_title: string }[];
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'I need to order food for a large party of 30 people' },
    });
    expect(res.json.results[0]?.source_title).toBe('Catering & large parties');
  });

  it('returns empty results below the threshold (top_similarity reported anyway)', async () => {
    // Question with no related chunk in the KB. mockEmbed produces low
    // cosine on disjoint vocabulary.
    const res = await callFn<{
      results: unknown[];
      top_similarity: number;
      debug: { threshold: number };
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'spacecraft trajectory hyperbolic geometry' },
    });
    expect(res.json.results).toHaveLength(0);
    expect(typeof res.json.top_similarity).toBe('number');
    expect(res.json.top_similarity).toBeLessThan(res.json.debug.threshold);
  });

  it('appends a tool_log entry to voice_calls.raw_payload', async () => {
    await callFn('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'wifi password please' },
    });
    const { data } = await serviceClient
      .from('voice_calls')
      .select('raw_payload')
      .eq('vapi_call_id', callId)
      .single();
    const log = (data?.raw_payload as { tool_log?: { tool: string }[] }).tool_log ?? [];
    expect(log.some((e) => e.tool === 'lookup_knowledge')).toBe(true);
  });

  it('logs one knowledge_queries row per lookup with empty flag', async () => {
    const { data: voiceCall } = await serviceClient
      .from('voice_calls')
      .select('id')
      .eq('vapi_call_id', callId)
      .single();
    expect(voiceCall?.id).toBeTruthy();

    await serviceClient
      .from('knowledge_queries')
      .delete()
      .eq('voice_call_id', voiceCall!.id);

    const hit = await callFn<{ results: unknown[] }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'where do I park near the restaurant' },
    });
    expect(hit.status).toBe(200);
    expect(hit.json.results.length).toBeGreaterThan(0);

    const miss = await callFn<{ results: unknown[] }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'spacecraft trajectory hyperbolic geometry' },
    });
    expect(miss.status).toBe(200);
    expect(miss.json.results).toHaveLength(0);

    const { data, error } = await serviceClient
      .from('knowledge_queries')
      .select('question, result_count, was_empty, top_source_id, top_category, top_similarity')
      .eq('voice_call_id', voiceCall!.id)
      .order('created_at', { ascending: true });
    expect(error).toBeNull();
    expect(data).toHaveLength(2);

    expect(data?.[0]?.question).toBe('where do I park near the restaurant');
    expect(data?.[0]?.result_count).toBe(hit.json.results.length);
    expect(data?.[0]?.was_empty).toBe(false);
    expect(data?.[0]?.top_source_id).toBeTruthy();
    expect(data?.[0]?.top_category).toBeTruthy();
    expect(typeof data?.[0]?.top_similarity).toBe('number');

    expect(data?.[1]?.question).toBe('spacecraft trajectory hyperbolic geometry');
    expect(data?.[1]?.result_count).toBe(0);
    expect(data?.[1]?.was_empty).toBe(true);
  });
});

// ===========================================================================
// Cross-tenant scoping
// ===========================================================================

describe('cross-tenant scoping', () => {
  it('enforces knowledge_queries RLS by restaurant', async () => {
    const marker = `rls-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const rivalQuestion = `${marker}-rival`;
    const suisQuestion = `${marker}-sui`;
    try {
      const { data: inserted, error: insertErr } = await serviceClient
        .from('knowledge_queries')
        .insert([
          {
            restaurant_id: SUIS_SUSHI_ID,
            question: suisQuestion,
            result_count: 0,
            was_empty: true,
          },
          {
            restaurant_id: RIVAL_RAMEN_ID,
            question: rivalQuestion,
            result_count: 0,
            was_empty: true,
          },
        ])
        .select('id');
      expect(insertErr).toBeNull();
      expect(inserted).toHaveLength(2);

      const suisClient = await signInAs('owner@suissushi.test');
      const { data: visibleToSui, error: suiErr } = await suisClient
        .from('knowledge_queries')
        .select('question')
        .in('question', [suisQuestion, rivalQuestion]);
      expect(suiErr).toBeNull();
      expect(visibleToSui?.map((r) => r.question).sort()).toEqual([suisQuestion]);

      const rivalClient = await signInAs('owner@rivalramen.test');
      const { data: visibleToRival, error: rivalErr } = await rivalClient
        .from('knowledge_queries')
        .select('question')
        .in('question', [suisQuestion, rivalQuestion]);
      expect(rivalErr).toBeNull();
      expect(visibleToRival?.map((r) => r.question).sort()).toEqual([rivalQuestion]);
    } finally {
      await serviceClient
        .from('knowledge_queries')
        .delete()
        .in('question', [suisQuestion, rivalQuestion]);
    }
  });

  it('does not leak Sui sources into Rival Ramen retrieval', async () => {
    const rivalDestination = '+15551110200';
    const callId = uniqueCallId('rival');
    try {
      await callFn('vapi_call_start', {
        message: {
          type: 'assistant-request',
          call: {
            id: callId,
            customer: { number: '+15555550111' },
            phoneNumber: { number: rivalDestination },
          },
        },
      });

      const res = await callFn<{
        results: { source_title: string }[];
        debug: { raw_candidates: number };
      }>('vapi_lookup_knowledge', {
        call_id: callId,
        arguments: { question: 'where do I park' },
      });

      // Only the Rival parking source should be reachable.
      for (const r of res.json.results) {
        expect(r.source_title).not.toBe('Parking & directions'); // Sui's title
      }
      // The single Rival source should be the only candidate available.
      expect(res.json.debug.raw_candidates).toBeLessThanOrEqual(1);
    } finally {
      await cleanupCall(callId);
    }
  });
});

// ===========================================================================
// Inactive / non-ready sources are filtered out
// ===========================================================================

describe('source filtering', () => {
  let callId: string;

  beforeAll(async () => {
    callId = uniqueCallId('filter');
    await startCall(callId);
  });

  afterAll(async () => cleanupCall(callId));

  afterEach(async () => {
    // Restore everything we toggled.
    await serviceClient
      .from('knowledge_sources')
      .update({ is_active: true, index_status: 'ready' })
      .in('id', SUIS_SOURCES);
  });

  it('skips inactive sources', async () => {
    await serviceClient
      .from('knowledge_sources')
      .update({ is_active: false })
      .eq('id', SUIS_PARKING_SOURCE);

    const res = await callFn<{
      results: { source_title: string }[];
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'where can I park' },
    });
    for (const r of res.json.results) {
      expect(r.source_title).not.toBe('Parking & directions');
    }
  });

  it('skips sources whose index_status is not ready', async () => {
    await serviceClient
      .from('knowledge_sources')
      .update({ index_status: 'pending' })
      .eq('id', SUIS_PARKING_SOURCE);

    const res = await callFn<{
      results: { source_title: string }[];
    }>('vapi_lookup_knowledge', {
      call_id: callId,
      arguments: { question: 'where can I park' },
    });
    for (const r of res.json.results) {
      expect(r.source_title).not.toBe('Parking & directions');
    }
  });
});

// ===========================================================================
// Tool list integration
// ===========================================================================

describe('vapi_call_start tool list includes lookup_knowledge', () => {
  const callId = uniqueCallId('tools');

  afterAll(async () => cleanupCall(callId));

  it('is wired into the dispatcher', async () => {
    const res = await callFn<{
      results: Array<{ name: string; result: string }>;
    }>('vapi_call_start', {
      message: {
        type: 'tool-calls',
        call: { id: callId },
        toolCallList: [
          {
            id: 'tc-kb-1',
            name: 'lookup_knowledge',
            parameters: { question: 'where do I park' },
          },
        ],
      },
    });
    // First we need a call row; vapi_call_start tool-calls path requires it.
    // If the dispatcher attempts a routed call before any voice_calls
    // row exists, the function call returns a not_found response inside
    // the result envelope. Probe by asserting the tool name dispatched
    // back.
    expect(res.status).toBe(200);
    const first = res.json.results[0]!;
    expect(first.name).toBe('lookup_knowledge');
  });
});
