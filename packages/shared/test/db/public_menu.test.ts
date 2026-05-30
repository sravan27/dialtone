/**
 * get_public_menu_by_slug (#361) — the anon-granted SECURITY DEFINER RPC
 * behind the public branded menu page (/m/<slug>). Verifies anon access,
 * slug scoping (cross-tenant isolation), and every public-display filter:
 * inactive/unavailable items, alcohol gating, and per-category serving
 * windows.
 *
 * Mutating cases snapshot + restore the shared seed rows (serial run) so
 * they can't perturb the menu/voice suites.
 */

import { describe, expect, it } from 'vitest';

import { RIVAL_RAMEN_ID, SUIS_SUSHI_ID, anonClient, serviceClient } from './helpers';

interface PublicMenu {
  restaurant: {
    name: string;
    display_name: string | null;
    tagline: string | null;
    logo_url: string | null;
    primary_color: string | null;
    secondary_color: string | null;
    font: string | null;
    website_url: string | null;
    timezone: string;
  };
  categories: Array<{
    name: string;
    description: string | null;
    sort_order: number;
    serving_start_time: string | null;
    serving_end_time: string | null;
    items: Array<{
      name: string;
      base_price_cents: number;
      special_price_cents: number | null;
      is_alcohol: boolean;
      modifier_groups: Array<{
        name: string;
        is_required: boolean;
        min_selections: number;
        max_selections: number;
        options: Array<{ name: string; price_delta_cents: number }>;
      }>;
    }>;
  }>;
  last_updated: string | null;
}

async function fetchMenu(slug: string): Promise<PublicMenu | null> {
  const { data, error } = await anonClient.rpc('get_public_menu_by_slug', { p_slug: slug });
  expect(error).toBeNull();
  return data as unknown as PublicMenu | null;
}

const allItemNames = (m: PublicMenu): string[] =>
  m.categories.flatMap((c) => c.items.map((i) => i.name));

