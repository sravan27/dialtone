/**
 * Opening-hours formatting for the prompt context.
 *
 * Pure formatter — the caller passes in already-localized `day_of_week`,
 * `open_time` ('HH:MM:SS'), `close_time`, and `is_closed`. No timezone
 * math happens here; that's the Edge Function's job.
 */

export interface OperatingHourRow {
  day_of_week: number; // 0=Sun .. 6=Sat
  open_time: string; // 'HH:MM:SS' or 'HH:MM'
  close_time: string;
  is_closed: boolean;
}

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

/** True when `now` falls within the row's open window (same local day). */
export function isOpenNow(row: OperatingHourRow | null, nowLocal: Date): boolean {
  if (!row || row.is_closed) return false;
  const [oh, om] = row.open_time.split(':').map(Number);
  const [ch, cm] = row.close_time.split(':').map(Number);
  const minutesNow = nowLocal.getHours() * 60 + nowLocal.getMinutes();
  const openM = (oh ?? 0) * 60 + (om ?? 0);
  const closeM = (ch ?? 0) * 60 + (cm ?? 0);
  if (closeM <= openM) {
    // Crosses midnight (rare but possible). Treat as open from open_time
    // through end-of-day; the next day's row covers 00:00 → close.
    return minutesNow >= openM || minutesNow < closeM;
  }
  return minutesNow >= openM && minutesNow < closeM;
}
