import { describe, expect, it } from 'vitest';

import {
  computeManualOrderPreviewTotals,
  discountBpsToPercentLabel,
  discountLineLabel,
  discountPercentToBps,
} from '../src/lib/discounts';

describe('manual order discount helpers', () => {
  it('converts percent values to integer basis points', () => {
    expect(discountPercentToBps(10)).toBe(1000);
    expect(discountPercentToBps(12.5)).toBe(1250);
    expect(discountPercentToBps(Number.NaN)).toBe(0);
  });

  it('formats discount labels for totals rows', () => {
    expect(discountBpsToPercentLabel(1000)).toBe('10%');
    expect(discountBpsToPercentLabel(1250)).toBe('12.50%');
    expect(discountLineLabel('senior', 1000)).toBe('Senior 10%');
    expect(discountLineLabel('custom', 1250)).toBe('Custom 12.50%');
  });

  it('recomputes tax on the post-discount subtotal', () => {
    const totals = computeManualOrderPreviewTotals({
      subtotal_cents: 999,
      tax_rate_bps: 1025,
      discount: { discount_type: 'senior', discount_percent: 10 },
    });

    expect(totals.discount_bps).toBe(1000);
    expect(totals.discount_cents).toBe(100);
    expect(totals.discounted_subtotal_cents).toBe(899);
    expect(totals.tax_cents).toBe(92);
    expect(totals.total_cents).toBe(991);
  });
});