describe('get_public_menu_by_slug', () => {
  it('anon can fetch a full branded menu by slug', async () => {
    const menu = await fetchMenu('suis-sushi');
    expect(menu).not.toBeNull();
    expect(menu!.restaurant.name).toBe("Sui's Sushi");
    // IANA timezone for client-side "served now" (dialtone_menu#27).
    expect(menu!.restaurant.timezone).toBe('America/Chicago');
    expect(menu!.categories.length).toBeGreaterThan(0);
    expect(allItemNames(menu!).length).toBeGreaterThan(0);

    // Categories are sorted, and at least one item carries nested modifiers.
    const sortOrders = menu!.categories.map((c) => c.sort_order);
    expect([...sortOrders]).toEqual([...sortOrders].sort((a, b) => a - b));
    const withMods = allItemNames(menu!).length > 0 &&
      menu!.categories.some((c) => c.items.some((i) => i.modifier_groups.length > 0));
    expect(withMods).toBe(true);
  });

  it('returns null for an unknown slug', async () => {
    expect(await fetchMenu('no-such-restaurant')).toBeNull();
  });

  it('scopes strictly by slug (cross-tenant isolation)', async () => {
    const sui = await fetchMenu('suis-sushi');
    const rival = await fetchMenu('rival-ramen');
    expect(sui!.restaurant.name).toBe("Sui's Sushi");
    expect(rival!.restaurant.name).toBe('Rival Ramen');
    // No overlap in item sets — each slug returns only its own menu.
    const suiSet = new Set(allItemNames(sui!));
    const overlap = allItemNames(rival!).filter((n) => suiSet.has(n));
    // (Names could theoretically collide, but the seeds are distinct cuisines.)
    expect(overlap.length).toBe(0);
  });

  it('surfaces website_url when set', async () => {
    const { data: before } = await serviceClient
      .from('restaurants')
      .select('website_url')
      .eq('id', SUIS_SUSHI_ID)
      .single();
    try {
      await serviceClient
        .from('restaurants')
        .update({ website_url: 'https://suis-sushi.example' })
        .eq('id', SUIS_SUSHI_ID);
      const menu = await fetchMenu('suis-sushi');
      expect(menu!.restaurant.website_url).toBe('https://suis-sushi.example');
    } finally {
      await serviceClient
        .from('restaurants')
        .update({ website_url: before?.website_url ?? null })
        .eq('id', SUIS_SUSHI_ID);
    }
  });

  it('hides items that are unavailable (86’d) or inactive', async () => {
    const { data: item } = await serviceClient
      .from('menu_items')
      .select('id, name, is_available')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('is_active', true)
      .eq('is_available', true)
      .limit(1)
      .single();
    try {
      await serviceClient
        .from('menu_items')
        .update({ is_available: false })
        .eq('id', item!.id);
      const menu = await fetchMenu('suis-sushi');
      expect(allItemNames(menu!)).not.toContain(item!.name);
    } finally {
      await serviceClient
        .from('menu_items')
        .update({ is_available: true })
        .eq('id', item!.id);
    }
  });

  it('gates alcohol items on restaurants.alcohol_enabled', async () => {
    const { data: item } = await serviceClient
      .from('menu_items')
      .select('id, name, is_alcohol')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('is_active', true)
      .eq('is_available', true)
      .limit(1)
      .single();
    const { data: rest } = await serviceClient
      .from('restaurants')
      .select('alcohol_enabled')
      .eq('id', SUIS_SUSHI_ID)
      .single();
    // Snapshot exact originals so this test can't leave seed state altered
    // for later suites in the serial run.
    const origIsAlcohol = item!.is_alcohol;
    const origAlcoholEnabled = rest!.alcohol_enabled;
    try {
      // Mark the item alcoholic while alcohol stays disabled → hidden.
      await serviceClient.from('menu_items').update({ is_alcohol: true }).eq('id', item!.id);
      await serviceClient.from('restaurants').update({ alcohol_enabled: false }).eq('id', SUIS_SUSHI_ID);
      let menu = await fetchMenu('suis-sushi');
      expect(allItemNames(menu!)).not.toContain(item!.name);

      // Enable alcohol → the same item now shows.
      await serviceClient.from('restaurants').update({ alcohol_enabled: true }).eq('id', SUIS_SUSHI_ID);
      menu = await fetchMenu('suis-sushi');
      expect(allItemNames(menu!)).toContain(item!.name);
    } finally {
      await serviceClient.from('menu_items').update({ is_alcohol: origIsAlcohol }).eq('id', item!.id);
      await serviceClient
        .from('restaurants')
        .update({ alcohol_enabled: origAlcoholEnabled })
        .eq('id', SUIS_SUSHI_ID);
    }
  });

  it('drops a category once all its items are filtered out (#374 review)', async () => {
    // A throwaway category with a single item; hiding the item should make
    // the whole category disappear (no empty section on the public page).
    const { data: cat } = await serviceClient
      .from('menu_categories')
      .insert({ restaurant_id: SUIS_SUSHI_ID, name: 'ZZ Temp Category', sort_order: 999 })
      .select('id, name')
      .single();
    const { data: item } = await serviceClient
      .from('menu_items')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        category_id: cat!.id,
        name: 'ZZ Temp Item',
        base_price_cents: 500,
      })
      .select('id')
      .single();
    try {
      // With its one item visible, the category shows.
      let menu = await fetchMenu('suis-sushi');
      expect(menu!.categories.map((c) => c.name)).toContain(cat!.name);

      // Hide the only item → category should drop entirely (not appear empty).
      await serviceClient.from('menu_items').update({ is_available: false }).eq('id', item!.id);
      menu = await fetchMenu('suis-sushi');
      expect(menu!.categories.map((c) => c.name)).not.toContain(cat!.name);
      // Invariant: no returned category is ever empty.
      expect(menu!.categories.every((c) => c.items.length > 0)).toBe(true);
    } finally {
      await serviceClient.from('menu_items').delete().eq('id', item!.id);
      await serviceClient.from('menu_categories').delete().eq('id', cat!.id);
    }
  });

  it('shows out-of-window categories WITH their serving hours, not hidden (#361 follow-up)', async () => {
    // A category with at least one visible item (so the empty-category
    // drop doesn't hide it for an unrelated reason).
    const { data: cat } = await serviceClient
      .from('menu_categories')
      .select('id, name, serving_start_time, serving_end_time')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('is_active', true)
      .limit(1)
      .single();

    // A window that does NOT cover "now" (3h ahead) — under the old
    // behavior this category vanished; now it must still appear, labeled.
    const chHour = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date()),
    );
    const pad = (h: number) => String(h % 24).padStart(2, '0');
    const startHH = pad(chHour + 3);
    const endHH = pad(chHour + 4);

    try {
      await serviceClient
        .from('menu_categories')
        .update({ serving_start_time: `${startHH}:00:00`, serving_end_time: `${endHH}:00:00` })
        .eq('id', cat!.id);
      const menu = await fetchMenu('suis-sushi');
      const returned = menu!.categories.find((c) => c.name === cat!.name);
      // Still present despite being out-of-window…
      expect(returned).toBeDefined();
      // …and carrying its serving-hours label as HH:MM.
      expect(returned!.serving_start_time).toBe(`${startHH}:00`);
      expect(returned!.serving_end_time).toBe(`${endHH}:00`);
    } finally {
      await serviceClient
        .from('menu_categories')
        .update({
          serving_start_time: cat!.serving_start_time,
          serving_end_time: cat!.serving_end_time,
        })
        .eq('id', cat!.id);
    }
  });

  it('reports null serving hours for an always-available category', async () => {
    const menu = await fetchMenu('suis-sushi');
    // The seed has no per-category windows, so categories are always-on.
    const anyCat = menu!.categories[0];
    expect(anyCat).toBeDefined();
    expect(anyCat!.serving_start_time).toBeNull();
    expect(anyCat!.serving_end_time).toBeNull();
  });

  it('cannot be reached for an inactive restaurant', async () => {
    const { data: before } = await serviceClient
      .from('restaurants')
      .select('is_active')
      .eq('id', RIVAL_RAMEN_ID)
      .single();
    try {
      await serviceClient.from('restaurants').update({ is_active: false }).eq('id', RIVAL_RAMEN_ID);
      expect(await fetchMenu('rival-ramen')).toBeNull();
    } finally {
      await serviceClient
        .from('restaurants')
        .update({ is_active: before?.is_active ?? true })
        .eq('id', RIVAL_RAMEN_ID);
    }
  });
});
