# DialTone admin — Orders page integration

## Files

- **`OrdersPage.jsx`** — main component, drop into `apps/admin/src/pages/`
- **`OrdersPageDemo.jsx`** — example wiring with mock data for local dev

## Stack assumptions

- React 19 (your existing apps/admin)
- Tailwind CSS — uses the `zinc-*`, `amber-*`, `emerald-*`, `red-*` palettes
- No external icon library — SVGs are inlined to keep the dependency tree clean
- Order type icons are emoji (🛍 🍽 🛵). Swap for Lucide/Heroicons if you prefer

## Wire-up checklist

### 1. Data source

Replace the `orders` prop with a Supabase query. Recommended pattern using
your existing realtime setup:

```jsx
import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';

export function OrdersPageContainer() {
  const [orders, setOrders] = useState([]);
  const [selectedId, setSelectedId] = useState(null);

  useEffect(() => {
    // Initial fetch — today's orders
    supabase
      .from('orders')
      .select(`
        id, daily_number, daily_date, customer_name, customer_phone,
        order_type, source, subtotal_cents, tax_cents, total_cents,
        status, created_at,
        items:order_items(name, quantity, price_cents, modifiers)
      `)
      .eq('daily_date', new Date().toISOString().slice(0, 10))
      .order('daily_number', { ascending: false })
      .then(({ data }) => setOrders(data || []));

    // Realtime subscription
    const channel = supabase
      .channel('orders-admin')
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'orders' },
        (payload) => {
          // Patch local state based on payload.eventType
          // INSERT → prepend; UPDATE → replace; DELETE → filter out
        }
      )
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, []);

  return <OrdersPage orders={orders} selectedOrderId={selectedId} ... />;
}
```

### 2. Action handlers

Each handler hits your Cloudflare Worker. Suggested endpoints:

| Handler           | Method | Path                                |
|-------------------|--------|-------------------------------------|
| onCancelOrder     | POST   | `/orders/:id/cancel`                |
| onResendSms       | POST   | `/orders/:id/resend-receipt`        |
| onResendPayment   | POST   | `/orders/:id/resend-payment-link`   |
| onManualOrder     | —      | open a modal, don't navigate        |

The cancel endpoint should:

1. Update `orders.status = 'cancelled'` in Supabase
2. Issue a Stripe refund if `status` was `paid`
3. Send the customer a cancellation SMS via Telnyx
4. Notify the kitchen via realtime so the kitchen card updates

### 3. Daily number + UUID coexistence

The detail panel shows `#47` prominently with the truncated UUID below it as
a copy button. The full UUID is always available for Stripe lookups, support
tickets, and database queries — but it's never the primary identifier in the
UI.

URLs should still use the UUID: `/orders/474acc1e-87d5-49b3-a326-2a737d24acdd`.
The daily number is restaurant-scoped and day-scoped, so it's not stable
enough for routing.

### 4. Status filter URL persistence

Optional but nice: persist `statusFilter` to a URL search param so deep links
(`/orders?status=pending_payment`) work and refresh doesn't reset the view.
The current implementation uses local state only.

## Status filter pill set

Six pills, in order: **All / Pending / Paid / Completed / Failed / Cancelled**.

`paid` is a distinct pill — not merged under `completed` — because the lifecycle is
`pending_payment → paid → preparing → ready → completed`. "Customer paid, kitchen
hasn't started" is a real operational state worth filtering on, and the visual
collapse of paid/completed under one badge style does NOT imply they're the same
state in the data.

`preparing` and `ready` deliberately do NOT get pills — they're kitchen-stage
transitions surfaced on the kitchen tablet, not actionable for admin. Orders in
those states roll up under "All". Their badge styles are still defined in
`STATUS_CONFIG` so they render correctly when visible (rather than falling
through to the `cancelled` gray badge).

## Design decisions worth noting

- **Selected row**: amber left-border + slightly elevated background. The
  amber matches the kitchen card "needs action" accent for visual continuity.
- **Pending payment row hover**: reveals an inline resend button at the right
  edge. Keeps the most common admin action one click away without cluttering
  the default view.
- **Truncated UUID copy button**: shows a green checkmark for 1.5 seconds
  after copy. Small detail, but staff use this constantly when investigating
  Stripe charges.
- **Empty detail state**: a quiet placeholder rather than disappearing.
  Reduces layout shift and signals "select something" without being shouty.
- **Action button hierarchy**: Resend SMS / Resend payment link is the
  everyday action and gets the primary slot. Cancel is destructive and gets
  ghost styling — staff can't accidentally cancel by misclick.

## What's not in this version

- **Search/filter by customer or phone** — add a search input next to the
  filter pills when needed
- **Pagination** — current implementation shows all `orders` passed in. For
  high-volume restaurants, paginate at the query layer or add an "older
  orders" link
- **Date range picker** — `daily_date` defaults to today in the example
  query. A date picker for historical orders is a separate concern
- **Bulk actions** — checkboxes + bulk cancel/refund. Not common enough to
  bake into v1
- **Print receipt** — if the restaurant uses thermal printers, add a
  print button to the detail panel that generates an ESC/POS payload

## Accessibility notes

- All interactive elements are focusable buttons or anchors
- Status badges have sufficient contrast in the dark theme (verified
  against WCAG AA)
- The selected row has both a visual indicator (left border) and a
  background change so it's not color-dependent
- Order type icons have `aria-label` and `title` attributes so screen
  readers announce them properly
- Phone numbers are `tel:` links so they work on mobile admin views
