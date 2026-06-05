/**
 * Tests for the manual-reservation hours guard helper (#401). The rule
 * matches the server: the START must be within the day's open window;
 * a closed day or an unconfigured weekday rejects.
 */
import { describe, expect, it } from 'vitest';

import {
  checkReservationHours,
  formatHoursWindow,
  type OperatingHoursLite,
} from '../src/lib/reservation-hours';

// Mon–Sun 11:00–21:30, but Monday (1) closed, for branch coverage.
const HOURS: OperatingHoursLite[] = Array.from({ length: 7 }, (_, dow) => ({
  day_of_week: dow,
  open_time: '11:00:00',
  close_time: '21:30:00',
  is_closed: dow === 1,
}));

// 2026-06-09 is a Tuesday; 2026-06-08 is a Monday (closed in the fixture).
describe('checkReservationHours', () => {
  it('accepts a time inside the open window', () => {
    const r = checkReservationHours('2026-06-09T18:00', HOURS);
    expect(r.ok).toBe(true);
  });

  it('rejects a time before open', () => {
    const r = checkReservationHours('2026-06-09T09:30', HOURS);
    expect(r).toMatchObject({ ok: false, reason: 'outside_hours' });
  });

  it('rejects a time at/after close (close is exclusive)', () => {
    expect(checkReservationHours('2026-06-09T21:30', HOURS)).toMatchObject({
      ok: false,
      reason: 'outside_hours',
    });
    expect(checkReservationHours('2026-06-09T22:00', HOURS)).toMatchObject({
      ok: false,
      reason: 'outside_hours',
    });
  });

  it('rejects a closed day', () => {
    const r = checkReservationHours('2026-06-08T18:00', HOURS); // Monday
    expect(r).toMatchObject({ ok: false, reason: 'closed_day' });
  });

  it('rejects a weekday with no configured hours row', () => {
    const r = checkReservationHours('2026-06-09T18:00', [HOURS[3]!]); // only Wed configured
    expect(r).toMatchObject({ ok: false, reason: 'closed_day', row: null });
  });

  it('handles a cross-midnight window (open later than close)', () => {
    const lateNight: OperatingHoursLite[] = [
      { day_of_week: 2, open_time: '18:00', close_time: '02:00', is_closed: false },
    ];
    expect(checkReservationHours('2026-06-09T23:00', lateNight).ok).toBe(true); // before midnight
    expect(checkReservationHours('2026-06-09T01:00', lateNight).ok).toBe(true); // after midnight
    expect(checkReservationHours('2026-06-09T15:00', lateNight)).toMatchObject({
      ok: false,
      reason: 'outside_hours',
    });
  });

  it('rejects malformed input', () => {
    expect(checkReservationHours('not-a-date', HOURS)).toMatchObject({ ok: false });
    expect(checkReservationHours('2026-06-09', HOURS)).toMatchObject({ ok: false });
  });
});

describe('formatHoursWindow', () => {
  it('renders a 12-hour window label', () => {
    expect(
      formatHoursWindow({ day_of_week: 2, open_time: '11:00', close_time: '21:30', is_closed: false }),
    ).toBe('11 AM–9:30 PM');
  });

  it('renders noon and minute-precise bounds', () => {
    expect(
      formatHoursWindow({ day_of_week: 2, open_time: '12:00', close_time: '00:00', is_closed: false }),
    ).toBe('12 PM–12 AM');
  });
});
