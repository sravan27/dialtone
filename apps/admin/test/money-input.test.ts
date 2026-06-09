import { describe, expect, it } from 'vitest';

import { formatCentsForInput, parseUsdInputToCents } from '../src/lib/money-input';

describe('parseUsdInputToCents', () => {
  it('parses valid dollar strings into integer cents', () => {
    expect(parseUsdInputToCents('19.95')).toBe(1995);
    expect(parseUsdInputToCents('$1,234.56')).toBe(123456);
    expect(parseUsdInputToCents(' 12 ')).toBe(1200);
    expect(parseUsdInputToCents('0')).toBe(0);
  });

  it('rounds to nearest cent and avoids floating drift', () => {
    expect(parseUsdInputToCents('1.999')).toBe(200);
    expect(parseUsdInputToCents('0.1')).toBe(10);
    expect(parseUsdInputToCents('12.34')).toBe(1234);
  });

  it('supports signed values when allowNegative=true', () => {
    expect(parseUsdInputToCents('-1.25', { allowNegative: true })).toBe(-125);
    expect(parseUsdInputToCents('$-0.50', { allowNegative: true })).toBe(-50);
  });

  it('rejects negative values when allowNegative=false', () => {
    expect(parseUsdInputToCents('-1.25')).toBeNull();
  });

  it('returns null for empty and malformed input', () => {
    expect(parseUsdInputToCents('')).toBeNull();
    expect(parseUsdInputToCents('   ')).toBeNull();
    expect(parseUsdInputToCents('abc')).toBeNull();
    expect(parseUsdInputToCents('1.2.3')).toBeNull();
    expect(parseUsdInputToCents('$-')).toBeNull();
  });
});

describe('formatCentsForInput', () => {
  it('formats cents as fixed two-decimal input text', () => {
    expect(formatCentsForInput(1995)).toBe('19.95');
    expect(formatCentsForInput(0)).toBe('0.00');
    expect(formatCentsForInput(-125)).toBe('-1.25');
  });
});
