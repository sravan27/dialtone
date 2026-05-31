/**
 * knowledge_lookup item-scoping (#294, slice 1). Verifies the new
 * optional p_menu_item_id param: when a menu item is in scope, retrieval
 * returns sources linked to THAT item or to no item, and excludes sources
 * linked to a DIFFERENT item. With no item in scope (the current voice
 * path), all sources stay eligible — backward compatible.
 *
 * Inserts sources + chunks directly with a fixed embedding so the test
 * exercises the eligibility FILTER, not similarity ranking (no embed /
 * reindex round-trip needed).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CALIFORNIA_ROLL_ID, SUIS_SUSHI_ID, serviceClient } from './helpers';

// Fixed unit-ish vector for every chunk + the query, so all candidates
// tie on similarity and the filter is what decides inclusion.
const VEC = `[${Array(1536).fill(0.1).join(',')}]`;

interface LookupRow {
  source_id: string;
  source_title: string;
}

async function lookup(menuItemId: string | null): Promise<LookupRow[]> {
  const { data, error } = await serviceClient.rpc('knowledge_lookup', {
    p_restaurant_id: SUIS_SUSHI_ID,
    p_query_embedding: VEC,
    p_category: null,
    p_limit: 50,
    p_menu_item_id: menuItemId,
  });
  expect(error).toBeNull();
  return (data ?? []) as LookupRow[];
}

describe('knowledge_lookup — menu-item scoping (#294)', () => {
  const createdSourceIds: string[] = [];
  let otherItemId: string;
  let srcLinkedRoll = '';
  let srcLinkedOther = '';
  let srcGeneral = '';

  async function makeSource(title: string, menuItemId: string | null): Promise<string> {
    const { data, error } = await serviceClient
      .from('knowledge_sources')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        title,
        category: 'menu_detail',
        body: 'test body for item scoping',
        is_active: true,
        index_status: 'ready',
        menu_item_id: menuItemId,
      })
      .select('id')
      .single();
    if (error || !data) throw new Error(`source insert failed: ${error?.message}`);
    createdSourceIds.push(data.id);
    const { error: chunkErr } = await serviceClient.from('knowledge_chunks').insert({
      restaurant_id: SUIS_SUSHI_ID,
      source_id: data.id,
      chunk_index: 0,
      content: title,
      embedding: VEC,
    });
    if (chunkErr) throw new Error(`chunk insert failed: ${chunkErr.message}`);
    return data.id;
  }

  beforeAll(async () => {
    const { data: other } = await serviceClient
      .from('menu_items')
      .select('id')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .neq('id', CALIFORNIA_ROLL_ID)
      .limit(1)
      .single();
    otherItemId = other!.id;

    srcLinkedRoll = await makeSource('Roll allergens', CALIFORNIA_ROLL_ID);
    srcLinkedOther = await makeSource('Other item allergens', otherItemId);
    srcGeneral = await makeSource('General menu notes', null);
  });

  afterAll(async () => {
    await serviceClient.from('knowledge_sources').delete().in('id', createdSourceIds);
    createdSourceIds.length = 0;
  });

  it('with no item in scope, all sources are eligible (backward compatible)', async () => {
    const ids = new Set((await lookup(null)).map((r) => r.source_id));
    expect(ids.has(srcLinkedRoll)).toBe(true);
    expect(ids.has(srcLinkedOther)).toBe(true);
    expect(ids.has(srcGeneral)).toBe(true);
  });

  it('with an item in scope, returns that-item + unlinked sources, excludes other-item sources', async () => {
    const ids = new Set((await lookup(CALIFORNIA_ROLL_ID)).map((r) => r.source_id));
    expect(ids.has(srcLinkedRoll)).toBe(true); // linked to the scoped item
    expect(ids.has(srcGeneral)).toBe(true); // general (unlinked) still eligible
    expect(ids.has(srcLinkedOther)).toBe(false); // linked to a DIFFERENT item — excluded
  });

  it('ranks the item-linked source ahead of general content', async () => {
    const rows = await lookup(CALIFORNIA_ROLL_ID);
    const rollIdx = rows.findIndex((r) => r.source_id === srcLinkedRoll);
    const generalIdx = rows.findIndex((r) => r.source_id === srcGeneral);
    expect(rollIdx).toBeGreaterThanOrEqual(0);
    expect(generalIdx).toBeGreaterThanOrEqual(0);
    expect(rollIdx).toBeLessThan(generalIdx);
  });
});
