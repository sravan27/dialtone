import React, { useMemo, useState } from 'react';

/**
 * DialTone admin — Orders page
 *
 * Drop-in for apps/admin. Tailwind-only styling (matches the kitchen board
 * stack). The colors map to your existing dialtone.menu palette:
 *
 *   bg-zinc-950   → page surface
 *   bg-zinc-900   → cards, panels
 *   bg-zinc-800   → row hover, selected, table header
 *   text-zinc-50  → primary text
 *   text-zinc-400 → secondary text
 *   text-zinc-500 → tertiary / metadata
 *
 * Status badges use semantic ramps consistent with the kitchen card states.
 *
 * Props:
 *   orders            — array of order objects (shape below)
 *   selectedOrderId   — currently selected order id (string | null)
 *   onSelectOrder     — (id) => void
 *   onCancelOrder     — (id) => void
 *   onResendSms       — (id) => void
 *   onResendPayment   — (id) => void   // for pending_payment rows
 *   onManualOrder     — () => void
 *
 * Order shape:
 *   {
 *     id: 'uuid',
 *     daily_number: 47,
 *     daily_date: '2026-05-08',
 *     customer_name: 'Steve',
 *     customer_phone: '+19016511398',
 *     order_type: 'pickup' | 'dine_in' | 'delivery',
 *     source: 'voice' | 'manual' | 'web',
 *     subtotal_cents, tax_cents, total_cents,
 *     status: 'completed' | 'pending_payment' | 'failed' | 'cancelled' | 'paid',
 *     items: [{ name, quantity, price_cents, modifiers? }],
 *     created_at: ISO string,
 *   }
 */

// ------------------------------------------------------------------
// Status configuration — single source of truth
// ------------------------------------------------------------------
const STATUS_CONFIG = {
  completed: {
    label: 'Completed',
    classes: 'bg-emerald-950 text-emerald-300 ring-1 ring-emerald-900/60',
  },
  paid: {
    label: 'Paid',
    classes: 'bg-emerald-950 text-emerald-300 ring-1 ring-emerald-900/60',
  },
  pending_payment: {
    label: 'Pending payment',
    classes: 'bg-amber-950 text-amber-300 ring-1 ring-amber-900/60',
    icon: 'clock',
  },
  // Kitchen-stage statuses — admin doesn't filter on these but they
  // can appear in the table when "All" is selected (e.g. an operator
  // peeking at the queue). Don't fall through to the cancelled badge.
  preparing: {
    label: 'Preparing',
    classes: 'bg-blue-950 text-blue-300 ring-1 ring-blue-900/60',
  },
  ready: {
    label: 'Ready',
    classes: 'bg-purple-950 text-purple-300 ring-1 ring-purple-900/60',
  },
  failed: {
    label: 'Failed',
    classes: 'bg-red-950 text-red-300 ring-1 ring-red-900/60',
  },
  cancelled: {
    label: 'Cancelled',
    classes: 'bg-zinc-800 text-zinc-400 ring-1 ring-zinc-700',
  },
};

const ORDER_TYPE_ICON = {
  pickup: '🛍',
  dine_in: '🍽',
  delivery: '🛵',
};

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------
const formatCurrency = (cents) =>
  `$${(cents / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const formatPhone = (e164) => {
  // +19016511398 → +1 (901) 651-1398
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 || '');
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : e164;
};

const formatDate = (iso) => {
  const d = new Date(iso);
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
};

// ------------------------------------------------------------------
// Status badge
// ------------------------------------------------------------------
function StatusBadge({ status, size = 'sm' }) {
  const config = STATUS_CONFIG[status] || STATUS_CONFIG.cancelled;
  const sizeClasses =
    size === 'lg' ? 'px-2.5 py-1 text-xs' : 'px-2 py-0.5 text-[11px]';

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md font-medium ${sizeClasses} ${config.classes}`}
    >
      {config.icon === 'clock' && (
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
      {config.label}
    </span>
  );
}

