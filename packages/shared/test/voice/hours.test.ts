import { describe, expect, it } from 'vitest';

import { formatHoursToday, isOpenNow } from '../../src/voice/hours';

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

describe('isOpenNow', () => {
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
