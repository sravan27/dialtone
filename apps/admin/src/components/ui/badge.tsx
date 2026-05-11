import { cn } from '@dialtone/shared';
import type { Database } from '@dialtone/shared';

type OrderStatus = Database['public']['Enums']['order_status'];

const statusStyles: Record<OrderStatus, string> = {
  pending_payment: 'bg-amber-950 text-amber-300 ring-1 ring-amber-900/60',
  paid: 'bg-emerald-950 text-emerald-300 ring-1 ring-emerald-900/60',
  preparing: 'bg-blue-950 text-blue-300 ring-1 ring-blue-900/60',
  ready: 'bg-purple-950 text-purple-300 ring-1 ring-purple-900/60',
  completed: 'bg-stone-800 text-stone-300 ring-1 ring-stone-700',
  cancelled: 'bg-stone-800 text-stone-400 ring-1 ring-stone-700',
  failed: 'bg-red-950 text-red-300 ring-1 ring-red-900/60',
};

const statusLabels: Record<OrderStatus, string> = {
  pending_payment: 'Pending payment',
  paid: 'Paid',
  preparing: 'Preparing',
  ready: 'Ready',
  completed: 'Completed',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

interface OrderStatusBadgeProps {
  status: OrderStatus;
  size?: 'sm' | 'lg';
}

/**
 * Colour-coded badge for an order status enum value.
 *
 * @param status - The order_status enum value.
 * @param size - `sm` for table rows (default), `lg` for the detail panel header.
 */
export function OrderStatusBadge({ status, size = 'sm' }: OrderStatusBadgeProps) {
  const sizeClasses =
    size === 'lg' ? 'px-2.5 py-1 text-xs' : 'px-2 py-0.5 text-[11px]';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md font-medium',
        sizeClasses,
        statusStyles[status],
      )}
    >
      {status === 'pending_payment' && (
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </svg>
      )}
      {statusLabels[status]}
    </span>
  );
}

interface BadgeProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * Generic badge for arbitrary text content.
 *
 * @param children - Badge content.
 * @param className - Additional Tailwind classes.
 */
export function Badge({ children, className }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full bg-white/10 px-2.5 py-0.5 text-xs font-medium text-stone-300',
        className,
      )}
    >
      {children}
    </span>
  );
}
