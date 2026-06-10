import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SUIS_SUSHI_ID, SUIS_SUSHI_LOCATION_ID, serviceClient } from './helpers';

/**
 * Beverage KDS (#441) Phase 1 — the order_items_set_station trigger snapshots
 * `menu_items.station` onto `order_items.station` on insert, through the real
 * finalize RPC path (no RPC change needed). Verifies beverage items snapshot
 * 'beverage' and unclassified items default to 'kitchen'.
 */
describe('order_items station snapshot trigger (#441)', () => {
  let categoryId: string;
  let staffId: string;
  let bevItemId: string;
  let foodItemId: string;
  const createdOrderIds: string[] = [];

  beforeAll(async () => {
    const { data: cat } = await serviceClient
      .from('menu_categories')
      .select('id')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .limit(1)
      .single();
    categoryId = cat!.id;

    const { data: staff } = await serviceClient
      .from('staff')
      .select('id')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .limit(1)
      .single();
    staffId = staff!.id;

    const { data: bev } = await serviceClient
      .from('menu_items')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        category_id: categoryId,
        name: 'TEST Mojito',
        base_price_cents: 900,
        station: 'beverage',
      })
      .select('id')
      .single();
    bevItemId = bev!.id;

    // No station → DB default 'kitchen'.
    const { data: food } = await serviceClient
      .from('menu_items')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        category_id: categoryId,
        name: 'TEST Roll',
        base_price_cents: 1200,
      })
      .select('id')
      .single();
    foodItemId = food!.id;
  });

  afterAll(async () => {
    for (const id of createdOrderIds) {
      await serviceClient.from('order_items').delete().eq('order_id', id);
      await serviceClient.from('orders').delete().eq('id', id);
    }
    await serviceClient.from('menu_items').delete().in('id', [bevItemId, foodItemId]);
  });

  it('snapshots beverage→beverage and unclassified→kitchen via finalize_cash_order', async () => {
    const { data: orderId, error } = await serviceClient.rpc('finalize_cash_order', {
      p_restaurant_id: SUIS_SUSHI_ID,
      p_location_id: SUIS_SUSHI_LOCATION_ID,
      p_created_by_staff_id: staffId,
      p_customer_phone: '+15551230000',
      p_customer_name: 'Trigger Test',
      p_fulfillment: 'pickup',
      p_subtotal_cents: 2100,
      p_tax_cents: 0,
      p_delivery_fee_cents: 0,
      p_total_cents: 2100,
      p_delivery_address: {},
      p_items: [
        {
          menu_item_id: bevItemId,
          name: 'TEST Mojito',
          base_price_cents: 900,
          quantity: 1,
          line_total_cents: 900,
          notes: '',
          sort_order: 0,
          modifiers: [],
          is_alcohol: false,
        },
        {
          menu_item_id: foodItemId,
          name: 'TEST Roll',
          base_price_cents: 1200,
          quantity: 1,
          line_total_cents: 1200,
          notes: '',
          sort_order: 1,
          modifiers: [],
          is_alcohol: false,
        },
      ],
      p_notes: '',
    });
    expect(error).toBeNull();
    expect(orderId).toBeTruthy();
    createdOrderIds.push(orderId as string);

    const { data: items } = await serviceClient
      .from('order_items')
      .select('menu_item_id, station')
      .eq('order_id', orderId as string);

    const byItem = new Map((items ?? []).map((i) => [i.menu_item_id, i.station]));
    expect(byItem.get(bevItemId)).toBe('beverage');
    expect(byItem.get(foodItemId)).toBe('kitchen');
  });
});
