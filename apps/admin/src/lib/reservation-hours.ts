/**
 * Client-side operating-hours check for the manual-reservation form (#401).
 *
 * Mirrors the server guard in `check_reservation_availability` (migration
 * 0046): a reservation's START must fall within the day's open window.
 * This is a proactive UX rail — the server is the source of truth and
 * rejects out-of-hours bookings regardless — so the form can warn before
 * the operator submits.
 */

/**
 * Parses an operating-hours 'HH:MM' / 'HH:MM:SS' string to minutes from
 * midnight. Returns null for blank or unparseable input.
 */
function timeToMinutes(time: string | null | undefined): number | null {
  if (!time) return null;
  const [h, m] = time.split(':').map((x) => Number.parseInt(x, 10));
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

export interface OperatingHoursLite {
  day_of_week: number; // 0=Sun .. 6=Sat
  open_time: string;
  close_time: string;
  is_closed: boolean;
}

export type HoursCheck =
  | { ok: true; row: OperatingHoursLite }
  | { ok: false; reason: 'closed_day' | 'outside_hours'; row: OperatingHoursLite | null };

/**
 * Validates an HTML `datetime-local` string ('YYYY-MM-DDTHH:MM') against
 * the restaurant's weekly hours. The value is already restaurant-local
 * wall-clock, so we read the weekday/time off it directly — the weekday
 * of a fixed calendar date is timezone-independent.
 */
export function checkReservationHours(
  localDateTime: string,
  hours: OperatingHoursLite[],
): HoursCheck {
  const [datePart, timePart] = localDateTime.split('T');
  if (!datePart || !timePart) {
    return { ok: false, reason: 'outside_hours', row: null };
  }

  const [y, m, d] = datePart.split('-').map(Number);
  if (!y || !m || !d) {
    return { ok: false, reason: 'outside_hours', row: null };
  }
  const dow = new Date(y, m - 1, d).getDay();

  const row = hours.find((h) => h.day_of_week === dow) ?? null;
  if (!row || row.is_closed) {
    return { ok: false, reason: 'closed_day', row };
  }

  const mins = timeToMinutes(timePart);
  const open = timeToMinutes(row.open_time);
  const close = timeToMinutes(row.close_time);
  if (mins == null || open == null || close == null) {
    return { ok: false, reason: 'outside_hours', row };
  }

  const within = close > open ? mins >= open && mins < close : mins >= open || mins < close;
  return within ? { ok: true, row } : { ok: false, reason: 'outside_hours', row };
}

/** "11:00 AM–9:30 PM" label for an hours row (for the warning copy). */
export function formatHoursWindow(row: OperatingHoursLite): string {
  return `${to12h(row.open_time)}–${to12h(row.close_time)}`;
}

function to12h(time: string): string {
  const min = timeToMinutes(time);
  if (min == null) return time;
  const h = Math.floor(min / 60);
  const m = min % 60;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${twelve} ${suffix}` : `${twelve}:${String(m).padStart(2, '0')} ${suffix}`;
}
