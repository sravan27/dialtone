import { forwardRef, useState, type ChangeEvent, type InputHTMLAttributes } from 'react';
import { cn } from '@dialtone/shared';
import { applyPhoneMask, extractDigits, formatPhoneDisplay } from '../../lib/phone';

const fieldBase =
  'w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 placeholder:text-stone-400 ' +
  'dark:border-white/10 dark:bg-white/5 dark:text-stone-100 dark:placeholder:text-stone-500 ' +
  'focus:border-[var(--brand-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)] ' +
  'disabled:cursor-not-allowed disabled:opacity-50';

interface PhoneInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type' | 'inputMode'> {
  /**
   * Initial 10-digit value (e.g. "9014689344") used to seed the
   * display when the form opens with a pre-filled value. Optional.
   * Empty string is the right default for a blank form.
   */
  initialDigits?: string;
  /**
   * Called on every keystroke with the extracted 10-digit national-
   * format value (empty string when fewer than 10 digits typed).
   * The owning form converts to E.164 (`+1...`) at submit time —
   * mirrors the existing ManualOrderSchema pattern.
   */
  onDigitsChange: (digits10: string) => void;
}

/**
 * #349 — controlled US phone input with `(XXX) XXX-XXXX` mask. Display
 * stays natural for staff; the form stores 10 digits underneath and
 * the submit handler prepends "+1" before hitting the backend.
 *
 * Implementation notes:
 *   - Maintains its OWN display state separate from the form value.
 *     Otherwise partial input (< 10 digits) would clobber the
 *     keystrokes — onDigitsChange would emit "" and the form value
 *     would re-render as "" and wipe what the operator typed.
 *   - Accepts paste of E.164 ("+19014689344") and strips the leading
 *     "1" automatically; the operator sees the natural display
 *     regardless of clipboard source.
 *   - Emits 10 digits OR empty to the parent; never partial. The
 *     existing Zod schemas validate length at submit time and
 *     surface a friendly error.
 */
export const PhoneInput = forwardRef<HTMLInputElement, PhoneInputProps>(
  function PhoneInput(
    { className, initialDigits = '', onDigitsChange, ...rest },
    ref,
  ) {
    const [display, setDisplay] = useState<string>(() =>
      formatPhoneDisplay(initialDigits),
    );

    const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
      const masked = applyPhoneMask(e.target.value);
      setDisplay(masked);
      const digits = extractDigits(masked);
      // Only emit when we have a complete 10-digit number; otherwise
      // emit empty string so the schema's regex catches incomplete
      // input at submit time rather than silently storing partial.
      onDigitsChange(digits.length === 10 ? digits : '');
    };

    return (
      <input
        ref={ref}
        type="tel"
        inputMode="tel"
        autoComplete="tel-national"
        placeholder="(555) 555-5555"
        value={display}
        onChange={handleChange}
        className={cn(fieldBase, className)}
        {...rest}
      />
    );
  },
);
