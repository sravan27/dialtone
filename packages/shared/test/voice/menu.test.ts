import { describe, expect, it } from 'vitest';

import {
  SPECIALS_CATEGORY_NAME,
  filterMenuByCategory,
  formatSpecialsSummary,
  menuSummary,
  normalizeMenu,
} from '../../src/voice/menu';
import type { RawMenuData } from '../../src/voice/menu';
import type { Menu } from '../../src/voice/types';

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

describe('formatSpecialsSummary (#184)', () => {
  function withSpecials(items: { name: string; price_cents: number }[], categoryName = SPECIALS_CATEGORY_NAME): Menu {
    return {
      restaurant_id: RESTAURANT_ID,
      categories: [
        {
          id: 'specials-cat',
          name: categoryName,
          description: null,
          sort_order: 0,
          items: items.map((it, idx) => ({
            id: `s${idx}`,
            name: it.name,
            description: null,
            base_price_cents: it.price_cents,
            sort_order: idx,
            is_available: true,
            is_alcohol: false,
            modifier_groups: [],
          })),
        },
      ],
    };
  }

  it('returns null when no Today\'s Special category exists', () => {
    expect(formatSpecialsSummary({ restaurant_id: RESTAURANT_ID, categories: [] })).toBeNull();
  });

  it('returns null when category exists but has no items', () => {
    const menu = withSpecials([]);
    expect(formatSpecialsSummary(menu)).toBeNull();
  });

  it('matches the convention category name case-insensitively', () => {
    const menu = withSpecials([{ name: 'Spicy Tuna Roll', price_cents: 1199 }], "today's special");
    expect(formatSpecialsSummary(menu)).toContain('Spicy Tuna Roll');
  });

  it('also matches lowercase and trimmed variants', () => {
    const menu = withSpecials([{ name: 'Edamame', price_cents: 599 }], "  TODAY'S SPECIAL  ");
    expect(formatSpecialsSummary(menu)).toContain('Edamame');
  });

  it('renders a single item naturally with price clause', () => {
    const menu = withSpecials([{ name: 'Dragon Roll', price_cents: 1499 }]);
    expect(formatSpecialsSummary(menu)).toBe('the Dragon Roll for 14 dollars and 99 cents');
  });

  it('joins two items with "and"', () => {
    const menu = withSpecials([
      { name: 'Dragon Roll', price_cents: 1499 },
      { name: 'Miso Soup', price_cents: 399 },
    ]);
    expect(formatSpecialsSummary(menu)).toBe(
      'the Dragon Roll for 14 dollars and 99 cents and the Miso Soup for 3 dollars and 99 cents',
    );
  });

  it('joins three items with Oxford comma + and', () => {
    const menu = withSpecials([
      { name: 'A', price_cents: 100 },
      { name: 'B', price_cents: 200 },
      { name: 'C', price_cents: 300 },
    ]);
    const summary = formatSpecialsSummary(menu)!;
    expect(summary).toContain('the A for 1 dollar');
    expect(summary).toContain('the B for 2 dollars');
    expect(summary).toContain(', and the C for 3 dollars');
  });

  it('caps at 3 items spoken and appends overflow phrase when more exist', () => {
    // PR #201 review (Greptile P2): the overflow phrase uses "plus"
    // not "and" because the Oxford-comma list already ends with
    // "...and the C for 3 dollars" — chaining "and a few more"
    // produced back-to-back "and"s in TTS.
    const menu = withSpecials([
      { name: 'A', price_cents: 100 },
      { name: 'B', price_cents: 200 },
      { name: 'C', price_cents: 300 },
      { name: 'D', price_cents: 400 },
      { name: 'E', price_cents: 500 },
    ]);
    const summary = formatSpecialsSummary(menu)!;
    expect(summary).toContain('the A for 1 dollar');
    expect(summary).toContain('the C for 3 dollars');
    // Overflow phrase — "plus a few more" (NOT "and a few more")
    expect(summary).toContain('plus a few more');
    expect(summary).toContain('ask me about specials');
    expect(summary).not.toContain('and a few more');
    // Items beyond the cap NOT named
    expect(summary).not.toContain('the D');
    expect(summary).not.toContain('the E');
  });

  it('omits price clause for free / promotional items (price_cents <= 0)', () => {
    const menu = withSpecials([
      { name: 'Complimentary Miso Soup', price_cents: 0 },
      { name: 'Dragon Roll', price_cents: 1499 },
    ]);
    const summary = formatSpecialsSummary(menu)!;
    // Free item: no price clause appended
    expect(summary).toContain('the Complimentary Miso Soup');
    expect(summary).not.toContain('Complimentary Miso Soup for');
    // Paid item: price clause present
    expect(summary).toContain('the Dragon Roll for 14 dollars and 99 cents');
  });

  it('uses singular dollar/cent when amount is exactly 1', () => {
    const menu = withSpecials([{ name: 'Ramune', price_cents: 101 }]);
    expect(formatSpecialsSummary(menu)).toBe('the Ramune for 1 dollar and 1 cent');
  });

  it('omits "and N cents" when price is whole dollars', () => {
    const menu = withSpecials([{ name: 'Sake', price_cents: 1000 }]);
    expect(formatSpecialsSummary(menu)).toBe('the Sake for 10 dollars');
  });

  it('skips "0 dollars" for sub-dollar prices (PR #201 P1 fix)', () => {
    // Greptile caught: a $0.50 special would have spoken as
    // "the Miso Soup for 0 dollars and 50 cents" — sounds like a
    // TTS bug. Sub-dollar prices (small drinks, side soup, etc.)
    // are real, so the formatter now drops the "0 dollars and"
    // prefix and just speaks "50 cents".
    expect(formatSpecialsSummary(withSpecials([{ name: 'Miso Soup', price_cents: 50 }])))
      .toBe('the Miso Soup for 50 cents');
    expect(formatSpecialsSummary(withSpecials([{ name: 'Mint', price_cents: 99 }])))
      .toBe('the Mint for 99 cents');
    // Singular cent boundary
    expect(formatSpecialsSummary(withSpecials([{ name: 'Penny Candy', price_cents: 1 }])))
      .toBe('the Penny Candy for 1 cent');
    // Negative case: $1 + 0 cents shouldn't trigger the sub-dollar branch
    expect(formatSpecialsSummary(withSpecials([{ name: 'Coke', price_cents: 100 }])))
      .toBe('the Coke for 1 dollar');
  });
});
