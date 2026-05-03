/**
 * _shared/tz.ts — Timezone conversion helpers for Edge Functions.
 *
 * Deno's Temporal API is not yet production-stable, so these helpers use
 * the Intl.DateTimeFormat offset trick to convert between local wall-clock
 * strings and UTC ISO strings without any external dependency.
 */

/**
 * Convert a local date ("YYYY-MM-DD") + time ("HH:MM") in the given IANA
 * timezone to a UTC ISO string.
 */
export function localToUtc(date: string, time: string, tz: string): string {
  // Treat the input as a naive local datetime.
  const naive = new Date(`${date}T${time}:00`);

  // Determine the UTC offset for this instant in the target timezone.
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(naive).map((p) => [p.type, p.value]));
  const localStr = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  const localAsUtc = new Date(localStr + 'Z');
  const offsetMs = localAsUtc.getTime() - naive.getTime();

  return new Date(naive.getTime() - offsetMs).toISOString();
}

/**
 * Convert a UTC "HH:MM" string (as returned by check_reservation_availability)
 * back to a local "HH:MM" string in the restaurant's timezone.
 *
 * The utcDate must be the UTC calendar date ("YYYY-MM-DD") from which the
 * DB-returned time was derived — NOT the caller's local date, which may
 * differ in negative-offset timezones for late-evening requests.
 */
export function utcTimeToLocal(utcTime: string, utcDate: string, tz: string): string {
  const utcIso = `${utcDate}T${utcTime}:00Z`;
  const d = new Date(utcIso);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(d).map((p) => [p.type, p.value]));
  return `${parts.hour}:${parts.minute}`;
}
