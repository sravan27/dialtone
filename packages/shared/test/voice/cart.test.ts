import { describe, expect, it } from 'vitest';

import {
  appendItem,
  buildCartItem,
  buildItemSummary,
  computeLineTotalCents,
  computeTotals,
  emptyCart,
  popLastItem,
  readbackText,
  subtotalCents,
  taxCents,
} from '../../src/voice/cart';
import type { MenuItem } from '../../src/voice/types';
import type { ValidatedSelection } from '../../src/voice/modifiers';

const ROLL: MenuItem = {
  id: 'roll',
  name: 'California Roll',
  description: null,
  base_price_cents: 999,
  sort_order: 0,
  is_available: true,
  is_alcohol: false,
  modifier_groups: [],
};

const TEA: MenuItem = {
  id: 'tea',
  name: 'Green Tea',
  description: null,
  base_price_cents: 299,
  sort_order: 0,
  is_available: true,
  is_alcohol: false,
  modifier_groups: [],
};

// #420 — item with a pronunciation override. spoken_name is what the agent
// SAYS; name is the canonical label finalize persists.
const CA_PHE: MenuItem = {
  id: 'caphe',
  name: 'Cà Phê Sữa Đá',
  spoken_name: 'kah feh ssu-ah dah',
  description: null,
  base_price_cents: 199,
  sort_order: 0,
  is_available: true,
  is_alcohol: false,
  modifier_groups: [],
} as MenuItem;

const RICE_BROWN: ValidatedSelection = {
  modifier_group_id: 'rice',
  modifier_option_id: 'brown',
  group_name: 'Rice preference',
  option_name: 'Brown rice',
  price_delta_cents: 50,
};

describe('computeLineTotalCents', () => {
  it('adds modifier deltas and multiplies by quantity', () => {
    expect(computeLineTotalCents(999, [RICE_BROWN], 2)).toBe((999 + 50) * 2);
  });
  it('handles zero modifiers', () => {
    expect(computeLineTotalCents(599, [], 1)).toBe(599);
  });
});

describe('buildItemSummary', () => {
  it('bare item with quantity 1', () => {
    expect(buildItemSummary('California Roll', 1, [])).toBe('California Roll');
  });
  it('with quantity > 1 uses "{n}x" prefix', () => {
    expect(buildItemSummary('California Roll', 3, [])).toBe('3x California Roll');
  });
  it('drops "None" sauce selections from the summary', () => {
    expect(
      buildItemSummary('California Roll', 1, [
        { option_name: 'Brown rice', group_name: 'Rice' },
        { option_name: 'None', group_name: 'Sauce' },
      ]),
    ).toBe('California Roll with brown rice');
  });
});

describe('cart state', () => {
  it('appendItem + popLastItem round-trip', () => {
    const a = buildCartItem(ROLL, [], 1, null);
    const b = buildCartItem(TEA, [], 1, null);
    const cart = appendItem(appendItem(emptyCart(), a), b);
    expect(cart.items).toHaveLength(2);
    const { cart: after, removed } = popLastItem(cart);
    expect(after.items).toHaveLength(1);
    expect(removed?.menu_item_id).toBe('tea');
  });

  it('preserves cart-level discounts across add/remove operations', () => {
    const discountedCart = {
      ...emptyCart(),
      discount_type: 'senior' as const,
      discount_bps: 1000,
      discount_note: null,
    };
    const withRoll = appendItem(discountedCart, buildCartItem(ROLL, [], 1, null));
    expect(withRoll.discount_type).toBe('senior');
    expect(withRoll.discount_bps).toBe(1000);

    const withTea = appendItem(withRoll, buildCartItem(TEA, [], 1, null));
    const { cart: afterRemove } = popLastItem(withTea);
    expect(afterRemove.discount_type).toBe('senior');
    expect(afterRemove.discount_bps).toBe(1000);
  });

  it('popLastItem returns null removed for empty cart', () => {
    const { cart, removed } = popLastItem(emptyCart());
    expect(cart.items).toHaveLength(0);
    expect(removed).toBeNull();
  });
});

