/**
 * US phone input mask + extraction helpers (#349).
 *
 * Display layer for the admin manual-entry forms. The DB / Edge
 * Functions / Telnyx all see E.164 ("+19014689344"). The admin forms
 * store the 10-digit "national" form ("9014689344") via the same
 * transform pattern that ManualOrderSchema already uses; the submit
 * handler prepends "+1" before sending to the backend.
 *
 * Pure functions only — no React, no DOM. Unit tested in
 * apps/admin/test/phone.test.ts.
 */

/**
 * Strips non-digits from an input string and applies the
 * `(XXX) XXX-XXXX` US display mask progressively. Used onChange so
 * the field always reads naturally regardless of what the operator
 * pastes or types.
 *
 * Handles paste of `+19014689344` by stripping the leading "1" (so
 * the display doesn't end up `(190) 146-8934-4` from 11 digits).
 *
 * Examples:
 *   applyPhoneMask('')                  → ''
 *   applyPhoneMask('9')                 → '(9'
 *   applyPhoneMask('901')               → '(901'
 *   applyPhoneMask('9014')              → '(901) 4'
 *   applyPhoneMask('901468')            → '(901) 468'
 *   applyPhoneMask('9014689344')        → '(901) 468-9344'
 *   applyPhoneMask('(901) 468-9344')    → '(901) 468-9344'
 *   applyPhoneMask('+19014689344')      → '(901) 468-9344'
 *   applyPhoneMask('1 (901) 468-9344')  → '(901) 468-9344'
 */
export function applyPhoneMask(input: string): string {
  let digits = input.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    digits = digits.slice(1);
  }
  digits = digits.slice(0, 10);
  if (digits.length === 0) return '';
  if (digits.length <= 3) return `(${digits}`;
  if (digits.length <= 6) return `(${digits.slice(0, 3)}) ${digits.slice(3)}`;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6, 10)}`;
}

/**
 * Extract just the digits from any phone string, normalized to 10
 * digits for US numbers. Returns the bare 10-digit string for valid
 * input or whatever digits exist (caller validates length).
 *
 * Mirrors the transform pattern in ManualOrderSchema.customer_phone:
 *   - strip non-digits
 *   - drop leading "1" if exactly 11 digits
 *
 * Examples:
 *   extractDigits('(901) 468-9344') → '9014689344'
 *   extractDigits('+19014689344')   → '9014689344'
 *   extractDigits('901-468-9344')   → '9014689344'
 *   extractDigits('foo')            → ''
 *   extractDigits('123')            → '123' (incomplete; caller validates)
 */
export function extractDigits(input: string): string {
  const digits = input.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1);
  }
  return digits;
}

/**
 * Format a stored 10-digit string back to the display form. Used
 * when the form is initialized from a pre-existing value (e.g. an
 * order edit, though admin doesn't currently support reservation
 * edits — kept for parity in case it ever does).
 *
 * Returns empty string for empty or invalid input rather than
 * partial garbage like `(123` for a 3-digit value.
 */
export function formatPhoneDisplay(digits10: string): string {
  if (!/^\d{10}$/.test(digits10)) return '';
  return applyPhoneMask(digits10);
}
