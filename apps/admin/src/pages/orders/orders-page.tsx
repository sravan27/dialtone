import { useCallback, useEffect, useState } from 'react';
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
type OrderItem = Database['public']['Tables']['order_items']['Row'];

const PAGE_SIZE = 25;

const CANCELLABLE: OrderStatus[] = ['paid', 'preparing', 'ready'];

const STATUS_OPTIONS: { value: OrderStatus | ''; label: string }[] = [
  { value: '', label: 'All statuses' },
  { value: 'pending_payment', label: 'Pending Payment' },
  { value: 'paid', label: 'Paid' },
  { value: 'preparing', label: 'Preparing' },
  { value: 'ready', label: 'Ready' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'failed', label: 'Failed' },
];

/**
 * Order history page with filter bar, paginated list, and a detail panel.
 * Owners and managers can cancel non-terminal orders from the detail panel.
 */
export function OrdersPage() {
  const { restaurant, staffRole } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [statusFilter, setStatusFilter] = useState<OrderStatus | ''>('');
  const [selected, setSelected] = useState<Order | null>(null);
  const [items, setItems] = useState<OrderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState(false);

  const load = useCallback(async () => {
    if (!restaurant) return;
    setLoading(true);

    let query = supabase
      .from('orders')
      .select('*', { count: 'exact' })
      .eq('restaurant_id', restaurant.id)
      .order('created_at', { ascending: false })
      .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);

    if (statusFilter) {
      query = query.eq('status', statusFilter);
    }

    const { data, count } = await query;
    setOrders(data ?? []);
    setTotal(count ?? 0);
    setLoading(false);
  }, [restaurant, page, statusFilter]);

  useEffect(() => { load(); }, [load]);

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

  const cancelOrder = async (order: Order) => {
    setCancelling(true);
    await supabase
      .from('orders')
      .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
      .eq('id', order.id);
    setCancelling(false);
    setSelected(null);
    load();
  };

  const totalPages = Math.ceil(total / PAGE_SIZE);
  const canCancel = staffRole && canCancelOrder(staffRole);

  return (
    <div className="flex h-full">
      {/* Left: list */}
      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Toolbar */}
        <div className="flex items-center gap-3 border-b border-white/10 px-6 py-4">
          <h1 className="mr-auto text-xl font-semibold text-stone-100">Orders</h1>
          <select
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value as OrderStatus | ''); setPage(0); }}
            className="rounded-lg border border-white/10 bg-stone-900 px-3 py-1.5 text-sm text-stone-100 focus:outline-none focus:ring-1 focus:ring-emerald-500"
          >
            {STATUS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
          <Link to="/orders/new">
            <Button size="sm">+ Manual Order</Button>
          </Link>
        </div>

        {/* List */}
        <div className="flex-1 overflow-auto">
          {loading ? (
            <div className="flex h-full items-center justify-center">
              <Spinner size="lg" />
            </div>
          ) : orders.length === 0 ? (
            <p className="px-6 py-12 text-sm text-stone-500">No orders found.</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-stone-950">
                <tr className="border-b border-white/10 text-left text-xs uppercase tracking-wide text-stone-500">
                  <th className="px-6 py-3">Order</th>
                  <th className="px-6 py-3">Customer</th>
                  <th className="px-6 py-3">Type</th>
                  <th className="px-6 py-3">Total</th>
                  <th className="px-6 py-3">Status</th>
                  <th className="px-6 py-3">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {orders.map((order) => (
                  <tr
                    key={order.id}
                    onClick={() => setSelected(order)}
                    className={`cursor-pointer transition-colors hover:bg-white/5 ${
                      selected?.id === order.id ? 'bg-white/5' : ''
                    }`}
                  >
                    <td className="px-6 py-3 font-mono text-xs text-stone-400">
                      {order.id.slice(0, 8)}…
                    </td>
                    <td className="px-6 py-3 text-stone-200">
                      {order.customer_name ?? order.customer_phone}
                    </td>
                    <td className="px-6 py-3 capitalize text-stone-400">{order.fulfillment}</td>
                    <td className="px-6 py-3 text-stone-200">{formatCents(order.total_cents)}</td>
                    <td className="px-6 py-3">
                      <OrderStatusBadge status={order.status} />
                    </td>
                    <td className="px-6 py-3 text-xs text-stone-500">
                      {formatDateTime(order.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-white/10 px-6 py-3">
            <span className="text-xs text-stone-500">
              {total} orders · page {page + 1} of {totalPages}
            </span>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                ← Prev
              </Button>
              <Button size="sm" variant="ghost" disabled={page >= totalPages - 1} onClick={() => setPage((p) => p + 1)}>
                Next →
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Right: detail panel */}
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

          {/* Items */}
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

          {/* Totals */}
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

          {/* Refund banner for paid cancelled orders */}
          {selected.status === 'cancelled' && selected.paid_at && (
            <div className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              This order was paid. Refund must be processed manually in Stripe.
            </div>
          )}

          {/* Cancel button */}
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

/** Simple key–value row for the detail panel. */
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
