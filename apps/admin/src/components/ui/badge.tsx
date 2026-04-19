import { cn } from '@dialtone/shared';
import type { Database } from '@dialtone/shared';

type OrderStatus = Database['public']['Enums']['order_status'];

const statusStyles: Record<OrderStatus, string> = {
  pending_payment: 'bg-yellow-500/20 text-yellow-300',
  paid: 'bg-emerald-500/20 text-emerald-300',
  preparing: 'bg-blue-500/20 text-blue-300',
  ready: 'bg-purple-500/20 text-purple-300',
  completed: 'bg-stone-500/20 text-stone-400',
  cancelled: 'bg-red-500/20 text-red-400',
  failed: 'bg-red-900/30 text-red-500',
};

const statusLabels: Record<OrderStatus, string> = {
  pending_payment: 'Pending Payment',
  paid: 'Paid',
  preparing: 'Preparing',
  ready: 'Ready',
  completed: 'Completed',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

/**
 * Colour-coded badge for an order status enum value.
 *
 * @param status - The order_status enum value.
 */
export function OrderStatusBadge({ status }: { status: OrderStatus }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium',
        statusStyles[status],
      )}
    >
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
