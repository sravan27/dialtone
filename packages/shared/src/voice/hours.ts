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

function wallClockIn(date: Date, timeZone: string): WallClockParts {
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
