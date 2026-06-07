import { describe, expect, it } from 'vitest';

import {
  SPECIALS_CATEGORY_NAME,
  buildMenuSchedule,
  filterMenuByCategory,
  formatSpecialsSummary,
  isCategoryServingNow,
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
        spoken_name: 'eh-dah-MAH-meh',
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

  it('maps spoken_name through (#420); null when the column is unset', () => {
    const menu = normalizeMenu(buildRaw());
    const edamame = menu.categories.find((c) => c.name === 'Apps')!.items.find((i) => i.name === 'Edamame')!;
    expect(edamame.spoken_name).toBe('eh-dah-MAH-meh');
    const tea = menu.categories.find((c) => c.name === 'Drinks')!.items.find((i) => i.name === 'Green Tea')!;
    expect(tea.spoken_name).toBeNull();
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

  describe('special_price_cents override (#245)', () => {
    function rawWithSpecial(override: { base: number; special: number | null }): RawMenuData {
      return {
        restaurant_id: RESTAURANT_ID,
        alcohol_enabled: true,
        categories: [
          { id: 'c1', name: 'Dinner', description: null, sort_order: 0, is_active: true },
        ],
        items: [
          {
            id: 'i1',
            category_id: 'c1',
            name: 'Brisket',
            description: null,
            base_price_cents: override.base,
            special_price_cents: override.special,
            sort_order: 0,
            is_available: true,
            is_active: true,
            is_alcohol: false,
          },
        ],
        modifier_groups: [],
        modifier_options: [],
      };
    }

    it('replaces base_price_cents with special_price_cents and exposes original on original_price_cents', () => {
      const menu = normalizeMenu(rawWithSpecial({ base: 2099, special: 1799 }));
      const brisket = menu.categories[0]!.items[0]!;
      // The effective price the agent quotes + cart records is the
      // discount; the regular price is preserved on the side for
      // marketing copy ("regularly $20.99, on special for $17.99").
      expect(brisket.base_price_cents).toBe(1799);
      expect(brisket.original_price_cents).toBe(2099);
    });

    it('leaves base_price_cents alone and sets original_price_cents=null when no special', () => {
      const menu = normalizeMenu(rawWithSpecial({ base: 2099, special: null }));
      const brisket = menu.categories[0]!.items[0]!;
      expect(brisket.base_price_cents).toBe(2099);
      // No special → no "regular price" to preserve.
      expect(brisket.original_price_cents).toBeNull();
    });

    it('treats omitted special_price_cents the same as null (older callers don\'t need to specify it)', () => {
      // The integration shape: PostgREST returns the column as
      // missing rather than null when an older client SELECTs
      // without it. The normalizer tolerates both.
      const raw = rawWithSpecial({ base: 1500, special: null });
      // Remove the special field entirely to simulate older SELECTs.
      delete (raw.items[0] as Partial<RawMenuData['items'][number]>).special_price_cents;
      const menu = normalizeMenu(raw);
      const item = menu.categories[0]!.items[0]!;
      expect(item.base_price_cents).toBe(1500);
      expect(item.original_price_cents).toBeNull();
    });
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

describe('formatSpecialsSummary (#184, rewritten for #245)', () => {
  // Helper: builds a menu with items currently on special. Each item
  // gets base_price_cents (the effective / discounted price the agent
  // quotes) AND original_price_cents (some larger number) so the item
  // passes the "is on special" filter in formatSpecialsSummary. The
  // category name is decorative — the post-#245 scan-based detection
  // ignores it.
  function withSpecials(
    items: { name: string; price_cents: number }[],
    categoryName = SPECIALS_CATEGORY_NAME,
  ): Menu {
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
            // Non-null = "on special" per the new detector. Value is
            // immaterial for these tests; just needs to be set.
            original_price_cents: it.price_cents + 500,
            sort_order: idx,
            is_available: true,
            is_alcohol: false,
            modifier_groups: [],
          })),
        },
      ],
    };
  }

  it('returns null when menu has no items at all', () => {
    expect(formatSpecialsSummary({ restaurant_id: RESTAURANT_ID, categories: [] })).toBeNull();
  });

  it('returns null when category exists but has no items', () => {
    const menu = withSpecials([]);
    expect(formatSpecialsSummary(menu)).toBeNull();
  });

  it('returns null when items exist but none are on special', () => {
    // Specials announcement only fires for items with
    // original_price_cents set. Items present in the menu without
    // the marker get returned by get_menu but don't appear in the
    // opening greeting.
    const menu: Menu = {
      restaurant_id: RESTAURANT_ID,
      categories: [
        {
          id: 'c1',
          name: 'Dinner',
          description: null,
          sort_order: 0,
          items: [
            {
              id: 'i1',
              name: 'Brisket',
              description: null,
              base_price_cents: 2099,
              original_price_cents: null,
              sort_order: 0,
              is_available: true,
              is_alcohol: false,
              modifier_groups: [],
            },
          ],
        },
      ],
    };
    expect(formatSpecialsSummary(menu)).toBeNull();
  });

  it('scans items across all categories — category name is irrelevant', () => {
    // Replaces the deprecated "matches convention category name
    // case-insensitively" test. The new spirit: specials are
    // detected by per-item original_price_cents, not by category
    // name. Distribute three specials across three category names
    // (none of them "Today's Specials"); all should be picked up.
    const menu: Menu = {
      restaurant_id: RESTAURANT_ID,
      categories: [
        {
          id: 'c1',
          name: 'Entrées',
          description: null,
          sort_order: 0,
          items: [
            {
              id: 'i1',
              name: 'Brisket',
              description: null,
              base_price_cents: 1799,
              original_price_cents: 2099,
              sort_order: 0,
              is_available: true,
              is_alcohol: false,
              modifier_groups: [],
            },
          ],
        },
        {
          id: 'c2',
          name: 'Sides',
          description: null,
          sort_order: 1,
          items: [
            {
              id: 'i2',
              name: 'Slaw',
              description: null,
              base_price_cents: 299,
              original_price_cents: 499,
              sort_order: 0,
              is_available: true,
              is_alcohol: false,
              modifier_groups: [],
            },
          ],
        },
      ],
    };
    const summary = formatSpecialsSummary(menu)!;
    expect(summary).toContain('Brisket');
    expect(summary).toContain('Slaw');
    // Alphabetical sort: Brisket → Slaw.
    expect(summary.indexOf('Brisket')).toBeLessThan(summary.indexOf('Slaw'));
  });

  it('skips items with original_price_cents=null even when in the same category as specials', () => {
    // Mixed category: one regular item, one on special. Only the
    // special should be announced.
    const menu: Menu = {
      restaurant_id: RESTAURANT_ID,
      categories: [
        {
          id: 'c1',
          name: 'Lunch',
          description: null,
          sort_order: 0,
          items: [
            {
              id: 'i1',
              name: 'Regular Burger',
              description: null,
              base_price_cents: 1299,
              original_price_cents: null,
              sort_order: 0,
              is_available: true,
              is_alcohol: false,
              modifier_groups: [],
            },
            {
              id: 'i2',
              name: 'Discounted Salad',
              description: null,
              base_price_cents: 799,
              original_price_cents: 1099,
              sort_order: 1,
              is_available: true,
              is_alcohol: false,
              modifier_groups: [],
            },
          ],
        },
      ],
    };
    const summary = formatSpecialsSummary(menu)!;
    expect(summary).toContain('Discounted Salad');
    expect(summary).not.toContain('Regular Burger');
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

describe('isCategoryServingNow (#211)', () => {
  // 2026-05-16 17:00:00 UTC ≈ 12:00 PM in America/Chicago (CDT, -05:00).
  const noonChicago = new Date('2026-05-16T17:00:00Z');
  const tz = 'America/Chicago';

  it('returns true when both bounds are null (always available)', () => {
    expect(
      isCategoryServingNow({ serving_start_time: null, serving_end_time: null }, noonChicago, tz),
    ).toBe(true);
  });

  it('returns true when only one bound is set (defensive: do not drop)', () => {
    // The DB check constraint prevents this in production, but the
    // helper should fail-open rather than mistakenly hiding the
    // category if a half-window slips through.
    expect(
      isCategoryServingNow({ serving_start_time: '08:00', serving_end_time: null }, noonChicago, tz),
    ).toBe(true);
    expect(
      isCategoryServingNow({ serving_start_time: null, serving_end_time: '14:00' }, noonChicago, tz),
    ).toBe(true);
  });

  it('returns true inside a normal window', () => {
    // Brunch 8 AM – 1 PM Chicago; noon is inside.
    expect(
      isCategoryServingNow({ serving_start_time: '08:00', serving_end_time: '13:00' }, noonChicago, tz),
    ).toBe(true);
  });

  it('returns false before the window opens', () => {
    expect(
      isCategoryServingNow({ serving_start_time: '15:00', serving_end_time: '22:00' }, noonChicago, tz),
    ).toBe(false);
  });

  it('returns false after the window closes', () => {
    // Brunch 8 AM – 11 AM Chicago; noon is after.
    expect(
      isCategoryServingNow({ serving_start_time: '08:00', serving_end_time: '11:00' }, noonChicago, tz),
    ).toBe(false);
  });

  it('treats the window as half-open: [start, end) (closed at exact end)', () => {
    // At noon exactly, a window ending at 12:00 is "just closed".
    expect(
      isCategoryServingNow({ serving_start_time: '11:00', serving_end_time: '12:00' }, noonChicago, tz),
    ).toBe(false);
    // And inclusive at start.
    expect(
      isCategoryServingNow({ serving_start_time: '12:00', serving_end_time: '13:00' }, noonChicago, tz),
    ).toBe(true);
  });

  it('handles cross-midnight windows (late-night menu 22:00-02:00)', () => {
    // Eleven PM Chicago: 04:00 UTC next day. Inside late-night 22-02.
    const elevenPmChicago = new Date('2026-05-17T04:00:00Z');
    expect(
      isCategoryServingNow({ serving_start_time: '22:00', serving_end_time: '02:00' }, elevenPmChicago, tz),
    ).toBe(true);
    // One AM Chicago: 06:00 UTC. Still inside (cross-midnight tail).
    const oneAmChicago = new Date('2026-05-17T06:00:00Z');
    expect(
      isCategoryServingNow({ serving_start_time: '22:00', serving_end_time: '02:00' }, oneAmChicago, tz),
    ).toBe(true);
    // Noon Chicago: outside the late-night window.
    expect(
      isCategoryServingNow({ serving_start_time: '22:00', serving_end_time: '02:00' }, noonChicago, tz),
    ).toBe(false);
  });

  it('respects the restaurant timezone (UTC vs America/Chicago)', () => {
    // Same instant, different tz reads. 17:00 UTC = 17:00 in UTC,
    // 12:00 in Chicago. A window 16:00-18:00 should be open under UTC
    // but closed under Chicago.
    expect(
      isCategoryServingNow({ serving_start_time: '16:00', serving_end_time: '18:00' }, noonChicago, 'UTC'),
    ).toBe(true);
    expect(
      isCategoryServingNow({ serving_start_time: '16:00', serving_end_time: '18:00' }, noonChicago, 'America/Chicago'),
    ).toBe(false);
  });

  it('fails-open when now or timeZone is missing (do not drop)', () => {
    // Helps unit-test contexts that don't care about tz; the voice
    // and admin paths always pass both, so this is purely defensive.
    expect(
      isCategoryServingNow({ serving_start_time: '08:00', serving_end_time: '13:00' }, undefined, tz),
    ).toBe(true);
    expect(
      isCategoryServingNow({ serving_start_time: '08:00', serving_end_time: '13:00' }, noonChicago, undefined),
    ).toBe(true);
  });
});

describe('normalizeMenu serving-hours gate (#211)', () => {
  // Build a minimal raw menu with two categories, one always-available
  // and one constrained to a serving window. The gate should drop the
  // constrained category from the agent's menu when `now` falls outside.
  function rawWithServingHours(window: {
    start: string | null;
    end: string | null;
  }): RawMenuData {
    return {
      restaurant_id: RESTAURANT_ID,
      alcohol_enabled: false,
      categories: [
        {
          id: 'always',
          name: 'Always',
          description: null,
          sort_order: 0,
          is_active: true,
        },
        {
          id: 'brunch',
          name: 'Brunch',
          description: null,
          sort_order: 1,
          is_active: true,
          serving_start_time: window.start,
          serving_end_time: window.end,
        },
      ],
      items: [
        {
          id: 'a1',
          category_id: 'always',
          name: 'Edamame',
          description: null,
          base_price_cents: 500,
          sort_order: 0,
          is_available: true,
          is_active: true,
          is_alcohol: false,
        },
        {
          id: 'b1',
          category_id: 'brunch',
          name: 'Pancakes',
          description: null,
          base_price_cents: 1099,
          sort_order: 0,
          is_available: true,
          is_active: true,
          is_alcohol: false,
        },
      ],
      modifier_groups: [],
      modifier_options: [],
    };
  }

  const noonChicago = new Date('2026-05-16T17:00:00Z'); // 12:00 PM Chicago
  const tz = 'America/Chicago';

  it('keeps a category whose window covers `now`', () => {
    const menu = normalizeMenu(rawWithServingHours({ start: '08:00', end: '13:00' }), {
      now: noonChicago,
      timeZone: tz,
    });
    expect(menu.categories.map((c) => c.name).sort()).toEqual(['Always', 'Brunch']);
  });

  it('drops a category whose window has passed', () => {
    // Brunch 8-11; it's already noon Chicago.
    const menu = normalizeMenu(rawWithServingHours({ start: '08:00', end: '11:00' }), {
      now: noonChicago,
      timeZone: tz,
    });
    expect(menu.categories.map((c) => c.name)).toEqual(['Always']);
  });

  it('keeps every category when called without now/timeZone (backwards-compat)', () => {
    // Existing call sites that haven't been updated still get the
    // current behavior — no surprise gating.
    const menu = normalizeMenu(rawWithServingHours({ start: '08:00', end: '11:00' }));
    expect(menu.categories.map((c) => c.name).sort()).toEqual(['Always', 'Brunch']);
  });
});

describe('buildMenuSchedule (#214)', () => {
  const tz = 'America/Chicago';
  // 2026-05-16 17:00 UTC = 12:00 PM CDT — noon Chicago.
  const noonChicago = new Date('2026-05-16T17:00:00Z');

  it('returns null when no categories have serving windows', () => {
    expect(
      buildMenuSchedule(
        [
          { name: 'Always', serving_start_time: null, serving_end_time: null },
          { name: 'Also', serving_start_time: null, serving_end_time: null },
        ],
        noonChicago,
        tz,
      ),
    ).toBeNull();
  });

  it('bucketizes currently-serving vs upcoming vs already-passed for noon Chicago', () => {
    const schedule = buildMenuSchedule(
      [
        { name: 'Brunch', serving_start_time: '08:00', serving_end_time: '13:00' },
        { name: 'Dinner', serving_start_time: '17:00', serving_end_time: '22:00' },
        { name: 'Late Night', serving_start_time: '22:00', serving_end_time: '02:00' },
        // Already passed today (8 AM – 11 AM), should NOT appear in
        // currently_serving or upcoming_today — only tomorrow.
        { name: 'Early Coffee', serving_start_time: '08:00', serving_end_time: '11:00' },
      ],
      noonChicago,
      tz,
    );
    expect(schedule).not.toBeNull();
    expect(schedule!.currently_serving).toBe('Brunch (8 AM – 1 PM)');
    expect(schedule!.upcoming_today).toBe('Dinner (5 PM – 10 PM), Late Night (10 PM – 2 AM)');
    // tomorrow lists every windowed category — new day, all windows
    // upcoming.
    expect(schedule!.tomorrow).toContain('Brunch (8 AM – 1 PM)');
    expect(schedule!.tomorrow).toContain('Dinner (5 PM – 10 PM)');
    expect(schedule!.tomorrow).toContain('Early Coffee (8 AM – 11 AM)');
  });

  it('always-available categories are not surfaced in any bucket', () => {
    const schedule = buildMenuSchedule(
      [
        { name: 'Brunch', serving_start_time: '08:00', serving_end_time: '13:00' },
        { name: 'Drinks', serving_start_time: null, serving_end_time: null },
        { name: 'Sides', serving_start_time: null, serving_end_time: null },
      ],
      noonChicago,
      tz,
    );
    expect(schedule).not.toBeNull();
    expect(schedule!.currently_serving).toBe('Brunch (8 AM – 1 PM)');
    expect(schedule!.tomorrow).toBe('Brunch (8 AM – 1 PM)');
    // Always-available categories never appear in the schedule view —
    // they have no window to transition to/from.
    expect(schedule!.tomorrow).not.toContain('Drinks');
    expect(schedule!.tomorrow).not.toContain('Sides');
  });

  it('formats HH:MM with minutes when not on the hour', () => {
    const schedule = buildMenuSchedule(
      [{ name: 'Half-Brunch', serving_start_time: '08:30', serving_end_time: '12:45' }],
      noonChicago,
      tz,
    );
    expect(schedule!.currently_serving).toBe('Half-Brunch (8:30 AM – 12:45 PM)');
  });

  it('fails open when now or tz is undefined (puts all windows in tomorrow)', () => {
    // Defensive: callers that haven't wired tz get the schedule
    // labels at least, just not bucketed correctly.
    const schedule = buildMenuSchedule(
      [{ name: 'Brunch', serving_start_time: '08:00', serving_end_time: '13:00' }],
      undefined,
      tz,
    );
    expect(schedule).not.toBeNull();
    expect(schedule!.currently_serving).toBe('');
    expect(schedule!.upcoming_today).toBe('');
    expect(schedule!.tomorrow).toBe('Brunch (8 AM – 1 PM)');
  });

  it('honors tz — same instant under UTC vs Chicago bucketizes differently', () => {
    // 17:00 UTC is "5 PM" in UTC and "12 PM" in Chicago. A 16:00-18:00
    // window is currently serving under UTC but upcoming under Chicago.
    const utc = buildMenuSchedule(
      [{ name: 'Late', serving_start_time: '16:00', serving_end_time: '18:00' }],
      noonChicago,
      'UTC',
    );
    expect(utc!.currently_serving).toBe('Late (4 PM – 6 PM)');
    const chi = buildMenuSchedule(
      [{ name: 'Late', serving_start_time: '16:00', serving_end_time: '18:00' }],
      noonChicago,
      'America/Chicago',
    );
    expect(chi!.currently_serving).toBe('');
    expect(chi!.upcoming_today).toBe('Late (4 PM – 6 PM)');
  });
});
