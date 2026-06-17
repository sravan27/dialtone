import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { isVisibleUnderCutoff } from '../../lib/demo-cutoff';
import { canCancelOrder } from '../../lib/role';
import { formatCents, formatPhoneE164 } from '../../lib/format';
import { discountLineLabel } from '../../lib/discounts';
import { Button } from '../../components/ui/button';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/async-state';
import { OrderStatusBadge } from '../../components/ui/badge';
import { Modal } from '../../components/ui/modal';

type Order = Database['public']['Tables']['orders']['Row'];
type OrderStatus = Database['public']['Enums']['order_status'];
type Fulfillment = Database['public']['Enums']['fulfillment_type'];
type OrderItem = Database['public']['Tables']['order_items']['Row'];
type CarrierDelivery = Database['public']['Tables']['carrier_deliveries']['Row'];
type CarrierProvider = Database['public']['Enums']['carrier_provider'];

const CARRIER_PROVIDER_LABEL: Record<CarrierProvider, string> = {
  doordash: 'DoorDash',
  uber_direct: 'Uber Direct',
  self_delivery: 'Self-delivery',
};

/** Terminal carrier_deliveries.status values where Cancel Order shouldn't
 *  warn about a DoorDash fee — the delivery is already done. Mirrors
 *  TERMINAL_CARRIER_STATUSES in supabase/functions/_shared/carrier.ts. */
const CARRIER_TERMINAL_STATUSES = new Set<string>([
  'DELIVERY_CANCELLED',
  'DASHER_DROPPED_OFF',
  'DELIVERY_RETURNED',
]);

/** Human-readable labels for DoorDash delivery_status values and our
 *  internal sentinels ('quote', 'accepted'). Unknown values fall through
 *  to the raw string so new DoorDash statuses surface immediately. */
const CARRIER_DELIVERY_STATUS_LABEL: Record<string, string> = {
  quote: 'Quoted',
  accepted: 'Accepted',
  DASHER_CONFIRMED: 'Dasher confirmed',
  DASHER_CONFIRMED_PICKUP_ARRIVAL: 'Dasher at pickup',
  DASHER_PICKED_UP: 'Picked up',
  DASHER_CONFIRMED_DROPOFF_ARRIVAL: 'Dasher at dropoff',
  DASHER_DROPPED_OFF: 'Delivered',
  DELIVERY_CANCELLED: 'Cancelled',
};
function carrierStatusLabel(status: string) {
  return CARRIER_DELIVERY_STATUS_LABEL[status] ?? status;
}

type ActionResult = { ok: true; message: string } | { ok: false; message: string };

const FUNCTIONS_URL =
  (import.meta.env['VITE_SUPABASE_FUNCTIONS_URL'] as string | undefined) ??
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

// Statuses from which a manager can still cancel the order. `completed` is
// excluded — once an order has been fulfilled, "cancel" is no longer the
// right verb (it's a refund decision, and the lifecycle has moved past
// the kitchen). `cancelled` and `failed` are terminal.
const CANCELLABLE_STATUSES: readonly OrderStatus[] = [
  'pending_payment',
  'paid',
  'preparing',
  'ready',
];

// Refund reason codes (#380). Mirrors REFUND_REASON_CODES in
// supabase/functions/admin_cancel_order/index.ts — required by the
// backend when refunding a `ready`-stage order ("Refund anyway").
const REFUND_REASON_OPTIONS: { value: string; label: string }[] = [
  { value: 'customer_request', label: 'Customer request' },
  { value: 'restaurant_error', label: 'Restaurant error' },
  { value: 'quality_issue', label: 'Quality issue' },
  { value: 'out_of_stock', label: 'Out of stock' },
  { value: 'other', label: 'Other' },
];

type CancelOptions = {
  refundAmountCents?: number;
  refundReasonCode?: string;
};

type ItemWithModifiers = OrderItem & {
  modifiers: { option_name: string }[];
};

type FilterKey =
  | 'all'
  | 'pending_payment'
  | 'paid'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'payment_timeout';

// `preparing` and `ready` are kitchen-stage transitions, not admin-actionable,
// and roll up under `All` here. See foundation audit (#83) in
// developer/design/dialtone-admin/INTEGRATION.md.
//
// `payment_timeout` is a virtual filter that surfaces auto-swept stale
// pending_payment rows (cancellation_reason='payment_timeout', set by
// dispatch_pending_payment_sweeper — #187). Distinct from manually-
// cancelled orders so operators can spot pending-payment funnel issues
// without scanning the full Cancelled list.
const FILTERS: { key: FilterKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'pending_payment', label: 'Pending' },
  { key: 'paid', label: 'Paid' },
  { key: 'completed', label: 'Completed' },
  { key: 'failed', label: 'Failed' },
  { key: 'cancelled', label: 'Cancelled' },
  { key: 'payment_timeout', label: 'Timed out' },
];

const FULFILLMENT_ICON: Record<Fulfillment, string> = {
  pickup: '🛍',  dine_in: '🍽',  delivery: '🛵',
};

const GRID_TEMPLATE = '70px 1fr 50px 90px 140px 110px';

const ROW_FORMATTER = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

/** YYYY-MM-DD in the restaurant's wall-clock day. */
function restaurantLocalToday(tz: string | null | undefined): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || undefined,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/** Same-day check using the restaurant's IANA tz. */
function isSameRestaurantDay(iso: string, tz: string | null | undefined, today: string): boolean {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || undefined,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso)) === today;
}

/**
 * Order history page — today's orders only, with realtime updates.
 * Owners and managers can cancel non-terminal orders from the detail panel.
 */
