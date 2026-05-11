import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { canCancelOrder } from '../../lib/role';
import { formatCents, formatDateTime } from '../../lib/format';
import { Button } from '../../components/ui/button';
import { OrderStatusBadge } from '../../components/ui/badge';
import { Spinner } from '../../components/ui/spinner';

type Order = Database['public']['Tables']['orders']['Row'];
type OrderStatus = Database['public']['Enums']['order_status'];
type Fulfillment = Database['public']['Enums']['fulfillment_type'];
type OrderItem = Database['public']['Tables']['order_items']['Row'];

const CANCELLABLE: OrderStatus[] = ['paid', 'preparing', 'ready'];

type FilterKey = 'all' | 'pending_payment' | 'paid' | 'completed' | 'failed' | 'cancelled';

// `preparing` and `ready` are kitchen-stage transitions, not admin-actionable,
// and roll up under `All` here. See foundation audit (#83) in
// developer/design/dialtone-admin/INTEGRATION.md.
const FILTERS: { key: FilterKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'pending_payment', label: 'Pending' },
  { key: 'paid', label: 'Paid' },
  { key: 'completed', label: 'Completed' },
  { key: 'failed', label: 'Failed' },
  { key: 'cancelled', label: 'Cancelled' },
];

const FULFILLMENT_ICON: Record<Fulfillment, string> = {
  pickup: '🛍',
  delivery: '🛵',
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

/** Same-day check using the restaurant's IANA tz, with the restaurant's "today" memoized at fetch time. */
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
  const [items, setItems] = useState<OrderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState(false);

  const load = useCallback(async () => {
    if (!restaurantId) return;
    setLoading(true);

    // Fetch all orders whose created_at falls in the restaurant-local day.
    // The DB column is UTC, so we widen the window to today ± 1 day in UTC
    // and filter in JS by the tz-aware day match — covers every UTC day
    // that could contain a restaurant-local "today" timestamp.
    const dayStart = new Date(`${today}T00:00:00Z`);
    const windowStart = new Date(dayStart.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const windowEnd = new Date(dayStart.getTime() + 48 * 60 * 60 * 1000).toISOString();

    const { data } = await supabase
      .from('orders')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .gte('created_at', windowStart)
      .lt('created_at', windowEnd)
      .order('order_number', { ascending: false });

    const rows = (data ?? []).filter((o) => isSameRestaurantDay(o.created_at, tz, today));
    setOrders(rows);
    setLoading(false);
  }, [restaurantId, tz, today]);

  useEffect(() => { void load(); }, [load]);

  // Realtime subscription on orders for this restaurant.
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
  }, [restaurantId, tz, today]);

  // Load items when an order is selected.
  useEffect(() => {
    if (!selected) { setItems([]); return; }
    supabase
      .from('order_items')
      .select('*')
      .eq('order_id', selected.id)
      .order('sort_order')
      .then(({ data }) => setItems(data ?? []));
  }, [selected]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: orders.length };
    for (const o of orders) c[o.status] = (c[o.status] ?? 0) + 1;
    return c;
  }, [orders]);

  const filteredOrders = useMemo(() => {
    if (statusFilter === 'all') return orders;
    return orders.filter((o) => o.status === statusFilter);
  }, [orders, statusFilter]);

  const cancelOrder = async (order: Order) => {
    setCancelling(true);
    await supabase
      .from('orders')
      .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
      .eq('id', order.id);
    setCancelling(false);
    setSelected(null);
    void load();
  };

  const canCancel = staffRole && canCancelOrder(staffRole);

  return (
    <div className="flex h-full">
      {/* Left: header + pills + table */}
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="flex flex-col gap-4 border-b border-white/10 px-6 py-5">
          {/* Page header */}
          <div className="flex items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl font-medium tracking-tight text-stone-100">Orders</h1>
              <p className="mt-0.5 text-sm text-stone-500">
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
                Manual order
              </Button>
            </Link>
          </div>

          {/* Filter pills */}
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
                      ? 'inline-flex items-center gap-1.5 rounded-md bg-stone-100 px-2.5 py-1 text-xs font-medium text-stone-900 transition-colors'
                      : 'inline-flex items-center gap-1.5 rounded-md bg-stone-900 px-2.5 py-1 text-xs font-medium text-stone-400 ring-1 ring-stone-800 transition-colors hover:bg-stone-800 hover:text-stone-200'
                  }
                >
                  {label}
                  <span className={active ? 'tabular-nums text-stone-500' : 'tabular-nums text-stone-600'}>
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Table */}
        <div className="flex-1 overflow-auto px-6 py-5">
          {loading ? (
            <div className="flex h-full items-center justify-center">
              <Spinner size="lg" />
            </div>
          ) : filteredOrders.length === 0 ? (
            <div className="rounded-xl border border-stone-800 bg-stone-900/50 p-12 text-center">
              <p className="text-sm text-stone-500">No orders match this filter.</p>
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-stone-800 bg-stone-900">
              {/* Column header */}
              <div
                className="grid items-center gap-3 border-b border-stone-800 bg-stone-900/80 px-4 py-2.5 text-[11px] font-medium uppercase tracking-wider text-stone-500"
                style={{ gridTemplateColumns: GRID_TEMPLATE }}
              >
                <div>Order</div>
                <div>Customer</div>
                <div className="text-center" title="Order type">Type</div>
                <div className="text-right">Total</div>
                <div>Status</div>
                <div>Date</div>
              </div>

              {/* Rows */}
              <div>
                {filteredOrders.map((order, idx) => {
                  const isSelected = order.id === selected?.id;
                  const isLast = idx === filteredOrders.length - 1;
                  return (
                    <div
                      key={order.id}
                      onClick={() => setSelected(order)}
                      className={
                        'grid cursor-pointer items-center gap-3 px-4 py-3 text-sm transition-colors ' +
                        (!isLast ? 'border-b border-stone-800/60 ' : '') +
                        (isSelected
                          ? 'bg-stone-800/60 border-l-2 border-l-amber-500 pl-[14px]'
                          : 'hover:bg-stone-800/30')
                      }
                      style={{ gridTemplateColumns: GRID_TEMPLATE }}
                    >
                      <div className="font-mono text-sm font-medium text-stone-300 tabular-nums">
                        #{String(order.order_number).padStart(3, '0')}
                      </div>
                      <div className="truncate text-stone-100">
                        {order.customer_name ?? order.customer_phone}
                      </div>
                      <div
                        className="text-center text-stone-500"
                        title={order.fulfillment}
                        aria-label={order.fulfillment}
                      >
                        <span className="text-base">{FULFILLMENT_ICON[order.fulfillment]}</span>
                      </div>
                      <div className="text-right font-medium tabular-nums text-stone-100">
                        {formatCents(order.total_cents)}
                      </div>
                      <div>
                        <OrderStatusBadge status={order.status} />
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

      {/* Right: existing detail panel — replaced in #85 */}
      {selected && (
        <aside className="w-96 shrink-0 overflow-auto border-l border-white/10 bg-stone-900 p-6 space-y-5">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-xs uppercase tracking-wide text-stone-500">Order</p>
              <p className="font-mono text-sm text-stone-300">{selected.id}</p>
            </div>
            <button
              onClick={() => setSelected(null)}
              className="text-stone-500 hover:text-stone-300"
              aria-label="Close"
            >
              ✕
            </button>
          </div>

          <div className="space-y-2 text-sm">
            <Row label="Status"><OrderStatusBadge status={selected.status} /></Row>
            <Row label="Customer">{selected.customer_name ?? '—'}</Row>
            <Row label="Phone">{selected.customer_phone}</Row>
            <Row label="Type" capitalize>{selected.fulfillment}</Row>
            <Row label="Source" capitalize>{selected.source}</Row>
            <Row label="Created">{formatDateTime(selected.created_at)}</Row>
            {selected.notes && <Row label="Notes">{selected.notes}</Row>}
          </div>

          <div>
            <p className="mb-2 text-xs uppercase tracking-wide text-stone-500">Items</p>
            {items.length === 0 ? (
              <p className="text-xs text-stone-500">No items.</p>
            ) : (
              <div className="space-y-1">
                {items.map((item) => (
                  <div key={item.id} className="flex justify-between text-sm">
                    <span className="text-stone-300">
                      {item.quantity > 1 && <span className="mr-1 text-stone-500">{item.quantity}×</span>}
                      {item.name}
                    </span>
                    <span className="text-stone-400">{formatCents(item.line_total_cents)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-1 border-t border-white/10 pt-3 text-sm">
            <div className="flex justify-between text-stone-400">
              <span>Subtotal</span><span>{formatCents(selected.subtotal_cents)}</span>
            </div>
            {selected.tax_cents > 0 && (
              <div className="flex justify-between text-stone-400">
                <span>Tax</span><span>{formatCents(selected.tax_cents)}</span>
              </div>
            )}
            {selected.delivery_fee_cents > 0 && (
              <div className="flex justify-between text-stone-400">
                <span>Delivery fee</span><span>{formatCents(selected.delivery_fee_cents)}</span>
              </div>
            )}
            {selected.tip_cents > 0 && (
              <div className="flex justify-between text-stone-400">
                <span>Tip</span><span>{formatCents(selected.tip_cents)}</span>
              </div>
            )}
            <div className="flex justify-between font-medium text-stone-100">
              <span>Total</span><span>{formatCents(selected.total_cents)}</span>
            </div>
          </div>

          {selected.status === 'cancelled' && selected.paid_at && (
            <div className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              This order was paid. Refund must be processed manually in Stripe.
            </div>
          )}

          {canCancel && CANCELLABLE.includes(selected.status) && (
            <Button
              variant="danger"
              className="w-full"
              loading={cancelling}
              onClick={() => cancelOrder(selected)}
            >
              Cancel order
            </Button>
          )}
        </aside>
      )}
    </div>
  );
}

function Row({
  label,
  children,
  capitalize,
}: {
  label: string;
  children: React.ReactNode;
  capitalize?: boolean;
}) {
  return (
    <div className="flex justify-between gap-4">
      <span className="text-stone-500">{label}</span>
      <span className={`text-right text-stone-200 ${capitalize ? 'capitalize' : ''}`}>{children}</span>
    </div>
  );
}
