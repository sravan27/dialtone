/**
 * Pure tip-amount math for the customer-facing /p/<short_code> page.
 *
 * Kept apart from the React component so the rounding rules can be unit
 * tested without a DOM. The tip itself is allocated server-side by
 * `create_payment_session` — the page just needs to compute the cents
 * the customer asked for and pass it through.
 *
 * Tipping convention: US-style, calculated on the **subtotal** (pre-tax,
 * pre-delivery-fee). Industry varies — DoorDash et al typically tip on
 * the food subtotal. Tipping on tax inflates the gratuity beyond what
 * the customer would do at a register, which has soured customers on
 * delivery apps. We follow the conservative convention.
 */

export type TipPresetKey = '15' | '18' | '20' | 'custom' | 'none';

export const TIP_PRESET_PERCENTS: Record<Exclude<TipPresetKey, 'custom' | 'none'>, number> = {
  '15': 15,
  '18': 18,
  '20': 20,
} as const;

/**
 * Compute tip cents for a percentage preset. Half-cents round to the
 * nearest cent (banker's rounding via `Math.round`, which biases toward
 * even but is fine for cent-level money rounding).
 */
export function tipCentsForPreset(subtotalCents: number, percent: number): number {
  if (!Number.isFinite(subtotalCents) || subtotalCents < 0) return 0;
  if (!Number.isFinite(percent) || percent < 0) return 0;
  return Math.round((subtotalCents * percent) / 100);
}

/**
 * Parse a custom-tip dollar input (`"3.50"`, `"3"`, `".50"`, `"3.5"`)
 * into integer cents. Returns null for unparseable inputs so the UI
 * can disable the Continue button. Negative values clamp to null.
 *
 * - Allows up to two fractional digits. More are clipped (`"3.555"` →
 *   355 cents, since the customer probably mis-typed; reading 5 digits
 *   when 2 are expected and silently keeping the first 2 matches what
 *   most payment forms do).
 * - Empty string → null (no value yet, not zero).
 * - Whitespace-trimmed.
 */
export function parseCustomTipDollars(input: string): number | null {
  const trimmed = input.trim();
  if (trimmed === '') return null;
  // Allow optional leading $, optional integer part, optional fractional.
  const match = /^\$?(\d*)(?:\.(\d{0,2}))?\d*$/.exec(trimmed);
  if (!match) return null;
  const wholePart = match[1] ?? '';
  const fracPart = match[2] ?? '';
  if (wholePart === '' && fracPart === '') return null;
  const dollars = wholePart === '' ? 0 : parseInt(wholePart, 10);
  const cents =
    fracPart === ''
      ? 0
      : parseInt(fracPart.padEnd(2, '0'), 10);
  if (!Number.isFinite(dollars) || !Number.isFinite(cents)) return null;
  return dollars * 100 + cents;
}

/**
 * Format integer cents as a `$X.XX` string for display.
 */
export function formatCentsAsDollars(cents: number): string {
  if (!Number.isFinite(cents)) return '$0.00';
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const remainder = abs % 100;
  return `${sign}$${dollars}.${String(remainder).padStart(2, '0')}`;
}
