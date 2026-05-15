import { describe, expect, it } from 'vitest';

import { filterMenuByCategory, menuSummary, normalizeMenu } from '../../src/voice/menu';
import type { RawMenuData } from '../../src/voice/menu';

const RESTAURANT_ID = '11111111-1111-1111-1111-111111111111';

function buildRaw(): RawMenuData {
  return {
    restaurant_id: RESTAURANT_ID,
    alcohol_enabled: false,
    categories: [
      { id: 'c1', name: 'Drinks', description: null, sort_order: 1, is_active: true },
      { id: 'c2', name: 'Apps', description: null, sort_order: 0, is_active: true },
      { id: 'c3', name: 'Hidden', description: null, sort_order: 2, is_active: false },
      { id: 'c4', name: 'EmptyCat', description: null, sort_order: 3, is_active: true },
    ],
    items: [
      {
        id: 'i1',
        category_id: 'c2',
        name: 'Edamame',
        description: null,
        base_price_cents: 599,
        sort_order: 0,
        is_available: true,
        is_active: true,
        is_alcohol: false,
      },
      {
        id: 'i2',
        category_id: 'c1',
        name: 'Green Tea',
        description: null,
        base_price_cents: 299,
        sort_order: 0,
        is_available: true,
        is_active: true,
        is_alcohol: false,
      },
      {
        id: 'i3',
        category_id: 'c2',
        name: 'SoldOut',
        description: null,
        base_price_cents: 999,
        sort_order: 1,
        is_available: false, // 86'd
        is_active: true,
        is_alcohol: false,
      },
      {
        id: 'i4',
        category_id: 'c3',
        name: 'InHiddenCat',
        description: null,
        base_price_cents: 100,
        sort_order: 0,
        is_available: true,
        is_active: true,
        is_alcohol: false,
      },
      {
        id: 'i5',
        category_id: 'c1',
        name: 'Sake',
        description: null,
        base_price_cents: 800,
        sort_order: 1,
        is_available: true,
        is_active: true,
        is_alcohol: true,
      },
    ],
    modifier_groups: [
      {
        id: 'g1',
        menu_item_id: 'i1',
        name: 'Salt level',
        description: null,
        is_required: false,
        min_selections: 0,
        max_selections: 1,
        sort_order: 0,
        is_active: true,
      },
    ],
    modifier_options: [
      {
        id: 'o1',
        modifier_group_id: 'g1',
        name: 'Light salt',
        price_delta_cents: 0,
        is_default: true,
        is_available: true,
        is_active: true,
        sort_order: 0,
      },
      {
        id: 'o2',
        modifier_group_id: 'g1',
        name: 'Extra salt',
        price_delta_cents: 0,
        is_default: false,
        is_available: false, // unavailable option should drop
        is_active: true,
        sort_order: 1,
      },
      {
        id: 'o3',
        modifier_group_id: 'g1',
        name: 'None', // #166 — should be dropped, never spoken
        price_delta_cents: 0,
        is_default: false,
        is_available: true,
        is_active: true,
        sort_order: 2,
      },
      {
        id: 'o4',
        modifier_group_id: 'g1',
        name: 'none', // case-insensitive — also dropped
        price_delta_cents: 0,
        is_default: false,
        is_available: true,
        is_active: true,
        sort_order: 3,
      },
    ],
  };
}

describe('normalizeMenu', () => {
  it('sorts categories by sort_order and drops inactive ones', () => {
    const menu = normalizeMenu(buildRaw());
    expect(menu.categories.map((c) => c.name)).toEqual(['Apps', 'Drinks']);
  });

  it('drops unavailable + inactive items and empty categories', () => {
    const menu = normalizeMenu(buildRaw());
    const apps = menu.categories.find((c) => c.name === 'Apps')!;
    expect(apps.items.map((i) => i.name)).toEqual(['Edamame']);
    expect(menu.categories.find((c) => c.name === 'EmptyCat')).toBeUndefined();
  });

  it('drops unavailable modifier options', () => {
    const menu = normalizeMenu(buildRaw());
    const edamame = menu.categories
      .find((c) => c.name === 'Apps')!
      .items.find((i) => i.name === 'Edamame')!;
    expect(edamame.modifier_groups).toHaveLength(1);
    expect(edamame.modifier_groups[0]?.options.map((o) => o.name)).toEqual(['Light salt']);
  });

  it('drops is_alcohol items when alcohol_enabled is false', () => {
    const menu = normalizeMenu(buildRaw());
    const drinks = menu.categories.find((c) => c.name === 'Drinks')!;
    expect(drinks.items.map((i) => i.name)).toEqual(['Green Tea']);
    // Sake (is_alcohol=true) is dropped — the agent literally doesn't
    // see it in its tool catalog.
    expect(drinks.items.find((i) => i.name === 'Sake')).toBeUndefined();
  });

  it('drops "None" modifier options before they reach the agent (#166)', () => {
    // The voice prompt was reading "None" aloud as a real option
    // when listing modifier choices ("your options are none, eel
    // sauce, or ponzu"). Server filters it out so the agent
    // literally doesn't see it. Case-insensitive — both "None"
    // and "none" should drop.
    const menu = normalizeMenu(buildRaw());
    const edamame = menu.categories
      .find((c) => c.name === 'Apps')!
      .items.find((i) => i.name === 'Edamame')!;
    const optionNames = edamame.modifier_groups[0]?.options.map((o) => o.name) ?? [];
    expect(optionNames).not.toContain('None');
    expect(optionNames).not.toContain('none');
    // Real options still pass through.
    expect(optionNames).toContain('Light salt');
  });

  it('includes is_alcohol items when alcohol_enabled is true', () => {
    const menu = normalizeMenu({ ...buildRaw(), alcohol_enabled: true });
    const drinks = menu.categories.find((c) => c.name === 'Drinks')!;
    expect(drinks.items.map((i) => i.name).sort()).toEqual(['Green Tea', 'Sake']);
    const sake = drinks.items.find((i) => i.name === 'Sake')!;
    expect(sake.is_alcohol).toBe(true);
  });
});

describe('menuSummary', () => {
  it('lists visible categories comma-separated', () => {
    const menu = normalizeMenu(buildRaw());
    expect(menuSummary(menu)).toBe('Apps, Drinks');
  });
});

describe('filterMenuByCategory', () => {
  const menu = normalizeMenu(buildRaw());
  it('returns full menu when category undefined', () => {
    expect(filterMenuByCategory(menu, undefined).categories).toHaveLength(2);
  });
  it('matches category name case-insensitively', () => {
    const filtered = filterMenuByCategory(menu, 'drinks');
    expect(filtered.categories).toHaveLength(1);
    expect(filtered.categories[0]?.name).toBe('Drinks');
  });
  it('returns empty category list on unknown category', () => {
    expect(filterMenuByCategory(menu, 'desserts').categories).toEqual([]);
  });
});
