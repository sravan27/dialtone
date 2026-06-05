/**
 * Pure time-math helpers for the reservations timeline view (#401).
 *
 * The timeline plots dining tables on the Y-axis and time-of-day on the
 * X-axis. All wall-clock math runs in the restaurant's IANA timezone —
 * `Date.prototype.getHours()` reads the viewer's system zone, which would
 * mis-place every block for an operator looking at a restaurant in another
 * timezone. We project instants through `voice.wallClockIn` (the same
 * helper the voice/hours code uses) so the axis is correct everywhere.
 */

import { voice } from '@dialtone/shared';

const HOUR = 60;

/** Default axis window (11:00–22:00) when operating hours are unknown. */
export const DEFAULT_AXIS_START_MIN = 11 * 60;
export const DEFAULT_AXIS_END_MIN = 22 * 60;

const floorToHour = (min: number): number => Math.floor(min / HOUR) * HOUR;
const ceilToHour = (min: number): number => Math.ceil(min / HOUR) * HOUR;

/**
 * Minutes from local midnight (0..1439) for an ISO instant, in `tz`.
 * e.g. a reservation at 7:30 PM restaurant-local returns 1170.
 */
export function minutesIntoDay(iso: string, tz: string): number {
  const { hour, minute } = voice.wallClockIn(new Date(iso), tz);
  return hour * HOUR + minute;
}

/**
 * Calendar-day key ('YYYY-MM-DD') for an ISO instant, in `tz`.
 * Two reservations share a key iff they fall on the same restaurant-local
 * day — used to bucket the single-day timeline.
 */
export function tzDayKey(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
}

/**
 * Parses an operating-hours 'HH:MM' / 'HH:MM:SS' string to minutes from
 * midnight. Returns null for blank or unparseable input.
 */
export function timeToMinutes(time: string | null | undefined): number | null {
  if (!time) return null;
  const [h, m] = time.split(':').map((x) => Number.parseInt(x, 10));
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * HOUR + m;
}

export interface Interval {
  startMin: number;
  endMin: number;
}

/**
 * Computes the visible axis window for a day. Starts from the operating
 * hours when known, then expands (and snaps to whole hours) to guarantee
 * every reservation block is inside the window — a booking before open or
 * running past close still renders rather than being clipped to nothing.
 */
export function axisBounds(
  openMin: number | null,
  closeMin: number | null,
  spans: Interval[],
): { startMin: number; endMin: number } {
  let start = openMin ?? DEFAULT_AXIS_START_MIN;
  // A close at/under open implies a cross-midnight window we don't model
  // on a single-day axis — fall back to the default end in that case.
  let end =
    closeMin != null && closeMin > (openMin ?? 0) ? closeMin : DEFAULT_AXIS_END_MIN;

  for (const s of spans) {
    if (s.startMin < start) start = s.startMin;
    if (s.endMin > end) end = s.endMin;
  }

  start = floorToHour(Math.max(0, start));
  end = ceilToHour(end);
  if (end <= start) end = start + HOUR;
  return { startMin: start, endMin: end };
}

/**
 * Greedy interval-partition: packs overlapping intervals into the fewest
 * horizontal lanes so two reservations on the same table that overlap in
 * time stack vertically instead of rendering on top of each other.
 *
 * Stable: ties (same start) resolve by end, then original input order.
 * Returns each item with its assigned lane plus the total lane count.
 */
export function assignLanes<T extends Interval>(
  items: T[],
): { placements: { item: T; lane: number }[]; laneCount: number } {
  const ordered = items
    .map((item, i) => ({ item, i }))
    .sort(
      (a, b) =>
        a.item.startMin - b.item.startMin ||
        a.item.endMin - b.item.endMin ||
        a.i - b.i,
    );

  const laneEnds: number[] = [];
  const placements: { item: T; lane: number }[] = [];
  for (const { item } of ordered) {
    let lane = laneEnds.findIndex((end) => end <= item.startMin);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(item.endMin);
    } else {
      laneEnds[lane] = item.endMin;
    }
    placements.push({ item, lane });
  }
  return { placements, laneCount: Math.max(1, laneEnds.length) };
}

/**
 * Whole-hour tick marks (in minutes from midnight) spanning the axis,
 * inclusive of both ends — drives the hour gridlines and column labels.
 */
export function hourTicks(startMin: number, endMin: number): number[] {
  const ticks: number[] = [];
  for (let m = floorToHour(startMin); m <= endMin; m += HOUR) {
    ticks.push(m);
  }
  return ticks;
}
