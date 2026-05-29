import { describe, expect, it } from 'vitest';

import {
  MAX_TAX_BPS,
  bpsToPercentString,
  centsToDollars,
  dollarsToCents,
  isValidRadius,
  isValidTaxBps,
  percentToBps,
} from '../src/lib/operations';

describe('dollarsToCents', () => {
  it('parses valid dollar amounts to integer cents', () => {
    expect(dollarsToCents('5')).toBe(500);
    expect(dollarsToCents('5.99')).toBe(599);
    expect(dollarsToCents('0')).toBe(0);
    expect(dollarsToCents(' 12.50 ')).toBe(1250);
  });

  it('rounds to the nearest cent (no IEEE drift leaking through)', () => {
    expect(dollarsToCents('0.1')).toBe(10);
    expect(dollarsToCents('12.34')).toBe(1234);
    expect(dollarsToCents('1.999')).toBe(200);
  });

  it('returns null for empty / negative / non-numeric input', () => {
    expect(dollarsToCents('')).toBeNull();
    expect(dollarsToCents('  ')).toBeNull();
    expect(dollarsToCents('-3')).toBeNull();
    expect(dollarsToCents('abc')).toBeNull();
  });
});

describe('centsToDollars', () => {
  it('renders integer cents as a 2-decimal dollar string', () => {
    expect(centsToDollars(599)).toBe('5.99');
    expect(centsToDollars(0)).toBe('0.00');
    expect(centsToDollars(1000)).toBe('10.00');
  });
});

describe('percentToBps / bpsToPercentString', () => {
  it('converts a percent string to basis points', () => {
    expect(percentToBps('8.25')).toBe(825);
    expect(percentToBps('0')).toBe(0);
    expect(percentToBps('10')).toBe(1000);
  });

  it('returns null for empty / non-numeric input', () => {
    expect(percentToBps('')).toBeNull();
    expect(percentToBps('x')).toBeNull();
  });

  it('round-trips bps back to a percent string', () => {
    expect(bpsToPercentString(825)).toBe('8.25');
    expect(bpsToPercentString(0)).toBe('0');
    expect(bpsToPercentString(1000)).toBe('10');
  });
});

describe('isValidTaxBps', () => {
  it('accepts 0 through the 1500 bps (15%) cap', () => {
    expect(isValidTaxBps(0)).toBe(true);
    expect(isValidTaxBps(825)).toBe(true);
    expect(isValidTaxBps(MAX_TAX_BPS)).toBe(true);
  });

  it('rejects null, negative, and above-cap values', () => {
    expect(isValidTaxBps(null)).toBe(false);
    expect(isValidTaxBps(-1)).toBe(false);
    expect(isValidTaxBps(MAX_TAX_BPS + 1)).toBe(false);
  });
});

describe('isValidRadius', () => {
  it('accepts whole miles in [1, 25]', () => {
    expect(isValidRadius('1')).toBe(true);
    expect(isValidRadius('5')).toBe(true);
    expect(isValidRadius('25')).toBe(true);
  });

  it('rejects empty, zero, fractional, and over-range', () => {
    expect(isValidRadius('')).toBe(false);
    expect(isValidRadius('0')).toBe(false);
    expect(isValidRadius('2.5')).toBe(false);
    expect(isValidRadius('26')).toBe(false);
  });
});
