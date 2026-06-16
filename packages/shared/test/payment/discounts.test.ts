import { describe, expect, it } from 'vitest';

import {
  computeDiscountCents,
  computeOrderTotals,
  normalizeDiscount,
} from '../../src/payment/discounts';

describe('order-level discounts', () => {
  it('normalizes no discount to zero fields', () => {
    expect(normalizeDiscount(undefined, 2298)).toEqual({
      discount_type: 'none',
      discount_bps: 0,
      discount_cents: 0,
      discount_note: null,
      discounted_subtotal_cents: 2298,
    });
  });

  it('computes rounded integer cents from basis points', () => {
    expect(computeDiscountCents(999, 1000)).toBe(100);
    expect(computeDiscountCents(101, 500)).toBe(5);
  });

  it('taxes the post-discount food base', () => {
    const totals = computeOrderTotals({
      subtotal_cents: 2298,
      tax_rate_bps: 875,
      delivery_fee_cents: 399,
      discount: { discount_type: 'senior', discount_bps: 1000 },
    });

    expect(totals.discount_cents).toBe(230);
    expect(totals.discounted_subtotal_cents).toBe(2068);
    expect(totals.tax_cents).toBe(181);
    expect(totals.total_cents).toBe(2068 + 181 + 399);
  });

  it('requires a note for custom discounts', () => {
    expect(() =>
      computeOrderTotals({
        subtotal_cents: 1000,
        tax_rate_bps: 0,
        discount: { discount_type: 'custom', discount_bps: 1500 },
      }),
    ).toThrow(/discount_note/);
  });
});
