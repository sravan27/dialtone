/**
 * Opening-hours formatting and timezone-aware "now" helpers.
 *
 * `Date.prototype.getHours()` / `getDay()` / `getMinutes()` read the JS
 * runtime's system timezone — which in Supabase Edge Functions (Deno)
 * is UTC. For hours/open-now logic that's a correctness bug: at 11 pm
 * Sunday in Chicago it's already 5 am Monday UTC, so a naive
 * `now.getDay()` fetches Monday's hours and `isOpenNow` compares UTC
 * hours against the restaurant's local open/close times.
 *
 * Helpers below take the restaurant's IANA timezone (e.g.
 * `"America/Chicago"`) and project the UTC instant into the
 * restaurant's wall clock via `Intl.DateTimeFormat`. The public API
 * accepts `timeZone` as optional for backwards compatibility with unit
 * tests that don't care about tz — but `buildPromptContext` must pass
 * it on every call in the Edge Function path.
 */

export interface OperatingHourRow {
  day_of_week: number; // 0=Sun .. 6=Sat
  open_time: string; // 'HH:MM:SS' or 'HH:MM'
  close_time: string;
  is_closed: boolean;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
};

function toTwelveHour(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number.parseInt(hStr!, 10);
  const m = Number.parseInt(mStr!, 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const suffix = h >= 12 ? 'pm' : 'am';
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${twelve}${suffix}` : `${twelve}:${String(m).padStart(2, '0')}${suffix}`;
}

export function formatHoursToday(row: OperatingHourRow | null): string {
  if (!row || row.is_closed) return 'closed today';
  return `open today ${toTwelveHour(row.open_time)} to ${toTwelveHour(row.close_time)}`;
}

/**
 * Wall-clock parts in a specific IANA timezone. `Intl.DateTimeFormat`
 * is the only way to do this correctly without a dedicated tz library
 * — JS `Date` has no "get hour in zone X" method.
 */
interface WallClockParts {
  year: string;
  month: string;
  day: string;
  weekday: string;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

export function wallClockIn(date: Date, timeZone: string): WallClockParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';

  const weekday = pick('weekday');
  const hourRaw = Number.parseInt(pick('hour'), 10);
  // `h23` should already give 0–23, but some platforms still emit "24"
  // at midnight — normalize defensively.
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const minute = Number.parseInt(pick('minute'), 10);
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    weekday,
    hour,
    minute,
    dayOfWeek: WEEKDAY_INDEX[weekday] ?? 0,
  };
}

/**
 * `true` when `now` falls within the row's open window. When
 * `timeZone` is provided, the comparison uses the restaurant's local
 * wall clock — otherwise falls back to the JS runtime's system tz
 * (mainly useful for unit tests).
 */
export function isOpenNow(
  row: OperatingHourRow | null,
  now: Date,
  timeZone?: string,
): boolean {
  if (!row || row.is_closed) return false;
  const [oh, om] = row.open_time.split(':').map(Number);
  const [ch, cm] = row.close_time.split(':').map(Number);

  const minutesNow = timeZone
    ? wallClockIn(now, timeZone).hour * 60 + wallClockIn(now, timeZone).minute
    : now.getHours() * 60 + now.getMinutes();

  const openM = (oh ?? 0) * 60 + (om ?? 0);
  const closeM = (ch ?? 0) * 60 + (cm ?? 0);
  if (closeM <= openM) {
    // Crosses midnight. Treat as open from open_time through end-of-day;
    // the next day's row covers 00:00 → close_time.
    return minutesNow >= openM || minutesNow < closeM;
  }
  return minutesNow >= openM && minutesNow < closeM;
}

/** 0=Sun..6=Sat in the given IANA timezone. */
export function localDayOfWeek(now: Date, timeZone: string): number {
  return wallClockIn(now, timeZone).dayOfWeek;
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface NextOpening {
  /** Spoken-friendly day label: "today", "tomorrow", or weekday name. */
  day_label: string;
  /** Spoken-friendly opening time in 12-hour: "11am" or "5:30pm". */
  time_label: string;
}

/**
 * Find the next time the restaurant will be open, given all 7 weekly
 * hours rows (one per day_of_week) and the current instant.
 *
 * Returns:
 * - "today at 5pm" — restaurant has hours later today and we're before
 *   open_time on a non-closed day
 * - "tomorrow at 11am" — next opening is the following day
 * - "Wednesday at 11am" — 2-6 days out, named weekday
 * - "next Sunday at 11am" — 7+ days out (rare; means restaurant is
 *   closed for nearly a week — we still want to give the caller an
 *   actual answer rather than handwave)
 * - null — every day in `hoursRows` has `is_closed=true` (rare,
 *   permanently-closed restaurant). Caller falls back to a generic
 *   "we'll be back soon" line.
 *
 * Walks forward from `now`'s local day, day by day, looking for the
 * earliest open window we haven't yet passed. Today counts only if
 * `now` is before today's `open_time` — once we're past it the day is
 * "in the past" for next-opening purposes (the agent has already
 * decided the store is closed at `now`, so today's window is either
 * over or we're inside a closing-already-happened state).
 */
export function findNextOpening(
  hoursRows: readonly OperatingHourRow[],
  now: Date,
  timeZone: string,
): NextOpening | null {
  if (hoursRows.length === 0) return null;
  const byDow = new Map<number, OperatingHourRow>();
  for (const row of hoursRows) byDow.set(row.day_of_week, row);

  const wall = wallClockIn(now, timeZone);
  const todayDow = wall.dayOfWeek;
  const minutesNow = wall.hour * 60 + wall.minute;

  for (let offset = 0; offset < 14; offset++) {
    const dow = (todayDow + offset) % 7;
    const row = byDow.get(dow);
    if (!row || row.is_closed) continue;

    const [oh, om] = row.open_time.split(':').map((s) => Number.parseInt(s, 10));
    const openMinutes = (oh ?? 0) * 60 + (om ?? 0);

    // For offset=0 (today), the open time must still be in the future.
    // Any other offset means a future day, so the open time always
    // qualifies. The caller has already established we're closed *now*,
    // so an open_time in the past on day-zero means today's window is
    // already done.
    if (offset === 0 && openMinutes <= minutesNow) continue;

    return {
      day_label: dayLabel(offset, dow),
      time_label: toTwelveHour(row.open_time),
    };
  }

  return null;
}

function dayLabel(offset: number, dow: number): string {
  if (offset === 0) return 'today';
  if (offset === 1) return 'tomorrow';
  if (offset >= 2 && offset <= 6) return DAY_NAMES[dow]!;
  // 7+ days out — clarify with "next" so the caller doesn't think we
  // mean THIS Sunday in a 6-day-from-now sense.
  return `next ${DAY_NAMES[dow]}`;
}

/**
 * "2026-04-19 (Sunday)" in the given IANA timezone. Used as the
 * `current_date` substitution in the Vapi prompt; the agent reads this
 * when parsing caller phrases like "tonight" or "this Friday", so it
 * MUST reflect the restaurant's wall clock rather than UTC.
 */
export function formatCurrentDateInTz(now: Date, timeZone: string): string {
  const parts = wallClockIn(now, timeZone);
  return `${parts.year}-${parts.month}-${parts.day} (${parts.weekday})`;
}