describe('totals', () => {
  it('subtotal sums line totals', () => {
    const cart = { items: [buildCartItem(ROLL, [], 2, null), buildCartItem(TEA, [], 1, null)] };
    expect(subtotalCents(cart)).toBe(999 * 2 + 299);
  });

  it('tax uses basis points with rounding', () => {
    expect(taxCents(1000, 875)).toBe(88); // 8.75% of $10 = 87.5¢ → 88
    expect(taxCents(2297, 1025)).toBe(235); // 10.25% of 22.97 = 235.4425 → 235
    expect(taxCents(0, 1025)).toBe(0);
  });

  it('computeTotals adds delivery fee only for delivery fulfillment', () => {
    const cart = { items: [buildCartItem(ROLL, [], 1, null)] };
    const pickup = computeTotals(cart, 'pickup', 1025, 399);
    expect(pickup.delivery_fee_cents).toBe(0);
    expect(pickup.total_cents).toBe(999 + taxCents(999, 1025));

    const delivery = computeTotals(cart, 'delivery', 1025, 399);
    expect(delivery.delivery_fee_cents).toBe(399);
    expect(delivery.total_cents).toBe(999 + taxCents(999, 1025) + 399);
  });

  it('computeTotals taxes the discounted subtotal when the cart carries a voice discount', () => {
    const cart = {
      items: [buildCartItem(ROLL, [], 1, null)],
      discount_type: 'senior' as const,
      discount_bps: 1000,
      discount_note: null,
    };
    const totals = computeTotals(cart, 'pickup', 1025, 0);
    expect(totals.discount_cents).toBe(100);
    expect(totals.discounted_subtotal_cents).toBe(899);
    expect(totals.tax_cents).toBe(92);
    expect(totals.total_cents).toBe(991);
  });
});

describe('spoken_name (#420)', () => {
  it('buildCartItem keeps name canonical and snapshots the spoken form', () => {
    const item = buildCartItem(CA_PHE, [], 1, null);
    // Canonical label for finalize → order_items / kitchen / SMS.
    expect(item.name).toBe('Cà Phê Sữa Đá');
    expect(item.spoken_name).toBe('kah feh ssu-ah dah');
    // The spoken confirmation uses the phonetic form, not the canonical name.
    expect(item.item_summary).toBe('kah feh ssu-ah dah');
  });

  it('falls back to name when no spoken_name is set', () => {
    const item = buildCartItem(ROLL, [], 1, null);
    expect(item.spoken_name).toBeNull();
    expect(item.item_summary).toBe('California Roll');
  });

  it('readback speaks the phonetic form but leaves the snapshot name canonical', () => {
    const cart = { items: [buildCartItem(CA_PHE, [], 1, null)] };
    const totals = computeTotals(cart, 'pickup', 0, 0);
    const text = readbackText(cart, 'pickup', totals);
    expect(text).toContain('kah feh ssu-ah dah');
    expect(text).not.toContain('Cà Phê Sữa Đá');
    // The persisted line name is unchanged — what the kitchen/receipt sees.
    expect(cart.items[0]!.name).toBe('Cà Phê Sữa Đá');
  });
});

