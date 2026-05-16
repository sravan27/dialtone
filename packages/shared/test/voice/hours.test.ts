import { describe, expect, it } from 'vitest';

import {
  findNextOpening,
  formatCurrentDateInTz,
  formatHoursToday,
  isOpenNow,
  localDayOfWeek,
  type OperatingHourRow,
} from '../../src/voice/hours';

describe('formatHoursToday', () => {
  it('formats a standard day', () => {
    expect(
      formatHoursToday({
        day_of_week: 1,
        open_time: '11:00:00',
        close_time: '21:30:00',
        is_closed: false,
      }),
    ).toBe('open today 11am to 9:30pm');
  });
  it('renders "closed today" when is_closed', () => {
    expect(
      formatHoursToday({
        day_of_week: 0,
        open_time: '00:00',
        close_time: '00:00',
        is_closed: true,
      }),
    ).toBe('closed today');
  });
  it('renders "closed today" when row missing', () => {
    expect(formatHoursToday(null)).toBe('closed today');
  });
});

describe('isOpenNow — system-timezone fallback (no tz arg)', () => {
  const day = {
    day_of_week: 1,
    open_time: '11:00',
    close_time: '21:30',
    is_closed: false,
  } as const;

  it('true between open and close', () => {
    expect(isOpenNow(day, new Date('2026-04-19T15:00:00'))).toBe(true);
  });
  it('false before open', () => {
    expect(isOpenNow(day, new Date('2026-04-19T10:59:00'))).toBe(false);
  });
  it('false after close', () => {
    expect(isOpenNow(day, new Date('2026-04-19T22:00:00'))).toBe(false);
  });
  it('false on closed day', () => {
    expect(
      isOpenNow({ ...day, is_closed: true }, new Date('2026-04-19T12:00:00')),
    ).toBe(false);
  });
});

describe('isOpenNow — timezone-aware', () => {
  const day = {
    day_of_week: 0,
    open_time: '11:00',
    close_time: '21:30',
    is_closed: false,
  } as const;

  it('uses the restaurant tz, not the runtime tz', () => {
    // 23:00 Sunday Chicago (CDT) = 04:00 Monday UTC. A naive getHours()
    // on the runtime (UTC) would see 4 am and say "closed". The tz-aware
    // path sees 11 pm Sunday Chicago — still closed here (after 9:30),
    // but the earlier evening case below proves the tz lookup works.
    expect(isOpenNow(day, new Date('2026-04-20T04:00:00Z'), 'America/Chicago')).toBe(false);
  });

  it('is open at 8 pm Chicago even though UTC is already the next day', () => {
    // 20:00 Sunday Chicago (CDT, UTC-5) = 01:00 Monday UTC
    expect(isOpenNow(day, new Date('2026-04-20T01:00:00Z'), 'America/Chicago')).toBe(true);
  });

  it('is closed at 9 am Chicago even though UTC is afternoon', () => {
    // 09:00 Sunday Chicago = 14:00 Sunday UTC
    expect(isOpenNow(day, new Date('2026-04-19T14:00:00Z'), 'America/Chicago')).toBe(false);
  });
});

describe('localDayOfWeek', () => {
  it('returns 0 for Sunday Chicago when UTC is already Monday', () => {
    // 23:30 Sunday Chicago = 04:30 Monday UTC
    expect(localDayOfWeek(new Date('2026-04-20T04:30:00Z'), 'America/Chicago')).toBe(0);
  });

  it('returns 1 for Monday Chicago once local clock crosses midnight', () => {
    // 00:30 Monday Chicago = 05:30 Monday UTC
    expect(localDayOfWeek(new Date('2026-04-20T05:30:00Z'), 'America/Chicago')).toBe(1);
  });

  it('tracks the tz, not the UTC day', () => {
    // 22:00 Friday NYC (EDT, UTC-4) = 02:00 Saturday UTC
    expect(localDayOfWeek(new Date('2026-04-25T02:00:00Z'), 'America/New_York')).toBe(5);
  });
});

describe('formatCurrentDateInTz', () => {
  it('formats the local wall-clock date in the given tz', () => {
    // 23:30 Sunday April 19 Chicago = 04:30 Monday April 20 UTC
    expect(
      formatCurrentDateInTz(new Date('2026-04-20T04:30:00Z'), 'America/Chicago'),
    ).toBe('2026-04-19 (Sunday)');
  });

  it('respects DST transitions implicitly via IANA tz', () => {
    // March 10 2026 Central — DST transition happened March 8 2026 at 2am.
    // 09:00 March 10 Chicago (now CDT, UTC-5) = 14:00 UTC
    expect(
      formatCurrentDateInTz(new Date('2026-03-10T14:00:00Z'), 'America/Chicago'),
    ).toBe('2026-03-10 (Tuesday)');
  });

  it('produces a different date for different tz at the same UTC instant', () => {
    const instant = new Date('2026-04-19T04:00:00Z'); // 23:00 Sat in Chicago
    expect(formatCurrentDateInTz(instant, 'America/Chicago')).toBe('2026-04-18 (Saturday)');
    expect(formatCurrentDateInTz(instant, 'UTC')).toBe('2026-04-19 (Sunday)');
  });
});

