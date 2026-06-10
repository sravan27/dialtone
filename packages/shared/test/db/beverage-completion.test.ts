import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SUIS_SUSHI_ID, SUIS_SUSHI_LOCATION_ID, serviceClient } from './helpers';

/**
 * Beverage KDS (#441) Phase 2 — `advance_station_lines` advances one station's
 * lines and derives the order's overall status. The order only becomes 'ready'
 * when EVERY station is done, and the 'ready' transition (which drives the
 * customer SMS) is signalled exactly once.
 *
 * Regression bar: a single-station (all 'kitchen') order derives exactly the
 * same paid → preparing → ready transitions as the legacy whole-order flow.
 */
describe('advance_station_lines — per-station completion (#441)', () => {
  let categoryId: string;
  let staffId: string;
  let bevItemId: string;
  let foodItemId: string;
  const createdOrderIds: string[] = [];

  async function newCashOrder(items: { menu_item_id: string; name: string }[]): Promise<string> {
    const { data, error } = await serviceClient.rpc('finalize_cash_order', {
      p_restaurant_id: SUIS_SUSHI_ID,
      p_location_id: SUIS_SUSHI_LOCATION_ID,
      p_created_by_staff_id: staffId,
      p_customer_phone: '+15551230000',
      p_customer_name: 'Completion Test',
      p_fulfillment: 'pickup',
      p_subtotal_cents: 1000 * items.length,
      p_tax_cents: 0,
      p_delivery_fee_cents: 0,
      p_total_cents: 1000 * items.length,
      p_delivery_address: {},
      p_items: items.map((i, idx) => ({
        menu_item_id: i.menu_item_id,
        name: i.name,
        base_price_cents: 1000,
        quantity: 1,
        line_total_cents: 1000,
        notes: '',
        sort_order: idx,
        modifiers: [],
        is_alcohol: false,
      })),
      p_notes: '',
    });
    if (error) throw error;
    createdOrderIds.push(data as string);
    return data as string;
  }

  async function advance(
    orderId: string,
    station: 'kitchen' | 'beverage',
    current: 'new' | 'preparing',
  ): Promise<{ line_advanced: boolean; order_transition: string | null }> {
    const { data, error } = await serviceClient.rpc('advance_station_lines', {
      p_order_id: orderId,
      p_station: station,
      p_current_status: current,
    });
    if (error) throw error;
    return (data as { line_advanced: boolean; order_transition: string | null }[])[0];
  }

  async function orderStatus(orderId: string): Promise<string> {
    const { data } = await serviceClient.from('orders').select('status').eq('id', orderId).single();
    return data!.status;
  }

  beforeAll(async () => {
    const { data: cat } = await serviceClient
      .from('menu_categories').select('id').eq('restaurant_id', SUIS_SUSHI_ID).limit(1).single();
    categoryId = cat!.id;
    const { data: staff } = await serviceClient
      .from('staff').select('id').eq('restaurant_id', SUIS_SUSHI_ID).limit(1).single();
    staffId = staff!.id;
    const { data: bev } = await serviceClient.from('menu_items')
      .insert({ restaurant_id: SUIS_SUSHI_ID, category_id: categoryId, name: 'C Mojito', base_price_cents: 1000, station: 'beverage' })
      .select('id').single();
    bevItemId = bev!.id;
    const { data: food } = await serviceClient.from('menu_items')
      .insert({ restaurant_id: SUIS_SUSHI_ID, category_id: categoryId, name: 'C Roll', base_price_cents: 1000 })
      .select('id').single();
    foodItemId = food!.id;
  });

  afterAll(async () => {
    for (const id of createdOrderIds) {
      await serviceClient.from('order_items').delete().eq('order_id', id);
      await serviceClient.from('orders').delete().eq('id', id);
    }
    await serviceClient.from('menu_items').delete().in('id', [bevItemId, foodItemId]);
  });

  it('single-station (all kitchen) derives paid→preparing→ready like the legacy flow', async () => {
    const orderId = await newCashOrder([{ menu_item_id: foodItemId, name: 'C Roll' }]);

    expect((await advance(orderId, 'kitchen', 'new')).order_transition).toBe('preparing');
    expect(await orderStatus(orderId)).toBe('preparing');

    expect((await advance(orderId, 'kitchen', 'preparing')).order_transition).toBe('ready');
    expect(await orderStatus(orderId)).toBe('ready');
  });

  it('multi-station: order is ready only when BOTH stations finish, ready signalled once', async () => {
    const orderId = await newCashOrder([
      { menu_item_id: foodItemId, name: 'C Roll' },
      { menu_item_id: bevItemId, name: 'C Mojito' },
    ]);
    const transitions: (string | null)[] = [];

    transitions.push((await advance(orderId, 'kitchen', 'new')).order_transition); // preparing
    transitions.push((await advance(orderId, 'kitchen', 'preparing')).order_transition); // null (bev pending)
    expect(await orderStatus(orderId)).toBe('preparing');

    transitions.push((await advance(orderId, 'beverage', 'new')).order_transition); // null
    transitions.push((await advance(orderId, 'beverage', 'preparing')).order_transition); // ready
    expect(await orderStatus(orderId)).toBe('ready');

    expect(transitions).toEqual(['preparing', null, null, 'ready']);
    // 'ready' (→ customer SMS) appears exactly once.
    expect(transitions.filter((t) => t === 'ready')).toHaveLength(1);
  });

  it('a stale guard (wrong current status) is a no-op', async () => {
    const orderId = await newCashOrder([{ menu_item_id: foodItemId, name: 'C Roll' }]);
    await advance(orderId, 'kitchen', 'new'); // → preparing
    // Re-issuing the 'new' advance must not double-advance.
    const stale = await advance(orderId, 'kitchen', 'new');
    expect(stale.line_advanced).toBe(false);
    expect(stale.order_transition).toBeNull();
    expect(await orderStatus(orderId)).toBe('preparing');
  });
});