export function OrdersPage() {
  const { restaurant, staffRole } = useAuth();
  const tz = restaurant?.timezone ?? null;
  const restaurantId = restaurant?.id ?? null;
  // Demo hygiene (#428): hide orders created before this cutoff.
  const cutoff = restaurant?.demo_orders_hidden_before ?? null;

  // Kept as state (not memo) so a tablet left open past midnight rolls over
  // to the new restaurant-local day without a manual refresh.
  const [today, setToday] = useState<string>(() => restaurantLocalToday(tz));

  useEffect(() => {
    function refresh() {
      const next = restaurantLocalToday(tz);
      setToday((curr) => (curr === next ? curr : next));
    }
    refresh();
    const interval = window.setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [tz]);

  const [orders, setOrders] = useState<Order[]>([]);
  const [statusFilter, setStatusFilter] = useState<FilterKey>('all');
  const [selected, setSelected] = useState<Order | null>(null);
  const [items, setItems] = useState<ItemWithModifiers[]>([]);
  const [carrierDelivery, setCarrierDelivery] = useState<CarrierDelivery | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!restaurantId) return;
    setLoading(true);

    const dayStart = new Date(`${today}T00:00:00Z`);
    const windowStart = new Date(dayStart.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const windowEnd = new Date(dayStart.getTime() + 48 * 60 * 60 * 1000).toISOString();

    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .gte('created_at', windowStart)
      .lt('created_at', windowEnd)
      .order('order_number', { ascending: false });

    if (error) {
      console.error('[orders] load failed', error);
      setLoadError('Could not load orders. Please try again.');
      setLoading(false);
      return;
    }

    const rows = (data ?? []).filter(
      (o) => isSameRestaurantDay(o.created_at, tz, today) && isVisibleUnderCutoff(o.created_at, cutoff),
    );
    setLoadError(null);
    setOrders(rows);
    setLoading(false);
  }, [restaurantId, tz, today, cutoff]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!restaurantId) return;

    const channel = supabase
      .channel(`admin-orders-${restaurantId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          filter: `restaurant_id=eq.${restaurantId}`,
          schema: 'public',
          table: 'orders',
        },
        (payload) => {
          if (payload.eventType === 'DELETE') {
            const deleted = payload.old as Order;
            setOrders((curr) => curr.filter((o) => o.id !== deleted.id));
            setSelected((curr) => (curr?.id === deleted.id ? null : curr));
            return;
          }

          const incoming = payload.new as Order;
          if (!isSameRestaurantDay(incoming.created_at, tz, today)) return;
          if (!isVisibleUnderCutoff(incoming.created_at, cutoff)) return;

          setOrders((curr) => {
            const idx = curr.findIndex((o) => o.id === incoming.id);
            if (idx === -1) return [incoming, ...curr].sort((a, b) => b.order_number - a.order_number);
            const next = curr.slice();
            next[idx] = incoming;
            return next;
          });
          setSelected((curr) => (curr?.id === incoming.id ? incoming : curr));
        },
      )
      .subscribe();

    return () => { void supabase.removeChannel(channel); };
  }, [restaurantId, tz, today, cutoff]);

  const refreshCarrierDelivery = useCallback(async (orderId: string) => {
    const { data } = await supabase
      .from('carrier_deliveries')
      .select('provider, status, dasher_name, dasher_phone, pickup_eta, dropoff_eta, tracking_url, actual_fee_cents, marked_up_fee_cents')
      .eq('order_id', orderId)
      .maybeSingle();
    setCarrierDelivery((data as CarrierDelivery | null) ?? null);
  }, []);

  // Load items + modifiers when an order is selected.
  useEffect(() => {
    if (!selected) {
      setItems([]);
      setCarrierDelivery(null);
      return;
    }
    supabase
      .from('order_items')
      .select('*, modifiers:order_item_modifiers(option_name)')
      .eq('order_id', selected.id)
      .order('sort_order')
      .then(({ data }) => setItems((data ?? []) as ItemWithModifiers[]));
    // Carrier delivery — only fetched for delivery orders to keep the
    // panel quiet for pickup/dine_in. RLS policy on carrier_deliveries
    // scopes to active staff of the order's restaurant.
    if (selected.fulfillment === 'delivery') {
      void refreshCarrierDelivery(selected.id);
    } else {
      setCarrierDelivery(null);
    }
  }, [selected, refreshCarrierDelivery]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: orders.length };
    for (const o of orders) {
      c[o.status] = (c[o.status] ?? 0) + 1;
      if (o.status === 'cancelled' && o.cancellation_reason === 'payment_timeout') {
        c['payment_timeout'] = (c['payment_timeout'] ?? 0) + 1;
      }
    }
    return c;
  }, [orders]);

  const filteredOrders = useMemo(() => {
    if (statusFilter === 'all') return orders;
    if (statusFilter === 'payment_timeout') {
      return orders.filter(
        (o) => o.status === 'cancelled' && o.cancellation_reason === 'payment_timeout',
      );
    }
    return orders.filter((o) => o.status === statusFilter);
  }, [orders, statusFilter]);

  // Action handlers. Cancel + resend payment link are stubbed until
  // #86 / #87 ship; resend SMS hits the live admin_resend_sms function.
  // Confirmation + the DoorDash-fee warning now live in CancelOrderDialog,
  // which also collects the staged refund amount + reason (#380) and passes
  // them here as `opts`.
  const handleCancel = async (
    order: Order,
    opts: CancelOptions = {},
  ): Promise<ActionResult> => {
    const { data: sessionData } = await supabase.auth.getSession();
    const accessToken = sessionData.session?.access_token;
    if (!accessToken) {
      return { ok: false, message: 'Not signed in. Please sign in again.' };
    }
    try {
      const res = await fetch(`${FUNCTIONS_URL}/admin_cancel_order`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          order_id: order.id,
          ...(opts.refundAmountCents !== undefined
            ? { refund_amount_cents: opts.refundAmountCents }
            : {}),
          ...(opts.refundReasonCode
            ? { refund_reason_code: opts.refundReasonCode }
            : {}),
        }),
      });
      const json = (await res.json()) as {
        status: string;
        message?: string;
        refund?: { amount_cents: number } | null;
        carrier_cancel?: {
          mode: 'live' | 'mock' | 'noop' | 'error';
          cancellation_fee_cents: number | null;
        };
      };
      if (res.ok && json.status === 'ok') {
        const refundNote = json.refund
          ? ` Refund of ${formatCents(json.refund.amount_cents)} issued.`
          : '';
        const carrierFeeNote =
          json.carrier_cancel?.cancellation_fee_cents != null &&
          json.carrier_cancel.cancellation_fee_cents > 0
            ? ` DoorDash cancellation fee: ${formatCents(json.carrier_cancel.cancellation_fee_cents)}.`
            : '';
        const carrierErrNote =
          json.carrier_cancel?.mode === 'error'
            ? ' DoorDash cancel API call failed — please verify in the DoorDash dashboard and cancel manually if needed.'
            : '';
        return {
          ok: true,
          message: `Order cancelled.${refundNote}${carrierFeeNote}${carrierErrNote}`,
        };
      }
      return { ok: false, message: json.message ?? `Cancel failed (${res.status}).` };
    } catch (e) {
      console.error('[orders] cancel failed', e);
      return { ok: false, message: 'Cancel failed — network or server error.' };
    }
  };

  const handleResendPaymentLink = async (order: Order): Promise<ActionResult> => {
    const { data: sessionData } = await supabase.auth.getSession();
    const accessToken = sessionData.session?.access_token;
    if (!accessToken) {
      return { ok: false, message: 'Not signed in. Please sign in again.' };
    }
    try {
      const res = await fetch(`${FUNCTIONS_URL}/admin_resend_payment_link`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ order_id: order.id }),
      });
      const json = (await res.json()) as { status: string; message?: string };
      if (res.ok && json.status === 'ok') {
        return { ok: true, message: 'Payment link sent.' };
      }
      return { ok: false, message: json.message ?? `Resend failed (${res.status}).` };
    } catch (e) {
      console.error('[orders] resend payment link failed', e);
      return { ok: false, message: 'Resend failed — network or server error.' };
    }
  };

  // #329 — recover from post-charge carrier accept failures. Stuck shape:
  // order.status='paid' + fulfillment='delivery' + (no carrier_deliveries
  // row OR carrier_deliveries.status='quote'). Hits the admin retry
  // function which builds a fresh quote (if needed) and re-runs accept.
  const handleRetryCarrierDispatch = async (order: Order): Promise<ActionResult> => {
    const { data: sessionData } = await supabase.auth.getSession();
    const accessToken = sessionData.session?.access_token;
    if (!accessToken) {
      return { ok: false, message: 'Not signed in. Please sign in again.' };
    }
    try {
      const res = await fetch(`${FUNCTIONS_URL}/admin_retry_carrier_dispatch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ order_id: order.id }),
      });
      const json = (await res.json()) as {
        status: string;
        message?: string;
        mode?: 'live' | 'mock' | 'replay' | 'no_op';
      };
      if (res.ok && json.status === 'ok') {
        await refreshCarrierDelivery(order.id);
        const msg =
          json.mode === 'no_op'
            ? 'Delivery is already past the quote stage — no retry needed.'
            : 'DoorDash delivery accepted.';
        return { ok: true, message: msg };
      }
      return { ok: false, message: json.message ?? `Retry failed (${res.status}).` };
    } catch (e) {
      console.error('[orders] retry carrier dispatch failed', e);
      return { ok: false, message: 'Retry failed — network or server error.' };
    }
  };

  const handleResendSms = async (order: Order): Promise<ActionResult> => {
    const { data: sessionData } = await supabase.auth.getSession();
    const accessToken = sessionData.session?.access_token;
    if (!accessToken) {
      return { ok: false, message: 'Not signed in. Please sign in again.' };
    }
    try {
      const res = await fetch(`${FUNCTIONS_URL}/admin_resend_sms`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ order_id: order.id }),
      });
      const json = (await res.json()) as { status: string; message?: string };
      if (res.ok && json.status === 'ok') {
        return { ok: true, message: 'SMS sent.' };
      }
      return { ok: false, message: json.message ?? `Resend failed (${res.status}).` };
    } catch (e) {
      console.error('[orders] resend SMS failed', e);
      return { ok: false, message: 'Resend failed — network or server error.' };
    }
  };

  const canCancel = staffRole ? canCancelOrder(staffRole) : false;

  return (
    <div className="flex h-full">
      {/* Left: header + pills + table. Hidden on mobile when an order is
          selected — the detail aside takes the viewport. md+ always shows
          both side-by-side. */}
      <div
        className={
          (selected ? 'hidden md:flex' : 'flex') +
          ' flex-1 flex-col overflow-hidden'
        }
      >
        <div className="flex flex-col gap-4 border-b border-stone-200 px-4 py-4 md:px-6 md:py-5 dark:border-white/10">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl font-medium tracking-tight text-stone-900 dark:text-stone-100">Orders</h1>
              <p className="mt-0.5 text-sm text-stone-500 dark:text-stone-500">
                {orders.length} {orders.length === 1 ? 'order' : 'orders'} today
              </p>
            </div>
            <Link to="/orders/new">
              <Button size="sm">
                <span className="mr-1.5 inline-flex">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                </span>
                Create Order
              </Button>
            </Link>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {FILTERS.map(({ key, label }) => {
              const active = statusFilter === key;
              const count = counts[key] ?? 0;
              return (
                <button
                  key={key}
                  onClick={() => setStatusFilter(key)}
                  className={
                    active
                      ? 'inline-flex items-center gap-1.5 rounded-md bg-stone-900 px-3 py-2 text-xs font-medium text-stone-50 transition-colors md:px-2.5 md:py-1 dark:bg-stone-100 dark:text-stone-900'
                      : 'inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-2 text-xs font-medium text-stone-600 ring-1 ring-stone-300 transition-colors hover:bg-stone-100 hover:text-stone-900 md:px-2.5 md:py-1 dark:bg-stone-900 dark:text-stone-400 dark:ring-stone-800 dark:hover:bg-stone-800 dark:hover:text-stone-200'
                  }
                >
                  {label}
                  <span className={active ? 'tabular-nums text-stone-400 dark:text-stone-500' : 'tabular-nums text-stone-500 dark:text-stone-600'}>
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 overflow-auto px-4 py-4 md:px-6 md:py-5">
          {loading ? (
            <LoadingState message="Loading today's orders..." />
          ) : loadError ? (
            <ErrorState message={loadError} onRetry={() => void load()} />
          ) : filteredOrders.length === 0 ? (
            <EmptyState message="No orders match this filter." />
          ) : (
            <div className="overflow-hidden rounded-xl border border-stone-200 bg-white dark:border-stone-800 dark:bg-stone-900">
              {/* Column headers — desktop only; mobile rows are self-labeling. */}
              <div
                className="hidden items-center gap-3 border-b border-stone-200 bg-stone-50 px-4 py-2.5 text-[11px] font-medium uppercase tracking-wider text-stone-500 md:grid dark:border-stone-800 dark:bg-stone-900/80"
                style={{ gridTemplateColumns: GRID_TEMPLATE }}
              >
                <div>Order</div>
                <div>Customer</div>
                <div className="text-center" title="Order type">Type</div>
                <div className="text-right">Total</div>
                <div>Status</div>
                <div>Date</div>
              </div>

              <div>
                {filteredOrders.map((order, idx) => {
                  const isSelected = order.id === selected?.id;
                  const isLast = idx === filteredOrders.length - 1;
                  return (
                    <div
                      key={order.id}
                      onClick={() => setSelected(order)}
                      // Mobile: flex column, three stacked sub-rows. Desktop:
                      // single grid row with the original six columns. Inner
                      // wrappers use `md:contents` to disappear into the grid
                      // on desktop so DOM order = column order.
                      className={
                        'flex cursor-pointer flex-col gap-1.5 px-4 py-3 text-sm transition-colors ' +
                        'md:grid md:items-center md:gap-3 md:grid-cols-[70px_1fr_50px_90px_140px_110px] ' +
                        (!isLast ? 'border-b border-stone-200/70 dark:border-stone-800/60 ' : '') +
                        (isSelected
                          ? 'bg-stone-100 border-l-2 border-l-[var(--brand-primary)] pl-[14px] dark:bg-stone-800/60'
                          : 'hover:bg-stone-50 dark:hover:bg-stone-800/30')
                      }
                    >
                      <div className="flex items-center gap-3 md:contents">
                        <div className="font-mono text-sm font-medium text-stone-700 tabular-nums dark:text-stone-300">
                          #{String(order.order_number).padStart(3, '0')}
                        </div>
                        <div className="min-w-0 flex-1 truncate text-stone-900 dark:text-stone-100">
                          {order.customer_name ?? order.customer_phone}
                        </div>
                      </div>

                      <div className="flex items-center gap-3 md:contents">
                        <div
                          className="text-stone-500 md:text-center"
                          title={order.fulfillment}
                          aria-label={order.fulfillment}
                        >
                          <span className="text-base">{FULFILLMENT_ICON[order.fulfillment]}</span>
                        </div>
                        <div className="font-medium tabular-nums text-stone-900 md:text-right dark:text-stone-100">
                          {formatCents(order.total_cents)}
                        </div>
                        <div className="ml-auto md:ml-0">
                          <OrderStatusBadge status={order.status} />
                        </div>
                      </div>

                      <div className="text-xs text-stone-500">
                        {ROW_FORMATTER.format(new Date(order.created_at))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Right: detail panel. On mobile, only rendered when an order is
          selected — takes the full viewport with a back button. On desktop,
          always present as a 360px side rail (shows empty state when nothing
          is selected). */}
      <aside
        className={
          (selected ? 'flex' : 'hidden md:flex') +
          ' w-full shrink-0 flex-col overflow-auto border-l border-stone-200 bg-stone-100 p-4 md:w-[360px] md:p-5 dark:border-white/10 dark:bg-stone-950'
        }
      >
        {selected && (
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="mb-3 inline-flex items-center gap-1 self-start rounded-md px-2 py-2 text-sm text-stone-600 transition-colors hover:text-stone-900 md:hidden dark:text-stone-400 dark:hover:text-stone-200"
          >
            <span aria-hidden="true">←</span>
            Back to orders
          </button>
        )}
        <OrderDetailPanel
          order={selected}
          items={items}
          carrierDelivery={carrierDelivery}
          canCancel={canCancel}
          onCancel={handleCancel}
          onResendPaymentLink={handleResendPaymentLink}
          onResendSms={handleResendSms}
          onRetryCarrierDispatch={handleRetryCarrierDispatch}
        />
      </aside>
    </div>
  );
}

interface OrderDetailPanelProps {
  order: Order | null;
  items: ItemWithModifiers[];
  carrierDelivery: CarrierDelivery | null;
  canCancel: boolean;
  onCancel: (order: Order, opts?: CancelOptions) => Promise<ActionResult>;
  onResendPaymentLink: (order: Order) => Promise<ActionResult>;
  onResendSms: (order: Order) => Promise<ActionResult>;
  onRetryCarrierDispatch: (order: Order) => Promise<ActionResult>;
}

function OrderDetailPanel({
  order,
  items,
  carrierDelivery,
  canCancel,
  onCancel,
  onResendPaymentLink,
  onResendSms,
  onRetryCarrierDispatch,
}: OrderDetailPanelProps) {
  const [copied, setCopied] = useState(false);
  const [shortCodeCopied, setShortCodeCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionResult | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);

  // Reset the copy-confirmation checkmark when a different order is selected,
  // otherwise the green check from order A briefly shows on order B's button.
  useEffect(() => {
    setCopied(false);
    setFeedback(null);
    setCancelOpen(false);
  }, [order?.id]);

  // Auto-dismiss feedback banners after 4s.
  useEffect(() => {
    if (!feedback) return;
    const t = window.setTimeout(() => setFeedback(null), 4000);
    return () => window.clearTimeout(t);
  }, [feedback]);

  const runAction = async (
    fn: (o: Order) => Promise<ActionResult>,
  ): Promise<ActionResult | undefined> => {
    if (!order || busy) return undefined;
    setBusy(true);
    try {
      const result = await fn(order);
      setFeedback(result);
      return result;
    } finally {
      setBusy(false);
    }
  };

  if (!order) {
    return (
      <div className="rounded-xl border border-dashed border-stone-300 p-12 text-center dark:border-stone-800">
        <div className="mb-3 flex justify-center text-stone-400 dark:text-stone-700">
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
        <p className="text-sm text-stone-500">Select an order to view details</p>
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

  // #328 — copy the full customer-facing receipt page URL so operators
  // can paste it into Slack / chat. Same origin as the admin app
  // (both apps live at admin[-staging].dialtone.menu), so
  // `window.location.origin` is the correct base.
  const copyShortCodeUrl = async () => {
    if (!order.payment_short_code) return;
    try {
      const url = `${window.location.origin}/p/${order.payment_short_code}`;
      await navigator.clipboard.writeText(url);
      setShortCodeCopied(true);
      setTimeout(() => setShortCodeCopied(false), 1500);
    } catch (e) {
      console.error('Copy failed', e);
    }
  };

  const isPending = order.status === 'pending_payment';
  const showCancel = canCancel && CANCELLABLE_STATUSES.includes(order.status);

  // #329 — stuck-state detection. After Stripe webhook flips the order to
  // 'paid', stripe_webhook calls acceptCarrierDelivery; if that throws,
  // the order stays at paid + delivery with either no carrier_deliveries
  // row (page-load quote never ran) or status='quote' (accept failed).
  // Either shape means the customer paid but DoorDash never confirmed —
  // surface a Retry banner so staff can recover without a manual SQL fix.
  const carrierDispatchStuck =
    order.status === 'paid' &&
    order.fulfillment === 'delivery' &&
    (carrierDelivery === null || carrierDelivery.status === 'quote');

  return (
    <div className="overflow-hidden rounded-xl border border-stone-200 bg-white dark:border-stone-800 dark:bg-stone-900">
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-stone-200 px-5 py-4 dark:border-stone-800">
        <div className="min-w-0">
          <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-stone-500">
            Order
          </div>
          <div className="flex items-baseline gap-2">
            <span className="font-mono text-2xl font-medium tabular-nums text-stone-900 dark:text-stone-50">
              #{String(order.order_number).padStart(3, '0')}
            </span>
          </div>
          <button
            onClick={copyOrderId}
            className="mt-1 inline-flex items-center gap-1 text-[11px] text-stone-500 transition-colors hover:text-stone-800 dark:text-stone-600 dark:hover:text-stone-400"
            title={`Copy full ID: ${order.id}`}
          >
            <span className="font-sans">ID:</span>
            <span className="font-mono">{order.id.slice(0, 8)}…</span>
            {copied ? (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-emerald-600 dark:text-emerald-400">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
          </button>
          {/* #328 — payment link short code, with copy-to-clipboard.
              Only shown while the order is pending payment; once paid,
              the /p/<short_code> page no longer renders order data and
              the link would be a dead end. */}
          {isPending && order.payment_short_code && (
            <button
              onClick={copyShortCodeUrl}
              className="mt-1 inline-flex items-center gap-1 text-[11px] text-stone-500 transition-colors hover:text-stone-800 dark:text-stone-600 dark:hover:text-stone-400"
              title={`Copy payment link: ${window.location.origin}/p/${order.payment_short_code}`}
            >
              <span className="font-sans">Link:</span>
              <span className="font-mono">/p/{order.payment_short_code}</span>
              {shortCodeCopied ? (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-emerald-600 dark:text-emerald-400">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              ) : (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                </svg>
              )}
            </button>
          )}
        </div>
        <OrderStatusBadge status={order.status} size="lg" />
      </div>

      {/* Items */}
      <div className="px-5 py-4">
        <div className="mb-2 text-[10px] font-medium uppercase tracking-wider text-stone-500">
          Items
        </div>
        {items.length === 0 ? (
          <p className="text-xs text-stone-500">No items.</p>
        ) : (
          <div className="space-y-1.5">
            {items.map((item) => {
              const modifierLabels = item.modifiers
                .map((m) => m.option_name)
                .filter((s) => s && s.length > 0);
              return (
                <div key={item.id}>
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <div className="min-w-0 flex-1">
                      <span className="mr-2 tabular-nums text-stone-500">{item.quantity}×</span>
                      <span className="text-stone-900 dark:text-stone-100">{item.name}</span>
                    </div>
                    <span className="tabular-nums text-stone-700 dark:text-stone-300">{formatCents(item.line_total_cents)}</span>
                  </div>
                  {modifierLabels.length > 0 && (
                    <div className="ml-6 mt-0.5 text-xs text-stone-500">
                      {modifierLabels.join(', ')}
                    </div>
                  )}
                  {item.notes?.trim() && (
                    <div className="ml-6 mt-0.5 text-xs italic text-stone-600 dark:text-stone-400">
                      {item.notes}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Totals */}
      <div className="space-y-1 border-t border-stone-200 bg-stone-50 px-5 py-3 dark:border-stone-800 dark:bg-stone-950/40">
        <div className="flex justify-between text-xs text-stone-600 dark:text-stone-400">
          <span>Subtotal</span>
          <span className="tabular-nums">{formatCents(order.subtotal_cents)}</span>
        </div>
        {order.discount_cents > 0 && (
          <div className="flex justify-between text-xs text-stone-600 dark:text-stone-400">
            <span>{discountLineLabel(order.discount_type, order.discount_bps)}</span>
            <span className="tabular-nums">-{formatCents(order.discount_cents)}</span>
          </div>
        )}
        {order.tax_cents > 0 && (
          <div className="flex justify-between text-xs text-stone-600 dark:text-stone-400">
            <span>Tax</span>
            <span className="tabular-nums">{formatCents(order.tax_cents)}</span>
          </div>
        )}
        {order.delivery_fee_cents > 0 && (
          <div className="flex justify-between text-xs text-stone-600 dark:text-stone-400">
            <span>Delivery fee</span>
            <span className="tabular-nums">{formatCents(order.delivery_fee_cents)}</span>
          </div>
        )}
        {order.tip_cents > 0 && (
          <div className="flex justify-between text-xs text-stone-600 dark:text-stone-400">
            <span>Tip</span>
            <span className="tabular-nums">{formatCents(order.tip_cents)}</span>
          </div>
        )}
        {order.carrier_tip_cents != null && order.carrier_tip_cents > 0 && (
          <div className="flex justify-between text-xs text-stone-600 dark:text-stone-400">
            <span>Driver tip</span>
            <span className="tabular-nums">{formatCents(order.carrier_tip_cents)}</span>
          </div>
        )}
        <div className="flex justify-between border-t border-stone-200 pt-2 text-sm font-medium text-stone-900 dark:border-stone-800 dark:text-stone-100">
          <span>Total</span>
          <span className="tabular-nums">{formatCents(order.total_cents)}</span>
        </div>
      </div>

      {/* #329 — stuck-state banner for paid delivery orders where the
          post-charge carrier accept never landed. Replaces the carrier
          section (which would otherwise be empty / stuck at 'Quoted'). */}
      {carrierDispatchStuck && (
        <CarrierDispatchStuckBanner
          order={order}
          busy={busy}
          onRetry={() => void runAction(onRetryCarrierDispatch)}
        />
      )}

      {/* Carrier delivery (DoorDash). Only rendered when a
          carrier_deliveries row exists for this order, and we're not
          in the stuck-state above (the banner replaces it). */}
      {carrierDelivery && !carrierDispatchStuck && (
        <div className="border-t border-stone-200 px-5 py-4 dark:border-stone-800">
          <div className="mb-2 flex items-center justify-between">
            <div className="text-[10px] font-medium uppercase tracking-wider text-stone-500">
              Delivery via {CARRIER_PROVIDER_LABEL[carrierDelivery.provider]}
            </div>
            <span className="rounded-md bg-stone-100 px-2 py-0.5 text-[10px] font-medium text-stone-700 dark:bg-stone-800 dark:text-stone-300">
              {carrierStatusLabel(carrierDelivery.status)}
            </span>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
            {carrierDelivery.dasher_name && (
              <>
                <dt className="text-stone-500">Dasher</dt>
                <dd className="text-right text-stone-800 dark:text-stone-200">
                  {carrierDelivery.dasher_name}
                </dd>
              </>
            )}
            {carrierDelivery.dasher_phone && (
              <>
                <dt className="text-stone-500">Dasher phone</dt>
                <dd className="text-right tabular-nums text-stone-800 dark:text-stone-200">
                  <a href={`tel:${carrierDelivery.dasher_phone}`} className="hover:text-[var(--brand-primary)]">
                    {formatPhoneE164(carrierDelivery.dasher_phone)}
                  </a>
                </dd>
              </>
            )}
            {carrierDelivery.pickup_eta && (
              <>
                <dt className="text-stone-500">Pickup ETA</dt>
                <dd className="text-right text-xs text-stone-700 dark:text-stone-300">
                  {ROW_FORMATTER.format(new Date(carrierDelivery.pickup_eta))}
                </dd>
              </>
            )}
            {carrierDelivery.dropoff_eta && (
              <>
                <dt className="text-stone-500">Dropoff ETA</dt>
                <dd className="text-right text-xs text-stone-700 dark:text-stone-300">
                  {ROW_FORMATTER.format(new Date(carrierDelivery.dropoff_eta))}
                </dd>
              </>
            )}
            {carrierDelivery.tracking_url && (
              <>
                <dt className="text-stone-500">Tracking</dt>
                <dd className="text-right text-xs">
                  <a
                    href={carrierDelivery.tracking_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[var(--brand-primary)] underline hover:opacity-80"
                  >
                    Open
                  </a>
                </dd>
              </>
            )}
            {carrierDelivery.actual_fee_cents != null && (
              <>
                <dt className="text-stone-500">Carrier fee (raw)</dt>
                <dd className="text-right tabular-nums text-stone-800 dark:text-stone-200">
                  {formatCents(carrierDelivery.actual_fee_cents)}
                </dd>
              </>
            )}
            {carrierDelivery.marked_up_fee_cents != null &&
              carrierDelivery.marked_up_fee_cents !== carrierDelivery.actual_fee_cents && (
                <>
                  <dt className="text-stone-500">Charged to customer</dt>
                  <dd className="text-right tabular-nums text-stone-800 dark:text-stone-200">
                    {formatCents(carrierDelivery.marked_up_fee_cents)}
                  </dd>
                </>
              )}
          </dl>
        </div>
      )}

      {/* Metadata */}
      <div className="border-t border-stone-200 px-5 py-4 dark:border-stone-800">
        <div className="mb-2 text-[10px] font-medium uppercase tracking-wider text-stone-500">
          Details
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-stone-500">Customer</dt>
          <dd className="text-right text-stone-800 dark:text-stone-200">{order.customer_name ?? '—'}</dd>

          <dt className="text-stone-500">Phone</dt>
          <dd className="text-right tabular-nums text-stone-800 dark:text-stone-200">
            <a href={`tel:${order.customer_phone}`} className="hover:text-[var(--brand-primary)]">
              {formatPhoneE164(order.customer_phone)}
            </a>
          </dd>

          <dt className="text-stone-500">Type</dt>
          <dd className="text-right capitalize text-stone-800 dark:text-stone-200">
            {order.fulfillment === 'dine_in' ? 'Dine-in' : order.fulfillment.charAt(0).toUpperCase() + order.fulfillment.slice(1)}
          </dd>

          <dt className="text-stone-500">Source</dt>
          <dd className="text-right capitalize text-stone-800 dark:text-stone-200">{order.source}</dd>

          <dt className="text-stone-500">Created</dt>
          <dd className="text-right text-xs text-stone-600 dark:text-stone-400">
            {ROW_FORMATTER.format(new Date(order.created_at))}
          </dd>

          {/* #149 dine-in metadata. Each row only renders when the
              column is set, so the metadata block stays compact for
              ordinary ASAP pickup orders. Read-only here for v1; an
              editable variant for staff at seating is a follow-up. */}
          {order.target_serve_time && (
            <>
              <dt className="text-stone-500">Serve at</dt>
              <dd className="text-right text-xs text-stone-700 dark:text-stone-300">
                {ROW_FORMATTER.format(new Date(order.target_serve_time))}
              </dd>
            </>
          )}
          {order.table_number && (
            <>
              <dt className="text-stone-500">Table</dt>
              <dd className="text-right text-stone-800 dark:text-stone-200">{order.table_number}</dd>
            </>
          )}
          {order.dine_in_arrive_at && (
            <>
              <dt className="text-stone-500">Arrived</dt>
              <dd className="text-right text-xs text-stone-600 dark:text-stone-400">
                {ROW_FORMATTER.format(new Date(order.dine_in_arrive_at))}
              </dd>
            </>
          )}

          {order.notes?.trim() && (
            <>
              <dt className="text-stone-500">Notes</dt>
              <dd className="text-right whitespace-pre-wrap text-stone-800 dark:text-stone-200">{order.notes}</dd>
            </>
          )}

          {/* Cancellation reason (#187 sweeper sets 'payment_timeout';
              manual cancels via admin_cancel_order leave it null). */}
          {order.status === 'cancelled' && order.cancellation_reason && (
            <>
              <dt className="text-stone-500">Cancel reason</dt>
              <dd className="text-right text-xs text-stone-700 dark:text-stone-300">
                {order.cancellation_reason === 'payment_timeout'
                  ? 'Payment timeout (auto)'
                  : order.cancellation_reason}
              </dd>
            </>
          )}
        </dl>
      </div>

      {/* Feedback banner — shown briefly after an action completes. */}
      {feedback && (
        <div
          className={
            'border-t px-5 py-2 text-xs ' +
            (feedback.ok
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300'
              : 'border-red-200 bg-red-50 text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300')
          }
          role="status"
        >
          {feedback.message}
        </div>
      )}

      {/* Actions */}
      <div className="flex gap-2 border-t border-stone-200 px-5 py-3 dark:border-stone-800">
        {isPending ? (
          <button
            onClick={() => void runAction(onResendPaymentLink)}
            disabled={busy}
            className="min-h-11 flex-1 rounded-md bg-amber-500 px-3 py-2 text-xs font-medium text-amber-950 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-60 md:min-h-0"
          >
            Resend payment link
          </button>
        ) : (
          <button
            onClick={() => void runAction(onResendSms)}
            disabled={busy}
            className="min-h-11 flex-1 rounded-md bg-stone-200 px-3 py-2 text-xs font-medium text-stone-800 ring-1 ring-stone-300 transition-colors hover:bg-stone-300 disabled:cursor-not-allowed disabled:opacity-60 md:min-h-0 dark:bg-stone-800 dark:text-stone-200 dark:ring-stone-700 dark:hover:bg-stone-700"
          >
            Resend SMS
          </button>
        )}
        {showCancel && (
          <button
            onClick={() => setCancelOpen(true)}
            disabled={busy}
            className="min-h-11 flex-1 rounded-md px-3 py-2 text-xs font-medium text-red-700 ring-1 ring-red-200 transition-colors hover:bg-red-50 hover:text-red-800 disabled:cursor-not-allowed disabled:opacity-60 md:min-h-0 dark:text-red-400 dark:ring-red-950 dark:hover:bg-red-950/40 dark:hover:text-red-300"
          >
            Cancel order
          </button>
        )}
      </div>

      {showCancel && (
        <CancelOrderDialog
          open={cancelOpen}
          order={order}
          carrierDelivery={carrierDelivery}
          busy={busy}
          onClose={() => setCancelOpen(false)}
          onConfirm={async (opts) => {
            const result = await runAction((o) => onCancel(o, opts));
            // Keep the dialog open if the cancel failed so the operator
            // can read the error and retry; close on success.
            if (result?.ok) setCancelOpen(false);
          }}
        />
      )}
    </div>
  );
}

/**
 * Staged cancel/refund dialog (#380). The refund default tracks how far
 * the order has progressed — mirroring the server logic in
 * admin_cancel_order so the operator sees the same decision the backend
 * will make, and can override it:
 *
 *   - pending_payment / cash → no Stripe refund possible (never charged /
 *     handled at counter). Plain cancel.
 *   - paid → full refund, no amount editing (Stage 1: "Cancel & full refund").
 *   - preparing → full refund by default, amount is editable down for a
 *     partial (Stage 2).
 *   - ready → NO refund by default; "Refund anyway" reveals an amount +
 *     a required reason (Stage 3).
 */
function CancelOrderDialog({
  open,
  order,
  carrierDelivery,
  busy,
  onClose,
  onConfirm,
}: {
  open: boolean;
  order: Order;
  carrierDelivery: CarrierDelivery | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (opts: CancelOptions) => void | Promise<void>;
}) {
  const orderTag = `#${String(order.order_number).padStart(3, '0')}`;
  const carrierActive =
    carrierDelivery !== null &&
    !CARRIER_TERMINAL_STATUSES.has(carrierDelivery.status);

  // A Stripe refund is only possible on a card order that's actually been
  // charged. pending_payment was never charged; cash is reconciled at the
  // counter.
  const refundEligible =
    order.payment_method === 'card' &&
    (order.status === 'paid' ||
      order.status === 'preparing' ||
      order.status === 'ready');
  const isReady = order.status === 'ready';
  const isPaidStage = order.status === 'paid';

  // "Refund anyway" toggle — only meaningful on the ready stage where the
  // default is no refund.
  const [refundAnyway, setRefundAnyway] = useState(false);
  // Dollar-string the operator edits (preparing partials + ready refunds).
  const [amountStr, setAmountStr] = useState('');
  const [reasonCode, setReasonCode] = useState('');

  // Reset whenever the dialog opens for a (possibly different) order.
  useEffect(() => {
    if (!open) return;
    setRefundAnyway(false);
    setReasonCode('');
    setAmountStr((order.total_cents / 100).toFixed(2));
  }, [open, order.id, order.total_cents]);

  if (!open) return null;

  const parsedCents = Math.round((Number.parseFloat(amountStr) || 0) * 100);
  const amountValid =
    Number.isFinite(parsedCents) && parsedCents >= 0 && parsedCents <= order.total_cents;

  // Does this confirm carry a refund, and is the amount editable?
  const willRefund = isReady ? refundAnyway : isPaidStage ? true : refundEligible;
  const amountEditable = refundEligible && willRefund && !isPaidStage;
  // Reason is required only for a ready-stage "refund anyway" (mirrors the
  // backend's refund_reason_required gate).
  const reasonRequired = isReady && refundAnyway && parsedCents > 0;

  const effectiveAmountCents = isPaidStage
    ? order.total_cents
    : amountEditable
      ? parsedCents
      : willRefund
        ? order.total_cents
        : 0;

  const blocked =
    busy ||
    (amountEditable && !amountValid) ||
    (reasonRequired && !reasonCode);

  const confirmLabel = !refundEligible
    ? 'Cancel order'
    : willRefund && effectiveAmountCents > 0
      ? `Cancel & refund ${formatCents(effectiveAmountCents)}`
      : 'Cancel order (no refund)';

  const handleConfirm = () => {
    if (blocked) return;
    const opts: CancelOptions = {};
    // Only send refund_amount_cents when it differs from the backend
    // default, OR when we need to force the ready-stage "refund anyway".
    // Paid/preparing default to full server-side; sending the explicit
    // amount is harmless and keeps the UI authoritative.
    if (refundEligible) {
      opts.refundAmountCents = effectiveAmountCents;
      if (effectiveAmountCents > 0 && reasonCode) {
        opts.refundReasonCode = reasonCode;
      }
    }
    void onConfirm(opts);
  };

  return (
    <Modal open={open} onClose={onClose} title={`Cancel order ${orderTag}`}>
      <div className="space-y-4 text-sm text-stone-700 dark:text-stone-300">
        {carrierActive && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
            This order has an active DoorDash delivery. Cancelling also
            cancels it with DoorDash, which typically incurs a ~$5.00 fee
            once a Dasher is dispatched (more after pickup). The exact fee
            appears in the confirmation.
          </div>
        )}

        {!refundEligible ? (
          <p className="text-stone-600 dark:text-stone-400">
            {order.payment_method === 'cash'
              ? 'Cash order — any refund is handled at the counter. This just cancels the order.'
              : 'The customer was never charged, so there is nothing to refund.'}
          </p>
        ) : isPaidStage ? (
          <p>
            A <span className="font-medium">full refund</span> of{' '}
            <span className="font-medium tabular-nums">
              {formatCents(order.total_cents)}
            </span>{' '}
            will be issued to the customer.
          </p>
        ) : !isReady ? (
          // preparing — full default, editable down for a partial.
          <div className="space-y-2">
            <p>
              The kitchen has started this order. A full refund is the
              default — adjust below for a partial refund.
            </p>
            <RefundAmountField
              amountStr={amountStr}
              setAmountStr={setAmountStr}
              maxCents={order.total_cents}
              valid={amountValid}
            />
          </div>
        ) : (
          // ready — no refund by default; opt in.
          <div className="space-y-3">
            <p>
              This order is ready for pickup/handoff. By default{' '}
              <span className="font-medium">no refund</span> is issued.
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={refundAnyway}
                onChange={(e) => setRefundAnyway(e.target.checked)}
                className="h-4 w-4 rounded border-stone-300 dark:border-stone-700"
              />
              Refund anyway
            </label>
            {refundAnyway && (
              <div className="space-y-3 border-l-2 border-stone-200 pl-3 dark:border-stone-700">
                <RefundAmountField
                  amountStr={amountStr}
                  setAmountStr={setAmountStr}
                  maxCents={order.total_cents}
                  valid={amountValid}
                />
                <div>
                  <label className="mb-1 block text-xs font-medium text-stone-600 dark:text-stone-400">
                    Reason {reasonRequired && <span className="text-red-600">*</span>}
                  </label>
                  <select
                    value={reasonCode}
                    onChange={(e) => setReasonCode(e.target.value)}
                    className="w-full rounded-md border border-stone-300 bg-white px-2 py-1.5 text-sm dark:border-stone-700 dark:bg-stone-800"
                  >
                    <option value="">Select a reason…</option>
                    {REFUND_REASON_OPTIONS.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            onClick={onClose}
            disabled={busy}
            className="min-h-9 rounded-md px-3 py-2 text-xs font-medium text-stone-600 ring-1 ring-stone-300 transition-colors hover:bg-stone-100 disabled:opacity-60 dark:text-stone-300 dark:ring-stone-700 dark:hover:bg-stone-800"
          >
            Keep order
          </button>
          <button
            onClick={handleConfirm}
            disabled={blocked}
            className="min-h-9 rounded-md bg-red-600 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Dollar-amount input for partial / refund-anyway refunds. */
function RefundAmountField({
  amountStr,
  setAmountStr,
  maxCents,
  valid,
}: {
  amountStr: string;
  setAmountStr: (v: string) => void;
  maxCents: number;
  valid: boolean;
}) {
  return (
    <div>
      <label className="mb-1 block text-xs font-medium text-stone-600 dark:text-stone-400">
        Refund amount (max {formatCents(maxCents)})
      </label>
      <div className="relative">
        <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-sm text-stone-400">
          $
        </span>
        <input
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0"
          max={(maxCents / 100).toFixed(2)}
          value={amountStr}
          onChange={(e) => setAmountStr(e.target.value)}
          className="w-full rounded-md border border-stone-300 bg-white py-1.5 pl-6 pr-2 text-sm tabular-nums dark:border-stone-700 dark:bg-stone-800"
        />
      </div>
      {!valid && (
        <p className="mt-1 text-xs text-red-600">
          Enter an amount between $0.00 and {formatCents(maxCents)}.
        </p>
      )}
    </div>
  );
}

function CarrierDispatchStuckBanner({
  order,
  busy,
  onRetry,
}: {
  order: Order;
  busy: boolean;
  onRetry: () => void | Promise<void>;
}) {
  const orderTag = `#${String(order.order_number).padStart(3, '0')}`;
  return (
    <div
      role="alert"
      className="border-t border-amber-200 bg-amber-50 px-5 py-4 dark:border-amber-900/50 dark:bg-amber-950/30"
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-amber-900 dark:text-amber-100">
            DoorDash dispatch needs retry
          </div>
          <p className="mt-1 text-xs text-amber-800 dark:text-amber-200/90">
            Order {orderTag} was paid, but DoorDash never confirmed the
            delivery. The kitchen will still see this order; tap Retry to
            ask DoorDash again. Safe to retry — duplicate dispatches are
            prevented server-side.
          </p>
          <div className="mt-3">
            <button
              onClick={() => void onRetry()}
              disabled={busy}
              className="inline-flex min-h-9 items-center rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-amber-700 dark:hover:bg-amber-600"
            >
              Retry DoorDash dispatch
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
