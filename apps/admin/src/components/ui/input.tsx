import { cn } from '@dialtone/shared';
import type { InputHTMLAttributes, LabelHTMLAttributes, TextareaHTMLAttributes } from 'react';

const fieldBase =
  'w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 placeholder:text-stone-400 ' +
  'dark:border-white/10 dark:bg-white/5 dark:text-stone-100 dark:placeholder:text-stone-500 ' +
  'focus:border-[var(--brand-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)] ' +
  'disabled:cursor-not-allowed disabled:opacity-50';

/**
 * Styled text input.
 */
export function Input({
  className,
  ...rest
}: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(fieldBase, className)} {...rest} />;
}

/**
 * Styled textarea.
 */
export function Textarea({
  className,
  rows = 3,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(fieldBase, 'resize-y', className)} rows={rows} {...rest} />;
}

/**
 * Styled label, paired with Input or Textarea.
 */
export function Label({
  className,
  ...rest
}: LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      className={cn('block text-xs font-medium uppercase tracking-wide text-stone-600 dark:text-stone-400', className)}
      {...rest}
    />
  );
}

/**
 * Inline form field error message.
 *
 * @param message - Error text to display. Renders nothing when falsy.
 */
export function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return <p className="mt-1 text-xs text-red-600 dark:text-red-400">{message}</p>;
}
