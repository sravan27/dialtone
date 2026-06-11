import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SUIS_SUSHI_ID, SUIS_SUSHI_LOCATION_ID, anonClient, serviceClient } from './helpers';

const FUNCTIONS_BASE =
  process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';

async function callFn<T = unknown>(name: string, body: unknown, authHeader?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authHeader) headers['authorization'] = authHeader;
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

async function tokenFor(email: string): Promise<string> {
  const { data, error } = await anonClient.auth.signInWithPassword({ email, password: 'DevPassword1!' });
  if (error ?? !data.session) throw new Error(`sign-in failed: ${error?.message}`);
  return data.session.access_token;
}

/**
 * kds_advance_station (#441 Phase 2) — the Edge Function over
 * advance_station_lines: auth, then advance a station's lines and fire the
 * customer SMS exactly once on the order-level transition.
 */
describe('kds_advance_station Edge Function (#441)', () => {
  let staffId: string;
  let foodItemId: string;
  const orderIds: string[] = [];

  async function kitchenOrder(): Promise<string> {
    const { data, error } = await serviceClient.rpc('finalize_cash_order', {
      p_restaurant_id: SUIS_SUSHI_ID,
      p_location_id: SUIS_SUSHI_LOCATION_ID,
      p_created_by_staff_id: staffId,
      p_customer_phone: '+15551239999',
      p_customer_name: 'EF Test',
      p_fulfillment: 'pickup',
      p_subtotal_cents: 1000,
      p_tax_cents: 0,
      p_delivery_fee_cents: 0,
      p_total_cents: 1000,
      p_delivery_address: {},
      p_items: [{
        menu_item_id: foodItemId, name: 'EF Roll', base_price_cents: 1000, quantity: 1,
        line_total_cents: 1000, notes: '', sort_order: 0, modifiers: [], is_alcohol: false,
      }],
      p_notes: '',
    });
    if (error) throw error;
    orderIds.push(data as string);
    return data as string;
  }

  beforeAll(async () => {
    const { data: cat } = await serviceClient
      .from('menu_categories').select('id').eq('restaurant_id', SUIS_SUSHI_ID).limit(1).single();
    const { data: staff } = await serviceClient
      .from('staff').select('id').eq('restaurant_id', SUIS_SUSHI_ID).limit(1).single();
    staffId = staff!.id;
    const { data: food } = await serviceClient.from('menu_items')
      .insert({ restaurant_id: SUIS_SUSHI_ID, category_id: cat!.id, name: 'EF Roll', base_price_cents: 1000 })
      .select('id').single();
    foodItemId = food!.id;
  });

  afterAll(async () => {
    for (const id of orderIds) {
      await serviceClient.from('order_items').delete().eq('order_id', id);
      await serviceClient.from('orders').delete().eq('id', id);
    }
    await serviceClient.from('menu_items').delete().eq('id', foodItemId);
  });

  it('rejects without an Authorization header', async () => {
    const { status, json } = await callFn<{ status: string }>('kds_advance_station', {
      order_id: '00000000-0000-0000-0000-000000000000', station: 'kitchen', current_status: 'new',
    });
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('advances the kitchen station and fires order_preparing once on the transition', async () => {
    const orderId = await kitchenOrder();
    const token = await tokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string; order_transition: string | null;
      sms_outcome: { delivered: boolean; mode?: string } | null;
    }>('kds_advance_station', { order_id: orderId, station: 'kitchen', current_status: 'new' }, `Bearer ${token}`);

    expect(status).toBe(200);
    expect(json.order_transition).toBe('preparing'); // single-station: paid→preparing
    expect(json.sms_outcome?.delivered).toBe(true);

    const { data: sms } = await serviceClient
      .from('sms_messages').select('purpose').eq('order_id', orderId).eq('direction', 'outbound');
    expect((sms ?? []).some((m) => m.purpose === 'order_preparing')).toBe(true);
  });

  it('completes the kitchen station (ready→completed) and fires order_completed once', async () => {
    const orderId = await kitchenOrder();
    const token = await tokenFor('staff@suissushi.test');
    const bearer = `Bearer ${token}`;

    await callFn('kds_advance_station', { order_id: orderId, station: 'kitchen', current_status: 'new' }, bearer);
    await callFn('kds_advance_station', { order_id: orderId, station: 'kitchen', current_status: 'preparing' }, bearer);

    const { status, json } = await callFn<{
      status: string; order_transition: string | null;
    }>('kds_advance_station', { order_id: orderId, station: 'kitchen', current_status: 'ready' }, bearer);

    expect(status).toBe(200);
    expect(json.order_transition).toBe('completed'); // single-station: ready→completed
    const { data: ord } = await serviceClient.from('orders').select('status').eq('id', orderId).single();
    expect(ord!.status).toBe('completed');
    const { data: sms } = await serviceClient
      .from('sms_messages').select('purpose').eq('order_id', orderId).eq('direction', 'outbound');
    expect((sms ?? []).filter((m) => m.purpose === 'order_completed')).toHaveLength(1);
  });

  it('409s when the station was already advanced (stale guard)', async () => {
    const orderId = await kitchenOrder();
    const token = await tokenFor('staff@suissushi.test');
    await callFn('kds_advance_station', { order_id: orderId, station: 'kitchen', current_status: 'new' }, `Bearer ${token}`);
    const { status, json } = await callFn<{ status: string }>(
      'kds_advance_station', { order_id: orderId, station: 'kitchen', current_status: 'new' }, `Bearer ${token}`,
    );
    expect(status).toBe(409);
    expect(json.status).toBe('conflict');
  });

  it('403s a cross-tenant caller (Rival staff advancing a Suis order)', async () => {
    const orderId = await kitchenOrder(); // Sui's Sushi order
    const token = await tokenFor('owner@rivalramen.test'); // active staff of a DIFFERENT restaurant
    const { status, json } = await callFn<{ status: string }>(
      'kds_advance_station', { order_id: orderId, station: 'kitchen', current_status: 'new' }, `Bearer ${token}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
    // And the order's kitchen line must NOT have advanced.
    const { data: items } = await serviceClient
      .from('order_items').select('station_status').eq('order_id', orderId);
    expect((items ?? []).every((i) => i.station_status === 'new')).toBe(true);
  });
});
