/**
 * RLS isolation tests.
 *
 * Validates that the row-level security policies correctly isolate
 * tenant data: authenticated staff can read/write only their own
 * restaurant's rows, and cross-tenant access returns empty results
 * or a policy violation error.
 *
 * Requires a running local Supabase instance:
 *   pnpm supabase start
 *
 * Run with:
 *   pnpm test:integration
 */
import { describe, expect, it } from 'vitest';

import { RIVAL_RAMEN_ID, SUIS_SUSHI_ID, signInAs } from './helpers';

// ---------------------------------------------------------------------------
// Own-tenant read — authenticated staff can see their data
// ---------------------------------------------------------------------------

describe('RLS — own-tenant read allowed', () => {
  it("Sui's Sushi staff can read their own active staff row", async () => {
    const client = await signInAs('staff@suissushi.test');
    const { data, error } = await client
      .from('staff')
      .select('restaurant_id, role, is_active')
      .eq('is_active', true);

    expect(error).toBeNull();
    expect(data).toHaveLength(3);
    expect(new Set(data!.map((row) => row.restaurant_id))).toEqual(new Set([SUIS_SUSHI_ID]));
  });

  it("Sui's Sushi owner can read their own restaurant", async () => {
    const client = await signInAs('owner@suissushi.test');
    const { data, error } = await client
      .from('restaurants')
      .select('id, name')
      .eq('id', SUIS_SUSHI_ID);

    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect(data![0].name).toBe("Sui's Sushi");
  });

  it("Sui's Sushi owner can read their own menu categories", async () => {
    const client = await signInAs('owner@suissushi.test');
    const { data, error } = await client
      .from('menu_categories')
      .select('id')
      .eq('restaurant_id', SUIS_SUSHI_ID);

    expect(error).toBeNull();
    expect(data!.length).toBe(7);
  });

  it("Sui's Sushi staff can read menu items for their restaurant", async () => {
    const client = await signInAs('staff@suissushi.test');
    const { count, error } = await client
      .from('menu_items')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', SUIS_SUSHI_ID);

    expect(error).toBeNull();
    expect(count).toBeGreaterThanOrEqual(20);
  });

  it('Rival Ramen owner can read their own restaurant', async () => {
    const client = await signInAs('owner@rivalramen.test');
    const { data, error } = await client
      .from('restaurants')
      .select('id, name')
      .eq('id', RIVAL_RAMEN_ID);

    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect(data![0].name).toBe('Rival Ramen');
  });
});

// ---------------------------------------------------------------------------
// Cross-tenant read — RLS silently returns empty results
// ---------------------------------------------------------------------------

describe('RLS — cross-tenant read denied', () => {
  it("Rival Ramen owner gets no rows when querying Sui's Sushi restaurant", async () => {
    const client = await signInAs('owner@rivalramen.test');
    const { data, error } = await client
      .from('restaurants')
      .select('id')
      .eq('id', SUIS_SUSHI_ID);

    expect(error).toBeNull(); // RLS returns empty, not an error
    expect(data).toHaveLength(0);
  });

  it("Rival Ramen owner gets no rows when querying Sui's Sushi menu items", async () => {
    const client = await signInAs('owner@rivalramen.test');
    const { data, error } = await client
      .from('menu_items')
      .select('id')
      .eq('restaurant_id', SUIS_SUSHI_ID);

    expect(error).toBeNull();
    expect(data).toHaveLength(0);
  });

  it("Sui's Sushi staff gets no rows when querying Rival Ramen menu items", async () => {
    const client = await signInAs('staff@suissushi.test');
    const { data, error } = await client
      .from('menu_items')
      .select('id')
      .eq('restaurant_id', RIVAL_RAMEN_ID);

    expect(error).toBeNull();
    expect(data).toHaveLength(0);
  });

  it("Sui's Sushi manager gets no rows when querying Rival Ramen location", async () => {
    const client = await signInAs('manager@suissushi.test');
    const { data, error } = await client
      .from('locations')
      .select('id')
      .eq('restaurant_id', RIVAL_RAMEN_ID);

    expect(error).toBeNull();
    expect(data).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Cross-tenant write — RLS WITH CHECK rejects the insert
// ---------------------------------------------------------------------------

describe('RLS — cross-tenant write denied', () => {
  it("Rival Ramen owner cannot insert a menu category into Sui's Sushi", async () => {
    const client = await signInAs('owner@rivalramen.test');
    const { error } = await client.from('menu_categories').insert({
      restaurant_id: SUIS_SUSHI_ID,
      name: 'Unauthorized Category',
      sort_order: 999,
    });

    // RLS WITH CHECK raises a policy-violation error
    expect(error).not.toBeNull();
  });

  it("Rival Ramen owner cannot insert a menu item into Sui's Sushi", async () => {
    const client = await signInAs('owner@rivalramen.test');
    const { error } = await client.from('menu_items').insert({
      restaurant_id: SUIS_SUSHI_ID,
      category_id: 'a1000000-0000-0000-0000-000000000001',
      name: 'Unauthorized Item',
      base_price_cents: 1,
    });

    expect(error).not.toBeNull();
  });
});
