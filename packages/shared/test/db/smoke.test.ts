/**
 * Migration smoke tests + seed data validation.
 *
 * Requires a running local Supabase instance:
 *   pnpm supabase start
 *
 * Run with:
 *   pnpm test:integration
 */
import { describe, expect, it } from 'vitest';

import { RIVAL_RAMEN_ID, SUIS_SUSHI_ID, serviceClient } from './helpers';

// ---------------------------------------------------------------------------
// Migration smoke — every table must exist and be queryable
// ---------------------------------------------------------------------------

const EXPECTED_TABLES = [
  'restaurants',
  'locations',
  'staff',
  'operating_hours',
  'menu_categories',
  'menu_items',
  'modifier_groups',
  'modifier_options',
  'customers',
  'dining_tables',
  'reservation_rules',
  'reservations',
  'knowledge_sources',
  'knowledge_chunks',
  'orders',
  'order_items',
  'order_item_modifiers',
  'payment_events',
  'sms_messages',
  'voice_calls',
] as const;

describe('Migration smoke — schema objects exist', () => {
  it.each(EXPECTED_TABLES)('table %s is queryable via service role', async (table) => {
    const { error } = await serviceClient
      .from(table)
      .select('*', { count: 'exact', head: true })
      .limit(1);
    expect(error).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Seed data — Sui's Sushi
// ---------------------------------------------------------------------------

describe("Seed data — Sui's Sushi", () => {
  it('restaurant row exists with correct name and slug', async () => {
    const { data, error } = await serviceClient
      .from('restaurants')
      .select('name, slug, voice_agent_tone')
      .eq('id', SUIS_SUSHI_ID)
      .single();

    expect(error).toBeNull();
    expect(data?.name).toBe("Sui's Sushi");
    expect(data?.slug).toBe('suis-sushi');
    expect(data?.voice_agent_tone).toBe('warm_casual');
  });

  it('has Downtown location with delivery enabled', async () => {
    const { data, error } = await serviceClient
      .from('locations')
      .select('name, delivery_enabled, delivery_fee_cents, delivery_minimum_cents')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .single();

    expect(error).toBeNull();
    expect(data?.name).toBe('Downtown');
    expect(data?.delivery_enabled).toBe(true);
    expect(data?.delivery_fee_cents).toBe(399);
    expect(data?.delivery_minimum_cents).toBe(2000);
  });

  it('has operating hours for all 7 days', async () => {
    const { data, error } = await serviceClient
      .from('operating_hours')
      .select('day_of_week, open_time, close_time, is_closed')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .order('day_of_week');

    expect(error).toBeNull();
    expect(data).toHaveLength(7);

    const days = data!.map((r) => r.day_of_week);
    expect(days).toEqual([0, 1, 2, 3, 4, 5, 6]);

    // Fri + Sat close later
    const fri = data!.find((r) => r.day_of_week === 5);
    const sun = data!.find((r) => r.day_of_week === 0);
    expect(fri?.close_time).toBe('22:30:00');
    expect(sun?.close_time).toBe('21:30:00');
  });

  it('has exactly 8 menu categories in sort order', async () => {
    const { data, error } = await serviceClient
      .from('menu_categories')
      .select('name, sort_order')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .order('sort_order');

    expect(error).toBeNull();
    expect(data).toHaveLength(8);
    expect(data![0].name).toBe('Appetizers');
    expect(data![7].name).toBe('Kids Menu');
  });

  it('has at least 20 active menu items', async () => {
    const { count, error } = await serviceClient
      .from('menu_items')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('is_active', true);

    expect(error).toBeNull();
    expect(count).toBeGreaterThanOrEqual(20);
  });

  it('California Roll price is 999 cents ($9.99)', async () => {
    const { data, error } = await serviceClient
      .from('menu_items')
      .select('name, base_price_cents')
      .eq('id', 'b1000000-0000-0000-0000-000000000001')
      .single();

    expect(error).toBeNull();
    expect(data?.name).toBe('California Roll');
    expect(data?.base_price_cents).toBe(999);
  });

  it('California Roll has 2 modifier groups (rice + sauce)', async () => {
    const { data, error } = await serviceClient
      .from('modifier_groups')
      .select('name, is_required')
      .eq('menu_item_id', 'b1000000-0000-0000-0000-000000000001')
      .order('sort_order');

    expect(error).toBeNull();
    expect(data).toHaveLength(2);
    expect(data![0].name).toBe('Rice preference');
    expect(data![0].is_required).toBe(true);
    expect(data![1].name).toBe('Sauce drizzle');
    expect(data![1].is_required).toBe(false);
  });

  it('Rice preference group has White rice (default) and Brown rice (+50¢)', async () => {
    const { data, error } = await serviceClient
      .from('modifier_options')
      .select('name, price_delta_cents, is_default')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001')
      .order('sort_order');

    expect(error).toBeNull();
    expect(data).toHaveLength(2);
    expect(data![0]).toMatchObject({ name: 'White rice', price_delta_cents: 0, is_default: true });
    expect(data![1]).toMatchObject({ name: 'Brown rice', price_delta_cents: 50, is_default: false });
  });

  it('has reservation rules with correct defaults', async () => {
    const { data, error } = await serviceClient
      .from('reservation_rules')
      .select('reservations_enabled, max_party_size, default_duration_minutes, slot_interval_minutes, reminder_hours_before')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .single();

    expect(error).toBeNull();
    expect(data?.reservations_enabled).toBe(true);
    expect(data?.max_party_size).toBe(8);
    expect(data?.default_duration_minutes).toBe(90);
    expect(data?.slot_interval_minutes).toBe(30);
    expect(data?.reminder_hours_before).toBe(2);
  });

  it('has 12 dining tables including booth, bar, and patio types', async () => {
    const { data, error } = await serviceClient
      .from('dining_tables')
      .select('label, capacity, tags')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .order('label');

    expect(error).toBeNull();
    expect(data).toHaveLength(12);

    const labels = data!.map((t) => t.label);
    expect(labels).toContain('Booth 1');
    expect(labels).toContain('Bar 1');
    expect(labels).toContain('Patio 1');
  });

  it('has 3 active staff members', async () => {
    const { count, error } = await serviceClient
      .from('staff')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('is_active', true);

    expect(error).toBeNull();
    expect(count).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Seed data — Rival Ramen (minimal, for RLS tests)
// ---------------------------------------------------------------------------

describe('Seed data — Rival Ramen', () => {
  it('restaurant row exists with slug rival-ramen', async () => {
    const { data, error } = await serviceClient
      .from('restaurants')
      .select('name, slug')
      .eq('id', RIVAL_RAMEN_ID)
      .single();

    expect(error).toBeNull();
    expect(data?.slug).toBe('rival-ramen');
  });

  it('has exactly 1 menu item (Tonkotsu Ramen)', async () => {
    const { data, error } = await serviceClient
      .from('menu_items')
      .select('name, base_price_cents')
      .eq('restaurant_id', RIVAL_RAMEN_ID);

    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect(data![0].name).toBe('Tonkotsu Ramen');
    expect(data![0].base_price_cents).toBe(1599);
  });
});
