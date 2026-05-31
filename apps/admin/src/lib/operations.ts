/**
 * Pure conversion + validation helpers for the Operations settings page
 * (#259). Kept out of the component so the money/percentage math and the
 * range bounds are unit-testable in isolation — the bug-prone part of a
 * form that round-trips cents <-> dollars and bps <-> percent.
 */

export const MAX_TAX_BPS = 1500; // 15%
export const MIN_DELIVERY_RADIUS = 1;
export const MAX_DELIVERY_RADIUS = 25;

/** Parse a dollar string to integer cents, or null if not a valid >= 0 amount. */
export function dollarsToCents(input: string): number | null {
  const trimmed = input.trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 100);
}

/** Format integer cents as a fixed 2-decimal dollar string (no $ sign). */
export function centsToDollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

/**
 * Parse a percent string (e.g. "8.25") to integer basis points (825),
 * or null if not a finite number. Does NOT range-check — use
 * isValidTaxBps for that.
 */
export function percentToBps(input: string): number | null {
  const trimmed = input.trim();
  if (trimmed === '') return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 100);
}

/** Render basis points back to a percent string for the input field. */
export function bpsToPercentString(bps: number): string {
  return String(bps / 100);
}

/** A tax rate is valid when it's 0–1500 bps (0%–15%). */
export function isValidTaxBps(bps: number | null): bps is number {
  return bps != null && bps >= 0 && bps <= MAX_TAX_BPS;
}

/** Radius must be a whole number of miles in [1, 25]. */
export function isValidRadius(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed === '') return false;
  const value = Number(trimmed);
  return (
    Number.isInteger(value) && value >= MIN_DELIVERY_RADIUS && value <= MAX_DELIVERY_RADIUS
  );
}