describe('readbackText', () => {
  it('produces a single-item pickup readback with spoken total', () => {
    const cart = { items: [buildCartItem(ROLL, [RICE_BROWN], 1, null)] };
    const totals = computeTotals(cart, 'pickup', 0, 0);
    const text = readbackText(cart, 'pickup', totals);
    expect(text).toBe(
      'Alright, a California Roll with brown rice for pickup, total comes to ten dollars and forty-nine cents. Sound good?',
    );
  });

  it('handles quantity > 1 with pluralization', () => {
    const cart = { items: [buildCartItem(TEA, [], 2, null)] };
    const totals = computeTotals(cart, 'pickup', 0, 0);
    expect(readbackText(cart, 'pickup', totals)).toContain('two Green Teas');
  });

  it('joins two items with "and"', () => {
    const cart = {
      items: [buildCartItem(ROLL, [], 1, null), buildCartItem(TEA, [], 1, null)],
    };
    const totals = computeTotals(cart, 'pickup', 0, 0);
    expect(readbackText(cart, 'pickup', totals)).toContain('a California Roll and a Green Tea');
  });

  it('names the applied discount in the final readback', () => {
    const cart = {
      items: [buildCartItem(ROLL, [], 1, null)],
      discount_type: 'senior' as const,
      discount_bps: 1000,
      discount_note: null,
    };
    const totals = computeTotals(cart, 'pickup', 1025, 0);
    expect(readbackText(cart, 'pickup', totals)).toContain('with the 10% senior discount');
  });

  it('includes pickup time in readback when target_serve_time is set', () => {
    // #149/#175 — caller said "have it ready for 8 PM". Without
    // including the time in the readback, the caller has no
    // audible signal during cart confirmation that the time was
    // captured. Bit live during #175 staging smoke.
    const cart = { items: [buildCartItem(TEA, [], 1, null)] };
    const totals = computeTotals(cart, 'pickup', 0, 0);
    const text = readbackText(cart, 'pickup', totals, '8:00 PM');
    expect(text).toContain('for pickup at 8:00 PM');
    // Format unchanged for ASAP orders (no time argument).
    const asap = readbackText(cart, 'pickup', totals);
    expect(asap).toContain('for pickup,');
    expect(asap).not.toContain('at ');
  });

  it('passes a day-qualified pickup time through to the readback', () => {
    // The day-aware formatter (formatSpokenPickup) lives in the
    // serve-window module; readbackText just inserts whatever
    // string is passed. Verify the integration shape: when the
    // caller is given a "tomorrow" string, the readback contains
    // "for pickup at 1:00 PM tomorrow" — caller hears unambiguous
    // confirmation. Bit live: caller said "1 PM" at 7 PM with no
    // day qualifier; agent had no way to clarify today vs tomorrow.
    const cart = { items: [buildCartItem(TEA, [], 1, null)] };
    const totals = computeTotals(cart, 'pickup', 0, 0);
    const text = readbackText(cart, 'pickup', totals, '1:00 PM tomorrow');
    expect(text).toContain('for pickup at 1:00 PM tomorrow');
  });

  it('drops "None" sauce from readback', () => {
    const NONE: ValidatedSelection = {
      modifier_group_id: 'sauce',
      modifier_option_id: 'none',
      group_name: 'Sauce drizzle',
      option_name: 'None',
      price_delta_cents: 0,
    };
    const cart = { items: [buildCartItem(ROLL, [NONE], 1, null)] };
    const totals = computeTotals(cart, 'pickup', 0, 0);
    expect(readbackText(cart, 'pickup', totals)).not.toContain('none');
  });

  describe('per-item notes (#251)', () => {
    // Surfaced on PR #250 staging Call 2 (the dual case from #249):
    // notes landed on the kitchen card + DB correctly but were dropped
    // from the spoken finalize readback, so the caller had no audible
    // confirmation that "sauce on the side" registered.

    it('appends the note after modifiers when both are present', () => {
      const cart = {
        items: [buildCartItem(ROLL, [RICE_BROWN], 1, 'sauce on the side')],
      };
      const totals = computeTotals(cart, 'pickup', 0, 0);
      const text = readbackText(cart, 'pickup', totals);
      expect(text).toContain('a California Roll with brown rice, sauce on the side');
    });

    it('appends the note when there are no modifiers', () => {
      const cart = { items: [buildCartItem(ROLL, [], 1, 'no wasabi')] };
      const totals = computeTotals(cart, 'pickup', 0, 0);
      const text = readbackText(cart, 'pickup', totals);
      expect(text).toContain('a California Roll, no wasabi');
    });

    it('omits the note clause when notes is null (unchanged shape)', () => {
      const cart = { items: [buildCartItem(ROLL, [RICE_BROWN], 1, null)] };
      const totals = computeTotals(cart, 'pickup', 0, 0);
      const text = readbackText(cart, 'pickup', totals);
      // No trailing comma + no extra clause — pre-#251 shape preserved.
      expect(text).toContain('a California Roll with brown rice for pickup');
    });

    it('omits the note clause when notes is whitespace-only', () => {
      const cart = { items: [buildCartItem(ROLL, [RICE_BROWN], 1, '   ')] };
      const totals = computeTotals(cart, 'pickup', 0, 0);
      const text = readbackText(cart, 'pickup', totals);
      expect(text).toContain('a California Roll with brown rice for pickup');
    });

    it('reads notes verbatim across multiple items', () => {
      const cart = {
        items: [
          buildCartItem(ROLL, [RICE_BROWN], 1, 'sauce on the side'),
          buildCartItem(TEA, [], 1, 'no ice'),
        ],
      };
      const totals = computeTotals(cart, 'pickup', 0, 0);
      const text = readbackText(cart, 'pickup', totals);
      expect(text).toContain('a California Roll with brown rice, sauce on the side');
      expect(text).toContain('a Green Tea, no ice');
    });
  });
});
