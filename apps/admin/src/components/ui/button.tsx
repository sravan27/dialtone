import { cn } from '@dialtone/shared';
import type { ButtonHTMLAttributes } from 'react';
import { Spinner } from './spinner';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
}

const variantClasses: Record<Variant, string> = {
  // Active bg comes from the inline `--brand-primary` style; the
  // `bg-emerald-500` here is a non-rendering fallback for the rare
  // case the style prop is dropped. Hover/disabled stay emerald-toned
  // — a perfect-brand hover would need a derived darken, which we
  // defer (it's a polish nit, not a correctness bug).
  primary:
    'bg-emerald-500 text-white hover:bg-emerald-400 focus-visible:ring-[var(--brand-primary)] disabled:bg-emerald-800 disabled:text-emerald-400',
  secondary:
    'bg-stone-200 text-stone-900 hover:bg-stone-300 focus-visible:ring-stone-400 dark:bg-white/10 dark:text-stone-100 dark:hover:bg-white/20 dark:focus-visible:ring-white/30',
  ghost:
    'bg-transparent text-stone-700 hover:bg-stone-100 hover:text-stone-900 focus-visible:ring-stone-300 dark:text-stone-300 dark:hover:bg-white/5 dark:hover:text-stone-100 dark:focus-visible:ring-white/20',
  danger:
    'bg-red-600 text-white hover:bg-red-500 focus-visible:ring-red-500 disabled:bg-red-300 disabled:text-red-100 dark:disabled:bg-red-900 dark:disabled:text-red-400',
};

const sizeClasses: Record<Size, string> = {
  sm: 'px-3 py-1.5 text-sm',
  md: 'px-4 py-2 text-sm',
  lg: 'px-5 py-2.5 text-base',
};

/**
 * Styled button with variant, size, and loading state support.
 *
 * @param variant - Visual style. Defaults to 'primary'.
 * @param size - Button size. Defaults to 'md'.
 * @param loading - Shows a spinner and disables the button when true.
 */
export function Button({
  variant = 'primary',
  size = 'md',
  loading = false,
  className,
  children,
  disabled,
  style: callerStyle,
  ...rest
}: ButtonProps) {
  // Apply brand color only when the button is interactive; fall back to
  // emerald-500 (#10b981) when --brand-primary is not defined (e.g. sign-in
  // page outside AppLayout). Gating on !(disabled || loading) lets the
  // Tailwind disabled:bg-emerald-800 class show through when inactive.
  const brandStyle =
    variant === 'primary' && !(disabled || loading)
      ? { backgroundColor: 'var(--brand-primary, #10b981)' }
      : undefined;

  return (
    <button
      {...rest}
      disabled={disabled || loading}
      style={{ ...brandStyle, ...callerStyle }}
      className={cn(
        'inline-flex items-center justify-center gap-2 rounded-lg font-medium',
        'transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-stone-50 dark:focus-visible:ring-offset-stone-950',
        'disabled:cursor-not-allowed',
        variantClasses[variant],
        sizeClasses[size],
        className,
      )}
    >
      {loading && <Spinner size="sm" className="text-current" />}
      {children}
    </button>
  );
}
