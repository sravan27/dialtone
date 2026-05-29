/**
 * Operations settings (#259) — the admin page writes tax + delivery
 * fields directly to the `locations` row via the typed browser client,
 * gated by the `locations_all` RLS policy (authenticated staff of the
 * restaurant). These tests verify a manager's writes land and that the
 * tax_rate_bps CHECK constraint still backstops out-of-range values.
 *
 * The seed location row is shared with the payment / delivery tests, so
 * we snapshot and restore it in afterEach to avoid perturbing tax-math
 * assertions elsewhere (serial run).
 */

import { afterEach, describe, expect, it } from 'vitest';

import { SUIS_SUSHI_LOCATION_ID, serviceClient, signInAs } from './helpers';

const COLS =
  'tax_rate_bps, delivery_enabled, delivery_radius_miles, delivery_fee_cents, delivery_minimum_cents';

describe('Operations settings — locations writes (RLS, #259)', () => {
  let snapshot: Record<string, unknown> | null = null;

  async function snap(): Promise<void> {
    const { data } = await serviceClient
      .from('locations')
      .select(COLS)
      .eq('id', SUIS_SUSHI_LOCATION_ID)
      .single();
    snapshot = data as Record<string, unknown>;
  }

  afterEach(async () => {
    if (snapshot) {
      await serviceClient
        .from('locations')
        .update(snapshot)
        .eq('id', SUIS_SUSHI_LOCATION_ID);
      snapshot = null;
    }
  });

  it("manager's tax_rate_bps write persists on the location", async () => {
    await snap();
    const client = await signInAs('owner@suissushi.test');
    const { error } = await client
      .from('locations')
      .update({ tax_rate_bps: 825 })
      .eq('id', SUIS_SUSHI_LOCATION_ID);
    expect(error).toBeNull();

    const { data } = await serviceClient
      .from('locations')
      .select('tax_rate_bps')
      .eq('id', SUIS_SUSHI_LOCATION_ID)
      .single();
    expect(data?.tax_rate_bps).toBe(825);
  });

  it("manager's delivery settings write persists on the location", async () => {
    await snap();
    const client = await signInAs('owner@suissushi.test');
    const { error } = await client
      .from('locations')
      .update({
        delivery_enabled: true,
        delivery_radius_miles: 5,
        delivery_fee_cents: 599,
        delivery_minimum_cents: 1500,
      })
      .eq('id', SUIS_SUSHI_LOCATION_ID);
    expect(error).toBeNull();

    const { data } = await serviceClient
      .from('locations')
      .select(COLS)
      .eq('id', SUIS_SUSHI_LOCATION_ID)
      .single();
    expect(data?.delivery_enabled).toBe(true);
    expect(Number(data?.delivery_radius_miles)).toBe(5);
    expect(data?.delivery_fee_cents).toBe(599);
    expect(data?.delivery_minimum_cents).toBe(1500);
  });

  it('tax_rate_bps CHECK rejects an out-of-range value (DB backstop)', async () => {
    await snap();
    const client = await signInAs('owner@suissushi.test');
    // 20000 bps = 200%, above the locations check (0–10000). The client's
    // own 0–1500 guard catches this first in the UI; this asserts the DB
    // is the final backstop regardless of the caller.
    const { error } = await client
      .from('locations')
      .update({ tax_rate_bps: 20000 })
      .eq('id', SUIS_SUSHI_LOCATION_ID);
    expect(error).not.toBeNull();

    const { data } = await serviceClient
      .from('locations')
      .select('tax_rate_bps')
      .eq('id', SUIS_SUSHI_LOCATION_ID)
      .single();
    expect(data?.tax_rate_bps).not.toBe(20000);
  });
});