// ------------------------------------------------------------------
// Status filter pills
// ------------------------------------------------------------------
function StatusFilterPills({ orders, activeFilter, onChange }) {
  const counts = useMemo(() => {
    const c = { all: orders.length };
    for (const o of orders) c[o.status] = (c[o.status] || 0) + 1;
    return c;
  }, [orders]);

  // Note: `preparing` and `ready` are kitchen-stage transitions surfaced
  // in the kitchen app, not the admin. Admin orders in those states roll
  // up under "All" — adding pills here would clutter the row without
  // giving operators a meaningful filter (the kitchen tablet handles
  // those transitions in real time).
  const filters = [
    { key: 'all', label: 'All' },
    { key: 'pending_payment', label: 'Pending' },
    { key: 'paid', label: 'Paid' },
    { key: 'completed', label: 'Completed' },
    { key: 'failed', label: 'Failed' },
    { key: 'cancelled', label: 'Cancelled' },
  ];

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {filters.map(({ key, label }) => {
        const active = activeFilter === key;
        const count = counts[key] || 0;
        return (
          <button
            key={key}
            onClick={() => onChange(key)}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              active
                ? 'bg-zinc-100 text-zinc-900'
                : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 ring-1 ring-zinc-800'
            }`}
          >
            {label}
            <span
              className={`tabular-nums ${
                active ? 'text-zinc-500' : 'text-zinc-600'
              }`}
            >
              {count}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------
// Orders table
// ------------------------------------------------------------------
function OrdersTable({ orders, selectedOrderId, onSelectOrder, onResendPayment }) {
  if (orders.length === 0) {
    return (
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-12 text-center">
        <p className="text-sm text-zinc-500">No orders match this filter.</p>
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900">
      {/* Header */}
      <div
        className="grid items-center gap-3 border-b border-zinc-800 bg-zinc-900/80 px-4 py-2.5 text-[11px] font-medium uppercase tracking-wider text-zinc-500"
        style={{
          gridTemplateColumns: '70px 1fr 50px 90px 140px 110px 32px',
        }}
      >
        <div>Order</div>
        <div>Customer</div>
        <div className="text-center" title="Order type">
          Type
        </div>
        <div className="text-right">Total</div>
        <div>Status</div>
        <div>Date</div>
        <div></div>
      </div>

      {/* Rows */}
      <div>
        {orders.map((order, idx) => {
          const isSelected = order.id === selectedOrderId;
          const isLast = idx === orders.length - 1;
          const isPending = order.status === 'pending_payment';

          return (
            <div
              key={order.id}
              onClick={() => onSelectOrder(order.id)}
              className={`group grid cursor-pointer items-center gap-3 px-4 py-3 text-sm transition-colors ${
                !isLast ? 'border-b border-zinc-800/60' : ''
              } ${
                isSelected
                  ? 'bg-zinc-800/60 border-l-2 border-l-amber-500 pl-[14px]'
                  : 'hover:bg-zinc-800/30'
              }`}
              style={{
                gridTemplateColumns: '70px 1fr 50px 90px 140px 110px 32px',
              }}
            >
              <div className="font-mono text-sm font-medium text-zinc-300 tabular-nums">
                #{order.daily_number}
              </div>
              <div className="truncate text-zinc-100">{order.customer_name}</div>
              <div
                className="text-center text-zinc-500"
                title={order.order_type}
                aria-label={order.order_type}
              >
                <span className="text-base">
                  {ORDER_TYPE_ICON[order.order_type] || '•'}
                </span>
              </div>
              <div className="text-right font-medium tabular-nums text-zinc-100">
                {formatCurrency(order.total_cents)}
              </div>
              <div>
                <StatusBadge status={order.status} />
              </div>
              <div className="text-xs text-zinc-500">
                {formatDate(order.created_at)}
              </div>
              <div className="flex justify-end">
                {isPending && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onResendPayment?.(order.id);
                    }}
                    className="rounded-md p-1.5 text-zinc-500 opacity-0 transition-all hover:bg-zinc-700 hover:text-amber-400 group-hover:opacity-100"
                    title="Resend payment link"
                    aria-label="Resend payment link"
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M21 12a9 9 0 1 1-9-9c2.5 0 4.8 1 6.5 2.6L21 8" />
                      <path d="M21 3v5h-5" />
                    </svg>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------
// Order detail panel — kitchen-card aligned
// ------------------------------------------------------------------
function OrderDetailPanel({ order, onCancel, onResendSms, onResendPayment }) {
  const [copied, setCopied] = useState(false);

  if (!order) {
    return (
      <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center">
        <div className="mb-3 flex justify-center text-zinc-700">
          <svg
            width="32"
            height="32"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
          </svg>
        </div>
        <p className="text-sm text-zinc-500">Select an order to view details</p>
      </div>
    );
  }

  const copyOrderId = async () => {
    try {
      await navigator.clipboard.writeText(order.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      console.error('Copy failed', e);
    }
  };

  const isPending = order.status === 'pending_payment';

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-5 py-4">
        <div className="min-w-0">
          <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
            Order
          </div>
          <div className="flex items-baseline gap-2">
            <span className="font-mono text-2xl font-medium tabular-nums text-zinc-50">
              #{order.daily_number}
            </span>
          </div>
          <button
            onClick={copyOrderId}
            className="mt-1 inline-flex items-center gap-1 font-mono text-[11px] text-zinc-600 transition-colors hover:text-zinc-400"
            title={`Copy full ID: ${order.id}`}
          >
            <span>{order.id.slice(0, 8)}…</span>
            {copied ? (
              <svg
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="text-emerald-400"
              >
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
          </button>
        </div>
        <StatusBadge status={order.status} size="lg" />
      </div>

      {/* Items — the hero, mirrors kitchen card */}
      <div className="px-5 py-4">
        <div className="mb-2 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
          Items
        </div>
        <div className="space-y-1.5">
          {order.items.map((item, idx) => (
            <div key={idx}>
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <div className="min-w-0 flex-1">
                  <span className="mr-2 tabular-nums text-zinc-500">
                    {item.quantity}×
                  </span>
                  <span className="text-zinc-100">{item.name}</span>
                </div>
                <span className="tabular-nums text-zinc-300">
                  {formatCurrency(item.price_cents * item.quantity)}
                </span>
              </div>
              {item.modifiers?.length > 0 && (
                <div className="ml-6 mt-0.5 text-xs text-zinc-500">
                  {item.modifiers.join(', ')}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Totals */}
      <div className="space-y-1 border-t border-zinc-800 bg-zinc-950/40 px-5 py-3">
        <div className="flex justify-between text-xs text-zinc-400">
          <span>Subtotal</span>
          <span className="tabular-nums">
            {formatCurrency(order.subtotal_cents)}
          </span>
        </div>
        <div className="flex justify-between text-xs text-zinc-400">
          <span>Tax</span>
          <span className="tabular-nums">{formatCurrency(order.tax_cents)}</span>
        </div>
        <div className="flex justify-between border-t border-zinc-800 pt-2 text-sm font-medium text-zinc-100">
          <span>Total</span>
          <span className="tabular-nums">
            {formatCurrency(order.total_cents)}
          </span>
        </div>
      </div>

      {/* Metadata */}
      <div className="border-t border-zinc-800 px-5 py-4">
        <div className="mb-2 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
          Details
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-zinc-500">Customer</dt>
          <dd className="text-right text-zinc-200">{order.customer_name}</dd>

          <dt className="text-zinc-500">Phone</dt>
          <dd className="text-right tabular-nums text-zinc-200">
            <a
              href={`tel:${order.customer_phone}`}
              className="hover:text-amber-400"
            >
              {formatPhone(order.customer_phone)}
            </a>
          </dd>

          <dt className="text-zinc-500">Type</dt>
          <dd className="text-right capitalize text-zinc-200">
            {order.order_type.replace('_', ' ')}
          </dd>

          <dt className="text-zinc-500">Source</dt>
          <dd className="text-right capitalize text-zinc-200">{order.source}</dd>

          <dt className="text-zinc-500">Created</dt>
          <dd className="text-right text-xs text-zinc-400">
            {formatDate(order.created_at)}
          </dd>
        </dl>
      </div>

      {/* Actions */}
      <div className="flex gap-2 border-t border-zinc-800 px-5 py-3">
        {isPending ? (
          <button
            onClick={() => onResendPayment?.(order.id)}
            className="flex-1 rounded-md bg-amber-500 px-3 py-2 text-xs font-medium text-amber-950 transition-colors hover:bg-amber-400"
          >
            Resend payment link
          </button>
        ) : (
          <button
            onClick={() => onResendSms?.(order.id)}
            className="flex-1 rounded-md bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-200 ring-1 ring-zinc-700 transition-colors hover:bg-zinc-700"
          >
            Resend SMS
          </button>
        )}
        {order.status !== 'cancelled' && order.status !== 'failed' && (
          <button
            onClick={() => onCancel?.(order.id)}
            className="flex-1 rounded-md px-3 py-2 text-xs font-medium text-red-400 ring-1 ring-red-950 transition-colors hover:bg-red-950/40 hover:text-red-300"
          >
            Cancel order
          </button>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------
// Main page
// ------------------------------------------------------------------
export default function OrdersPage({
  orders = [],
  selectedOrderId,
  onSelectOrder,
  onCancelOrder,
  onResendSms,
  onResendPayment,
  onManualOrder,
}) {
  const [statusFilter, setStatusFilter] = useState('all');

  const filteredOrders = useMemo(() => {
    if (statusFilter === 'all') return orders;
    return orders.filter((o) => o.status === statusFilter);
  }, [orders, statusFilter]);

  const selectedOrder = useMemo(
    () => orders.find((o) => o.id === selectedOrderId) || null,
    [orders, selectedOrderId]
  );

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <div className="mx-auto max-w-[1400px] px-6 py-6">
        {/* Page header */}
        <div className="mb-5 flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-medium tracking-tight">Orders</h1>
            <p className="mt-0.5 text-sm text-zinc-500">
              {orders.length} {orders.length === 1 ? 'order' : 'orders'} today
            </p>
          </div>
          <button
            onClick={onManualOrder}
            className="inline-flex items-center gap-1.5 rounded-md bg-amber-500 px-3 py-2 text-sm font-medium text-amber-950 transition-colors hover:bg-amber-400"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            Manual order
          </button>
        </div>

        {/* Filter pills */}
        <div className="mb-4">
          <StatusFilterPills
            orders={orders}
            activeFilter={statusFilter}
            onChange={setStatusFilter}
          />
        </div>

        {/* Two-column layout */}
        <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
          <OrdersTable
            orders={filteredOrders}
            selectedOrderId={selectedOrderId}
            onSelectOrder={onSelectOrder}
            onResendPayment={onResendPayment}
          />
          <div className="lg:sticky lg:top-6 lg:self-start">
            <OrderDetailPanel
              order={selectedOrder}
              onCancel={onCancelOrder}
              onResendSms={onResendSms}
              onResendPayment={onResendPayment}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
