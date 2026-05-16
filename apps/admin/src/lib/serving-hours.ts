/**
 * Helpers for rendering a menu_categories serving-hours window in the
 * admin UI (#211). The DB stores `time` columns as 'HH:MM:SS'; we
 * render the spoken-friendly 12-hour form ("8:00 AM – 1:00 PM") and
 * expose a small "is the window active right now" check that ignores
 * timezone when the helper inputs are missing (defensive default:
 * treat as always-available rather than falsely-closed).
 *
 * The shared `voice.isCategoryServingNow` is the authoritative
 * timezone-aware predicate; this wrapper just keeps the admin UI
 * import surface narrow.
 */

function parseHHmm(t: string): { h: number; m: number } | null {
  const parts = t.split(':');
  if (parts.length < 2) return null;
  const h = Number.parseInt(parts[0]!, 10);
  const m = Number.parseInt(parts[1]!, 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return { h, m };
}

function toTwelveHour({ h, m }: { h: number; m: number }): string {
  const suffix = h >= 12 ? 'PM' : 'AM';
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${twelve}:00 ${suffix}` : `${twelve}:${String(m).padStart(2, '0')} ${suffix}`;
}

/**
 * Returns "8:00 AM – 1:00 PM" for a pair of HH:MM(:SS) strings, or
 * null when either bound is missing (the always-available case —
 * caller renders a neutral state, e.g. nothing or "Always available").
 */
export function formatServingHoursWindow(
  start: string | null | undefined,
  end: string | null | undefined,
): string | null {
  if (!start || !end) return null;
  const s = parseHHmm(start);
  const e = parseHHmm(end);
  if (!s || !e) return null;
  return `${toTwelveHour(s)} – ${toTwelveHour(e)}`;
}
