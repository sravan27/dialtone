import { describe, expect, it } from 'vitest';
import { formatCents, formatDate, formatDateTime } from '../src/lib/format';

describe('formatCents', () => {
  it('formats zero cents as $0.00', () => {
    expect(formatCents(0)).toBe('$0.00');
  });

  it('formats 100 cents as $1.00', () => {
    expect(formatCents(100)).toBe('$1.00');
  });

  it('formats 1250 cents as $12.50', () => {
    expect(formatCents(1250)).toBe('$12.50');
  });

  it('formats large amounts correctly', () => {
    expect(formatCents(100000)).toBe('$1,000.00');
  });

  it('formats negative cents (refunds / discounts)', () => {
    // Intl.NumberFormat uses a minus sign prefix for negative USD
    expect(formatCents(-500)).toContain('5.00');
  });
});

describe('formatDateTime', () => {
  it('returns a non-empty string for a valid ISO timestamp', () => {
    const result = formatDateTime('2026-04-18T17:30:00.000Z');
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
  });

  it('includes the year in the output', () => {
    const result = formatDateTime('2026-04-18T17:30:00.000Z');
    expect(result).toContain('2026');
  });
});

describe('formatDate', () => {
  it('returns a non-empty string for a valid ISO date', () => {
    const result = formatDate('2026-04-18T00:00:00.000Z');
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
  });

  it('includes the year in the output', () => {
    const result = formatDate('2026-12-25T00:00:00.000Z');
    expect(result).toContain('2026');
  });
});
