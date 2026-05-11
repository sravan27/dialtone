import { describe, expect, it } from 'vitest';
import {
  dayGroupLabel,
  formatCents,
  formatDate,
  formatDateTime,
  formatDateTimeInTz,
  formatPhoneE164,
  formatTimeInTz,
} from '../src/lib/format';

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

describe('formatDateTimeInTz', () => {
  it('renders the same instant differently in different timezones', () => {
    const iso = '2026-05-08T03:30:00.000Z';
    const ny = formatDateTimeInTz(iso, 'America/New_York');
    const tokyo = formatDateTimeInTz(iso, 'Asia/Tokyo');
    expect(ny).not.toBe(tokyo);
  });

  it('formats a Chicago timestamp with year', () => {
    const result = formatDateTimeInTz('2026-05-08T20:00:00.000Z', 'America/Chicago');
    expect(result).toContain('2026');
  });
});

describe('formatTimeInTz', () => {
  it('returns hour:minute in the given timezone', () => {
    // 03:30 UTC -> 22:30 previous day in Chicago (CDT, UTC-5 in May)
    const result = formatTimeInTz('2026-05-08T03:30:00.000Z', 'America/Chicago');
    expect(result).toMatch(/\d{1,2}:\d{2}\s?(AM|PM)/i);
  });
});

describe('formatPhoneE164', () => {
  it('formats a US E.164 number as +1 (XXX) XXX-XXXX', () => {
    expect(formatPhoneE164('+19015551234')).toBe('+1 (901) 555-1234');
  });

  it('returns the input unchanged for non-US numbers', () => {
    expect(formatPhoneE164('+447911123456')).toBe('+447911123456');
  });

  it('returns the input unchanged for malformed input', () => {
    expect(formatPhoneE164('19015551234')).toBe('19015551234');
    expect(formatPhoneE164('not a phone')).toBe('not a phone');
  });

  it('returns empty string for null or undefined', () => {
    expect(formatPhoneE164(null)).toBe('');
    expect(formatPhoneE164(undefined)).toBe('');
    expect(formatPhoneE164('')).toBe('');
  });
});

describe('dayGroupLabel', () => {
  it('returns "Today" for the current day in tz', () => {
    const now = new Date().toISOString();
    expect(dayGroupLabel(now, 'America/Chicago')).toBe('Today');
  });

  it('returns "Tomorrow" for tomorrow in tz', () => {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    expect(dayGroupLabel(tomorrow, 'America/Chicago')).toBe('Tomorrow');
  });

  it('returns weekday + date for further dates', () => {
    const future = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString();
    const label = dayGroupLabel(future, 'America/Chicago');
    expect(label).not.toBe('Today');
    expect(label).not.toBe('Tomorrow');
    expect(label.length).toBeGreaterThan(3);
  });
});
