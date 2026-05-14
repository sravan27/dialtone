import { describe, expect, it } from 'vitest';
import type { ManualOrderModifierValues } from '../src/lib/schemas';
import {
  addOrMergeLine,
  bumpQuantity,
  computeLineKey,
  decrementOrRemove,
  type LineItem,
} from '../src/pages/orders/manual-order-items';

const ITEM_ID = 'a1b2c3d4-e5f6-4789-8abc-def012345678';
const ROLL = {
  menu_item_id: ITEM_ID,
  name: 'California Roll',
  base_price_cents: 900,
  is_alcohol: false,
};

const SAPPORO = {
  menu_item_id: 'beer-id-uuid-fixed-for-tests-here-789',
  name: 'Sapporo',
  base_price_cents: 599,
  is_alcohol: true,
};

const brownRice: ManualOrderModifierValues = {
  modifier_option_id: 'opt-brown-rice',
  modifier_group_id: 'grp-rice',
  group_name: 'Rice',
  option_name: 'Brown rice',
  price_delta_cents: 50,
};

const whiteRice: ManualOrderModifierValues = {
  ...brownRice,
  modifier_option_id: 'opt-white-rice',
  option_name: 'White rice',
  price_delta_cents: 0,
};

const noWasabi: ManualOrderModifierValues = {
  modifier_option_id: 'opt-no-wasabi',
  modifier_group_id: 'grp-extras',
  group_name: 'Extras',
  option_name: 'No wasabi',
  price_delta_cents: 0,
};

describe('computeLineKey', () => {
  it('is order-independent over modifier_option_ids', () => {
    expect(computeLineKey(ITEM_ID, ['a', 'b'], undefined)).toBe(
      computeLineKey(ITEM_ID, ['b', 'a'], undefined),
    );
  });

  it('treats undefined and empty-string notes as equivalent', () => {
    expect(computeLineKey(ITEM_ID, [], undefined)).toBe(
      computeLineKey(ITEM_ID, [], ''),
    );
  });

  it('trims notes before keying so trailing whitespace doesn\'t fork lines', () => {
    expect(computeLineKey(ITEM_ID, [], 'extra spicy')).toBe(
      computeLineKey(ITEM_ID, [], '  extra spicy  '),
    );
  });

  it('differentiates by notes', () => {
    expect(computeLineKey(ITEM_ID, [], 'sauce on side')).not.toBe(
      computeLineKey(ITEM_ID, [], 'no pickles'),
    );
  });

  it('differentiates by modifier_option_ids', () => {
    expect(computeLineKey(ITEM_ID, ['a'], undefined)).not.toBe(
      computeLineKey(ITEM_ID, ['b'], undefined),
    );
  });
});

describe('addOrMergeLine', () => {
  it('merges same item + same modifiers + same notes into one line (quantity bumps)', () => {
    const first = addOrMergeLine([], { ...ROLL, modifiers: [brownRice], notes: 'sauce on side' });
    const second = addOrMergeLine(first, { ...ROLL, modifiers: [brownRice], notes: 'sauce on side' });
    expect(second).toHaveLength(1);
    expect(second[0]?.quantity).toBe(2);
    expect(second[0]?.line_total_cents).toBe(2 * (900 + 50));
  });

  it('keeps different modifier sets as separate lines', () => {
    let cart: LineItem[] = [];
    cart = addOrMergeLine(cart, { ...ROLL, modifiers: [brownRice] });
    cart = addOrMergeLine(cart, { ...ROLL, modifiers: [whiteRice] });
    expect(cart).toHaveLength(2);
    expect(cart.map((l) => l.line_total_cents).sort()).toEqual([900, 950]);
  });

  it('keeps same modifiers but different notes as separate lines', () => {
    let cart: LineItem[] = [];
    cart = addOrMergeLine(cart, { ...ROLL, modifiers: [brownRice], notes: 'sauce on side' });
    cart = addOrMergeLine(cart, { ...ROLL, modifiers: [brownRice], notes: 'no pickles' });
    expect(cart).toHaveLength(2);
    expect(cart.every((l) => l.quantity === 1)).toBe(true);
  });

  it('is insensitive to modifier order when merging', () => {
    let cart: LineItem[] = [];
    cart = addOrMergeLine(cart, { ...ROLL, modifiers: [brownRice, noWasabi] });
    cart = addOrMergeLine(cart, { ...ROLL, modifiers: [noWasabi, brownRice] });
    expect(cart).toHaveLength(1);
    expect(cart[0]?.quantity).toBe(2);
  });

  it('drops empty-whitespace notes from the persisted line', () => {
    const cart = addOrMergeLine([], { ...ROLL, modifiers: [], notes: '   ' });
    expect(cart[0]?.notes).toBeUndefined();
  });

  it('preserves trimmed notes on the persisted line', () => {
    const cart = addOrMergeLine([], { ...ROLL, modifiers: [], notes: '  sauce on side  ' });
    expect(cart[0]?.notes).toBe('sauce on side');
  });

  it('handles negative modifier deltas (size-down)', () => {
    const sizeDown: ManualOrderModifierValues = {
      modifier_option_id: 'opt-small',
      modifier_group_id: 'grp-size',
      group_name: 'Size',
      option_name: 'Small',
      price_delta_cents: -100,
    };
    const cart = addOrMergeLine([], { ...ROLL, modifiers: [sizeDown] });
    expect(cart[0]?.line_total_cents).toBe(800);
  });

  it('snapshots is_alcohol from the config onto the resulting line item', () => {
    let cart: LineItem[] = [];
    cart = addOrMergeLine(cart, { ...ROLL, modifiers: [] });
    cart = addOrMergeLine(cart, { ...SAPPORO, modifiers: [] });
    expect(cart).toHaveLength(2);
    expect(cart.find((l) => l.name === 'California Roll')?.is_alcohol).toBe(false);
    expect(cart.find((l) => l.name === 'Sapporo')?.is_alcohol).toBe(true);
  });
});

describe('bumpQuantity', () => {
  it('increments the matching line and recomputes line_total_cents', () => {
    const initial = addOrMergeLine([], { ...ROLL, modifiers: [brownRice] });
    const next = bumpQuantity(initial, initial[0]!.line_key);
    expect(next[0]?.quantity).toBe(2);
    expect(next[0]?.line_total_cents).toBe(2 * 950);
  });

  it('is a no-op when line_key does not match', () => {
    const initial = addOrMergeLine([], { ...ROLL, modifiers: [] });
    const next = bumpQuantity(initial, 'nonexistent');
    expect(next).toEqual(initial);
  });
});

describe('decrementOrRemove', () => {
  it('decrements when quantity > 1', () => {
    let cart = addOrMergeLine([], { ...ROLL, modifiers: [] });
    cart = bumpQuantity(cart, cart[0]!.line_key);
    expect(cart[0]?.quantity).toBe(2);
    cart = decrementOrRemove(cart, cart[0]!.line_key);
    expect(cart[0]?.quantity).toBe(1);
  });

  it('removes the line when quantity is 1', () => {
    const cart = addOrMergeLine([], { ...ROLL, modifiers: [] });
    const next = decrementOrRemove(cart, cart[0]!.line_key);
    expect(next).toHaveLength(0);
  });

  it('is a no-op when line_key does not match', () => {
    const cart = addOrMergeLine([], { ...ROLL, modifiers: [] });
    const next = decrementOrRemove(cart, 'nonexistent');
    expect(next).toEqual(cart);
  });
});