describe('findNextOpening', () => {
  // Reference week: Sui's Sushi-shape hours (open 11:00 every day, close
  // 21:30 Sun-Thu / 22:30 Fri-Sat). All-week-open is the common case.
  const sevenDaysOpen: OperatingHourRow[] = Array.from({ length: 7 }, (_, dow) => ({
    day_of_week: dow,
    open_time: '11:00',
    close_time: dow === 5 || dow === 6 ? '22:30' : '21:30',
    is_closed: false,
  }));

  it('returns "today at 11am" when call lands at 9am Chicago and store opens at 11', () => {
    // 2026-04-19 is Sunday. 09:00 Chicago = 14:00 UTC.
    const now = new Date('2026-04-19T14:00:00Z');
    const result = findNextOpening(sevenDaysOpen, now, 'America/Chicago');
    expect(result).toEqual({ day_label: 'today', time_label: '11am' });
  });

  it('returns "tomorrow at 11am" when call lands at 10pm Chicago (already past today’s window)', () => {
    // Sunday 22:00 Chicago = 03:00 UTC Monday
    const now = new Date('2026-04-20T03:00:00Z');
    const result = findNextOpening(sevenDaysOpen, now, 'America/Chicago');
    expect(result).toEqual({ day_label: 'tomorrow', time_label: '11am' });
  });

  it('skips Mondays when restaurant is closed Mondays', () => {
    // Closed Monday (dow=1).
    const closedMondays: OperatingHourRow[] = sevenDaysOpen.map((row) =>
      row.day_of_week === 1 ? { ...row, is_closed: true } : row,
    );
    // Sunday 22:00 Chicago — today's window done, tomorrow (Monday)
    // closed, so next opening is Tuesday.
    const now = new Date('2026-04-20T03:00:00Z');
    const result = findNextOpening(closedMondays, now, 'America/Chicago');
    expect(result).toEqual({ day_label: 'Tuesday', time_label: '11am' });
  });

  it('returns weekday name when next opening is 2-6 days out', () => {
    // Closed Mon-Fri (rare — let's say weekend-only). Sunday 22:00 →
    // next opening is Saturday (6 days out).
    const weekendOnly: OperatingHourRow[] = sevenDaysOpen.map((row) =>
      row.day_of_week === 0 || row.day_of_week === 6
        ? row
        : { ...row, is_closed: true },
    );
    const now = new Date('2026-04-20T03:00:00Z'); // late Sunday Chicago
    const result = findNextOpening(weekendOnly, now, 'America/Chicago');
    expect(result).toEqual({ day_label: 'Saturday', time_label: '11am' });
  });

  it('prefixes "next" when the next opening is 7+ days out', () => {
    // Sunday-only restaurant. Late Sunday Chicago → next opening is
    // the FOLLOWING Sunday, 7 days out. Should read "next Sunday".
    const sundayOnly: OperatingHourRow[] = sevenDaysOpen.map((row) =>
      row.day_of_week === 0 ? row : { ...row, is_closed: true },
    );
    const now = new Date('2026-04-20T03:00:00Z'); // late Sunday Chicago
    const result = findNextOpening(sundayOnly, now, 'America/Chicago');
    expect(result).toEqual({ day_label: 'next Sunday', time_label: '11am' });
  });

  it('formats half-hour open times correctly', () => {
    const halfHour: OperatingHourRow[] = sevenDaysOpen.map((row) => ({
      ...row,
      open_time: '07:30',
    }));
    const now = new Date('2026-04-19T11:00:00Z'); // 6am Chicago — before 7:30 open
    const result = findNextOpening(halfHour, now, 'America/Chicago');
    expect(result).toEqual({ day_label: 'today', time_label: '7:30am' });
  });

  it('returns null when every day is closed (permanently closed restaurant)', () => {
    const allClosed: OperatingHourRow[] = sevenDaysOpen.map((row) => ({
      ...row,
      is_closed: true,
    }));
    const now = new Date('2026-04-19T14:00:00Z');
    expect(findNextOpening(allClosed, now, 'America/Chicago')).toBeNull();
  });

  it('returns null when hoursRows is empty', () => {
    expect(findNextOpening([], new Date('2026-04-19T14:00:00Z'), 'America/Chicago')).toBeNull();
  });
});
