import { describe, expect, it } from 'vitest';

import {
  TIP_PRESET_PERCENTS,
  formatCentsAsDollars,
  parseCustomTipDollars,
  tipCentsForPreset,
} from '../src/lib/tip';

describe('TIP_PRESET_PERCENTS', () => {
  it('exposes the standard 15/18/20 ramp', () => {
    expect(TIP_PRESET_PERCENTS['15']).toBe(15);
    expect(TIP_PRESET_PERCENTS['18']).toBe(18);
    expect(TIP_PRESET_PERCENTS['20']).toBe(20);
  });
});

describe('tipCentsForPreset', () => {
  it('computes 15% of $10.00 as 150 cents', () => {
    expect(tipCentsForPreset(1000, 15)).toBe(150);
  });

  it('rounds half-cents to the nearest cent (Math.round behavior)', () => {
    // 18% of $10.05 = 1.809 → 181 cents (rounds .5 up; .49 is Math.round)
    expect(tipCentsForPreset(1005, 18)).toBe(181);
  });

  it('returns 0 for a 0-cent subtotal', () => {
    expect(tipCentsForPreset(0, 18)).toBe(0);
  });

  it('returns 0 for a negative subtotal (defensive)', () => {
    expect(tipCentsForPreset(-100, 18)).toBe(0);
  });

  it('returns 0 for a negative percent', () => {
    expect(tipCentsForPreset(1000, -18)).toBe(0);
  });

  it('returns 0 for a NaN subtotal', () => {
    expect(tipCentsForPreset(Number.NaN, 18)).toBe(0);
  });

  it('handles fractional percents (e.g. 12.5%)', () => {
    expect(tipCentsForPreset(1000, 12.5)).toBe(125);
  });
});

describe('parseCustomTipDollars', () => {
  it('parses "3.50" → 350', () => {
    expect(parseCustomTipDollars('3.50')).toBe(350);
  });

  it('parses "3" → 300 (no fractional)', () => {
    expect(parseCustomTipDollars('3')).toBe(300);
  });

  it('parses ".50" → 50 (leading dot)', () => {
    expect(parseCustomTipDollars('.50')).toBe(50);
  });

  it('parses "3.5" → 350 (one fractional digit)', () => {
    expect(parseCustomTipDollars('3.5')).toBe(350);
  });

  it('parses "$3.50" → 350 (leading dollar sign)', () => {
    expect(parseCustomTipDollars('$3.50')).toBe(350);
  });

  it('trims surrounding whitespace', () => {
    expect(parseCustomTipDollars('  3.50  ')).toBe(350);
  });

  it('parses "0" → 0 (explicit zero, distinct from null)', () => {
    expect(parseCustomTipDollars('0')).toBe(0);
  });

  it('returns null for empty string', () => {
    expect(parseCustomTipDollars('')).toBeNull();
  });

  it('returns null for whitespace-only', () => {
    expect(parseCustomTipDollars('   ')).toBeNull();
  });

  it('returns null for non-numeric input', () => {
    expect(parseCustomTipDollars('abc')).toBeNull();
    expect(parseCustomTipDollars('3.50.25')).toBeNull();
  });

  it('returns null for negative input (no leading minus accepted)', () => {
    expect(parseCustomTipDollars('-5')).toBeNull();
  });

  it('clips fractional digits beyond 2 (silent truncation)', () => {
    // "3.555" → 3 dollars + 55 cents = 355 cents
    expect(parseCustomTipDollars('3.555')).toBe(355);
  });

  it('handles large amounts', () => {
    expect(parseCustomTipDollars('100')).toBe(10000);
    expect(parseCustomTipDollars('100.00')).toBe(10000);
  });
});

describe('formatCentsAsDollars', () => {
  it('formats whole-dollar amounts with .00 suffix', () => {
    expect(formatCentsAsDollars(1000)).toBe('$10.00');
  });

  it('pads single-digit cents to two digits', () => {
    expect(formatCentsAsDollars(105)).toBe('$1.05');
  });

  it('handles zero', () => {
    expect(formatCentsAsDollars(0)).toBe('$0.00');
  });

  it('handles sub-dollar amounts', () => {
    expect(formatCentsAsDollars(50)).toBe('$0.50');
  });

  it('renders negative cents with a leading minus', () => {
    expect(formatCentsAsDollars(-150)).toBe('-$1.50');
  });

  it('handles NaN defensively', () => {
    expect(formatCentsAsDollars(Number.NaN)).toBe('$0.00');
  });
});
