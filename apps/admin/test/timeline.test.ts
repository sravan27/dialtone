/**
 * Tests for the reservations-timeline math helpers (#401).
 *
 * The load-bearing property is timezone correctness: a reservation's
 * X-position is its minutes-into-day in the *restaurant's* zone, not the
 * viewer's. The cross-midnight-UTC case (10 PM Chicago = 3 AM next-day
 * UTC) is the one a naive `getHours()` would get wrong, so it's pinned.
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_AXIS_END_MIN,
  DEFAULT_AXIS_START_MIN,
  assignLanes,
  axisBounds,
  hourTicks,
  minutesIntoDay,
  timeToMinutes,
  tzDayKey,
} from '../src/lib/timeline';

describe('minutesIntoDay', () => {
  it('projects an instant into restaurant-local minutes-from-midnight', () => {
    // 2026-04-09T17:00Z → 12:00 in Chicago (CDT, UTC-5) → 720.
    expect(minutesIntoDay('2026-04-09T17:00:00Z', 'America/Chicago')).toBe(720);
  });

  it('uses the restaurant zone, not UTC, across the UTC day boundary', () => {
    // 2026-04-09T03:00Z is 10:00 PM on Apr 8 in Chicago → 22*60 = 1320.
    expect(minutesIntoDay('2026-04-09T03:00:00Z', 'America/Chicago')).toBe(1320);
  });
});

describe('tzDayKey', () => {
  it('buckets by the restaurant-local calendar day', () => {
    expect(tzDayKey('2026-04-09T17:00:00Z', 'America/Chicago')).toBe('2026-04-09');
  });

  it('assigns a late-night instant to the local day, not the UTC day', () => {
    // Still Apr 8 in Chicago though it is Apr 9 in UTC.
    expect(tzDayKey('2026-04-09T03:00:00Z', 'America/Chicago')).toBe('2026-04-08');
  });
});

describe('timeToMinutes', () => {
  it('parses HH:MM and HH:MM:SS', () => {
    expect(timeToMinutes('11:00')).toBe(660);
    expect(timeToMinutes('22:30:00')).toBe(1350);
  });

  it('returns null for blank or invalid input', () => {
    expect(timeToMinutes(null)).toBeNull();
    expect(timeToMinutes('')).toBeNull();
    expect(timeToMinutes('not-a-time')).toBeNull();
  });
});

describe('axisBounds', () => {
  it('falls back to the default window when hours are unknown', () => {
    expect(axisBounds(null, null, [])).toEqual({
      startMin: DEFAULT_AXIS_START_MIN,
      endMin: DEFAULT_AXIS_END_MIN,
    });
  });

  it('snaps operating hours down/up to whole hours', () => {
    // open 11:30, close 21:45 → floor 11:00, ceil 22:00.
    expect(axisBounds(690, 1305, [])).toEqual({ startMin: 660, endMin: 1320 });
  });

  it('expands to include a reservation before open or past close', () => {
    const bounds = axisBounds(720, 1320, [
      { startMin: 615, endMin: 705 }, // 10:15 brunch, before noon open
      { startMin: 1290, endMin: 1380 }, // runs to 23:00, past 22:00 close
    ]);
    expect(bounds.startMin).toBe(600); // 10:00
    expect(bounds.endMin).toBe(1380); // 23:00
  });

  it('falls back to the default end for a cross-midnight close', () => {
    // close (01:00 = 60) <= open (18:00 = 1080) → cross-midnight, not modeled.
    expect(axisBounds(1080, 60, [])).toEqual({
      startMin: 1080,
      endMin: DEFAULT_AXIS_END_MIN,
    });
  });
});

describe('assignLanes', () => {
  it('packs non-overlapping intervals into a single lane', () => {
    const { placements, laneCount } = assignLanes([
      { startMin: 600, endMin: 660 },
      { startMin: 660, endMin: 720 }, // touches but does not overlap
      { startMin: 720, endMin: 780 },
    ]);
    expect(laneCount).toBe(1);
    expect(placements.every((p) => p.lane === 0)).toBe(true);
  });

  it('stacks overlapping intervals into separate lanes', () => {
    const { laneCount } = assignLanes([
      { startMin: 600, endMin: 720 },
      { startMin: 660, endMin: 780 }, // overlaps the first
    ]);
    expect(laneCount).toBe(2);
  });

  it('reuses a lane once an earlier interval has ended', () => {
    const { placements, laneCount } = assignLanes([
      { startMin: 600, endMin: 720, id: 'a' },
      { startMin: 660, endMin: 780, id: 'b' }, // overlaps a → lane 1
      { startMin: 720, endMin: 840, id: 'c' }, // a is done → back to lane 0
    ]);
    expect(laneCount).toBe(2);
    const laneOf = (id: string) =>
      placements.find((p) => (p.item as { id: string }).id === id)?.lane;
    expect(laneOf('a')).toBe(0);
    expect(laneOf('b')).toBe(1);
    expect(laneOf('c')).toBe(0);
  });

  it('reports a single lane for an empty input', () => {
    expect(assignLanes([]).laneCount).toBe(1);
  });
});

describe('hourTicks', () => {
  it('lists inclusive whole-hour ticks across the axis', () => {
    expect(hourTicks(660, 780)).toEqual([660, 720, 780]);
  });

  it('snaps a non-hour start down to the hour', () => {
    expect(hourTicks(675, 780)).toEqual([660, 720, 780]);
  });
});
