/**
 * Formats an integer cent amount as a USD currency string.
 *
 * @param cents - Amount in cents (integer). Negative values are allowed.
 * @returns Formatted string, e.g. "$12.50".
 */
export function formatCents(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
  }).format(cents / 100);
}

/**
 * Formats an ISO 8601 timestamp as a human-readable local date + time string.
 *
 * @param iso - ISO 8601 timestamp string.
 * @returns Formatted string, e.g. "Apr 18, 2026, 5:30 PM".
 */
export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(iso));
}

/**
 * Formats an ISO 8601 timestamp as a local date-only string.
 *
 * @param iso - ISO 8601 timestamp string.
 * @returns Formatted string, e.g. "Apr 18, 2026".
 */
export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(iso));
}

/**
 * Formats an ISO 8601 timestamp in a specific IANA timezone.
 * Used by reservation views so a host on vacation in another zone
 * still sees local restaurant times.
 */
export function formatDateTimeInTz(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(iso));
}

/** Time-only formatter in a specific IANA timezone (e.g. "8:00 PM"). */
export function formatTimeInTz(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(iso));
}

/**
 * Formats an E.164 US phone number as `+1 (XXX) XXX-XXXX`.
 * Returns the input unchanged for non-US numbers or anything that doesn't match.
 *
 * @param e164 - E.164 phone string (e.g. `+19015551234`).
 */
export function formatPhoneE164(e164: string | null | undefined): string {
  if (!e164) return '';
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : e164;
}

/**
 * Returns a calendar-day group label for a reservation time.
 * "Today", "Tomorrow", or weekday + date (e.g. "Friday, May 8").
 *
 * The day boundary is computed in the restaurant's IANA timezone so
 * "today" matches the restaurant's wall-clock day rather than the
 * viewer's local day.
 */
export function dayGroupLabel(iso: string, tz: string): string {
  const target = new Date(iso);
  const today = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const targetDay = fmt.format(target);
  const todayDay = fmt.format(today);
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowDay = fmt.format(tomorrow);
  if (targetDay === todayDay) return 'Today';
  if (targetDay === tomorrowDay) return 'Tomorrow';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  }).format(target);
}
