/**
 * vapi_lookup_knowledge item scoping (#294 slice 2 / #376). End-to-end
 * wiring: the agent passes an `item_name`, the function resolves it to a
 * menu_item_id and scopes retrieval so a question about a specific dish
 * surfaces that dish's KB source and not another dish's — while an
 * unresolvable name falls back to un-scoped retrieval.
 *
 * Two sources with IDENTICAL bodies (so they tie on similarity) linked to
 * two different items isolate the FILTER from ranking. Sources are
 * reindexed so their chunks are 'ready'; seeded sources stay 'pending'
 * and don't pollute results.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CALIFORNIA_ROLL_ID, SUIS_SUSHI_ID, SUIS_SUSHI_LOCATION_ID, anonClient, serviceClient } from './helpers';

const FUNCTIONS_BASE =
  process.env.SUPABASE_FUNCTIONS_URL ?? 'http://127.0.0.1:54321/functions/v1';

// Identical body for both sources → equal similarity; the question shares
// its salient words so it clears the menu_detail threshold in mock mode.
const BODY =
  'The California Roll is gluten free and contains imitation crab, avocado, and cucumber.';
const QUESTION = 'is the california roll gluten free';
const TAG = Date.now();
const ROLL_TITLE = `ZZ Roll item KB ${TAG}`;
const OTHER_TITLE = `ZZ Other item KB ${TAG}`;
const CALL_ID = `test-kbitem-${TAG}`;

interface PreviewResp {
  status: string;
  results: { source_title: string; content: string; similarity: number }[];
  debug: { item_scope?: string };
}

async function callFn<T>(name: string, body: unknown, authHeader?: string): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authHeader) headers['authorization'] = authHeader;
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as T };
}

async function lookup(itemName?: string): Promise<PreviewResp> {
  const { json } = await callFn<PreviewResp>('vapi_lookup_knowledge', {
    call_id: CALL_ID,
    arguments: { question: QUESTION, ...(itemName ? { item_name: itemName } : {}) },
  });
  return json;
}

const titles = (r: PreviewResp): string[] => r.results.map((x) => x.source_title);

describe('vapi_lookup_knowledge — item scoping (#294 slice 2)', () => {
  const sourceIds: string[] = [];
  let otherItemId: string;

  async function makeSource(title: string, menuItemId: string, token: string): Promise<void> {
    const { data, error } = await serviceClient
      .from('knowledge_sources')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        title,
        category: 'menu_detail',
        body: BODY,
        is_active: true,
        menu_item_id: menuItemId,
      })
      .select('id')
      .single();
    if (error || !data) throw new Error(`source insert failed: ${error?.message}`);
    sourceIds.push(data.id);
    // Reindex so chunks land at index_status='ready'.
    const res = await callFn<{ status: string }>('knowledge_reindex', { source_id: data.id }, `Bearer ${token}`);
    if (res.status !== 200 || res.json.status !== 'ok') {
      throw new Error(`reindex failed: ${JSON.stringify(res)}`);
    }
  }

  beforeAll(async () => {
    const { data: sess } = await anonClient.auth.signInWithPassword({
      email: 'owner@suissushi.test',
      password: 'DevPassword1!',
    });
    const token = sess!.session!.access_token;

    const { data: other } = await serviceClient
      .from('menu_items')
      .select('id')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .neq('id', CALIFORNIA_ROLL_ID)
      .limit(1)
      .single();
    otherItemId = other!.id;

    await makeSource(ROLL_TITLE, CALIFORNIA_ROLL_ID, token);
    await makeSource(OTHER_TITLE, otherItemId, token);

    // Seed a minimal in-call state so loadCallState resolves restaurant_id.
    await serviceClient.from('voice_calls').insert({
      restaurant_id: SUIS_SUSHI_ID,
      vapi_call_id: CALL_ID,
      raw_payload: {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        caller_phone: '+15555550123',
        cart: { items: [] },
        tool_log: [],
      },
    });
  });

  afterAll(async () => {
    await serviceClient.from('knowledge_sources').delete().in('id', sourceIds);
    await serviceClient.from('voice_calls').delete().eq('vapi_call_id', CALL_ID);
  });

  it('without item_name, both item-linked sources are eligible (un-scoped)', async () => {
    const r = await lookup();
    expect(titles(r)).toContain(ROLL_TITLE);
    expect(titles(r)).toContain(OTHER_TITLE);
    expect(r.debug.item_scope).toBe('none');
  });

  it('with item_name for the roll, returns the roll source and excludes the other item', async () => {
    const r = await lookup('California Roll');
    expect(r.debug.item_scope).toBe('resolved');
    expect(titles(r)).toContain(ROLL_TITLE);
    expect(titles(r)).not.toContain(OTHER_TITLE);
  });

  it('falls back to un-scoped when the item name does not resolve', async () => {
    const r = await lookup('Nonexistent Dragon Roll Special 99');
    expect(r.debug.item_scope).toBe('unresolved');
    // No scope applied → both eligible again.
    expect(titles(r)).toContain(ROLL_TITLE);
    expect(titles(r)).toContain(OTHER_TITLE);
  });
});
