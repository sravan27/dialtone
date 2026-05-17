/**
 * Datetime helpers for admin forms.
 *
 * Extracted from new-order-page.tsx so the offset math can be unit-
 * tested — a bug here previously inverted the timezone sign (#220).
 */

/**
 * Convert an HTML5 `<input type="datetime-local">` value
 * ("YYYY-MM-DDTHH:MM") to an ISO 8601 string with the restaurant's
 * timezone offset (e.g. "2026-05-14T20:00:00-05:00"). The voice
 * agent passes the same shape via the prompt rule, so the Edge
 * Function's serve-window validator gets a consistent input
 * regardless of which order-creation path was used.
 *
 * Approach: treat the local string as wall-clock in the restaurant's
 * tz, format the same instant in UTC, compute the offset between the
 * two, and append it as `±HH:MM`. Avoids pulling in a date library
 * for what is essentially one-off offset extraction.
 *
 * Sign convention (#220 — original had this inverted): an IANA tz
 * whose wall clock is BEHIND UTC (America/Chicago = UTC-5 in CDT)
 * produces a NEGATIVE offset. We compute `tzWall - wall`: for
 * Chicago the tz wall clock at the same UTC instant is 5 hours
 * earlier, so the diff is -5 hours, sign `-`. For Tokyo (UTC+9) the
 * tz wall clock is 9 hours later, diff is +9 hours, sign `+`.
 */
export function localDateTimeToRestaurantIso(localDateTime: string, tz: string): string {
  // Parse "YYYY-MM-DDTHH:MM" — pad seconds, treat as UTC for math.
  const [datePart, timePart] = localDateTime.split('T');
  const time = timePart && timePart.length === 5 ? `${timePart}:00` : timePart ?? '00:00:00';
  const wallAsUtcMs = Date.parse(`${datePart}T${time}Z`);

  // Format the same UTC instant in the restaurant's tz to find the
  // wall-clock the user would see there. Difference between that and
  // the wall-clock they typed gives the tz offset for that instant.
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(wallAsUtcMs)).map((p) => [p.type, p.value]),
  );
  const tzWall = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  const tzWallAsUtcMs = Date.parse(`${tzWall}Z`);
  // tzWall − wall, NOT wall − tzWall: Chicago (UTC-5) tzWall is
  // earlier than wall, diff is negative, sign `-`. Tokyo (UTC+9)
  // tzWall is later than wall, diff is positive, sign `+`.
  const offsetMinutes = Math.round((tzWallAsUtcMs - wallAsUtcMs) / 60_000);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMinutes);
  const hh = String(Math.floor(absMin / 60)).padStart(2, '0');
  const mm = String(absMin % 60).padStart(2, '0');
  return `${datePart}T${time}${sign}${hh}:${mm}`;
}
