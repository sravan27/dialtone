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
