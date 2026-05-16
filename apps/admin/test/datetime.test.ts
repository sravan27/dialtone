/**
 * Tests for `localDateTimeToRestaurantIso` — the helper that converts
 * an HTML5 datetime-local string into an ISO 8601 string with the
 * restaurant's timezone offset attached. The original implementation
 * inverted the offset sign (#220), so 6:12 PM Chicago became
 * `+05:00` instead of `-05:00` and the server treated future times as
 * already passed. These tests pin the sign for the two common cases
 * (west-of-UTC + east-of-UTC) plus UTC itself.
 */
import { describe, expect, it } from 'vitest';

import { localDateTimeToRestaurantIso } from '../src/lib/datetime';

describe('localDateTimeToRestaurantIso', () => {
  it('emits a negative offset for west-of-UTC zones (America/Chicago in CDT)', () => {
    // May 16 2026 is firmly inside CDT (UTC-5).
    expect(localDateTimeToRestaurantIso('2026-05-16T18:12', 'America/Chicago')).toBe(
      '2026-05-16T18:12:00-05:00',
    );
  });

  it('emits a negative offset for west-of-UTC zones (America/New_York in EDT)', () => {
    expect(localDateTimeToRestaurantIso('2026-05-16T18:12', 'America/New_York')).toBe(
      '2026-05-16T18:12:00-04:00',
    );
  });

  it('emits a positive offset for east-of-UTC zones (Asia/Tokyo)', () => {
    // Japan is fixed +09:00 year-round, no DST.
    expect(localDateTimeToRestaurantIso('2026-05-16T18:12', 'Asia/Tokyo')).toBe(
      '2026-05-16T18:12:00+09:00',
    );
  });

  it('emits +00:00 for UTC itself', () => {
    expect(localDateTimeToRestaurantIso('2026-05-16T18:12', 'UTC')).toBe(
      '2026-05-16T18:12:00+00:00',
    );
  });

  it('handles winter / standard-time offset for Chicago (CST = UTC-6)', () => {
    // January is firmly inside CST (UTC-6).
    expect(localDateTimeToRestaurantIso('2026-01-15T08:30', 'America/Chicago')).toBe(
      '2026-01-15T08:30:00-06:00',
    );
  });

  it('pads seconds when the input is HH:MM (no seconds)', () => {
    expect(localDateTimeToRestaurantIso('2026-05-16T09:05', 'America/Chicago')).toBe(
      '2026-05-16T09:05:00-05:00',
    );
  });

  it('preserves seconds when the input is HH:MM:SS', () => {
    expect(localDateTimeToRestaurantIso('2026-05-16T09:05:30', 'America/Chicago')).toBe(
      '2026-05-16T09:05:30-05:00',
    );
  });

  it('parses to a Date that round-trips through Date.parse correctly', () => {
    // The whole point of the helper is to produce an ISO that the
    // server can Date.parse → ms unambiguously. 6:12 PM Chicago on
    // 2026-05-16 is 23:12 UTC.
    const iso = localDateTimeToRestaurantIso('2026-05-16T18:12', 'America/Chicago');
    const ms = Date.parse(iso);
    expect(new Date(ms).toISOString()).toBe('2026-05-16T23:12:00.000Z');
  });
});
