/**
 * Parse/format helpers for USD amount inputs.
 *
 * Storage across the app remains integer cents; this helper is only the
 * UI boundary for human-friendly dollar entry.
 */

export interface ParseUsdInputOptions {
  allowNegative?: boolean;
}

/**
 * Parses USD-style input (`19.95`, `$1,234.56`, `-0.50`) into integer cents.
 * Returns null for malformed input.
 */
export function parseUsdInputToCents(
  input: string,
  opts: ParseUsdInputOptions = {},
): number | null {
  const allowNegative = opts.allowNegative ?? false;
  const trimmed = input.trim();
  if (trimmed === '') return null;

  // Keep only currency punctuation we intentionally accept.
  const normalized = trimmed.replace(/[$,\s]/g, '');
  if (normalized === '') return null;

  // Strict decimal grammar: optional sign, digits, optional decimal part.
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(normalized)) return null;

  const value = Number(normalized);
  if (!Number.isFinite(value)) return null;
  if (!allowNegative && value < 0) return null;

  return Math.round(value * 100);
}

/**
 * Formats integer cents as a fixed 2-decimal string for text inputs.
 * Example: 1995 -> `19.95`, -125 -> `-1.25`.
 */
export function formatCentsForInput(cents: number): string {
  const clamped = Number.isFinite(cents) ? Math.trunc(cents) : 0;
  const sign = clamped < 0 ? '-' : '';
  const abs = Math.abs(clamped);
  const dollars = Math.floor(abs / 100);
  const remainder = String(abs % 100).padStart(2, '0');
  return `${sign}${dollars}.${remainder}`;
}