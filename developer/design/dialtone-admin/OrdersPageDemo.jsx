import React, { useState } from 'react';
import OrdersPage from './OrdersPage';

/**
 * Example wiring for OrdersPage. In production this is where you'd hook up
 * Supabase realtime subscriptions, Stripe webhooks, etc. The mock data below
 * mirrors the orders table schema for local development.
 */

const MOCK_ORDERS = [
  {
    id: '474acc1e-87d5-49b3-a326-2a737d24acdd',
    daily_number: 47,
    daily_date: '2026-05-08',
    customer_name: 'Steve',
    customer_phone: '+19016511398',
    order_type: 'pickup',
    source: 'voice',
    subtotal_cents: 2198,
    tax_cents: 225,
    total_cents: 2423,
    status: 'paid',
    items: [
      { name: 'Volcano Roll', quantity: 1, price_cents: 1599 },
      { name: 'Cucumber Roll', quantity: 1, price_cents: 599 },
    ],
    created_at: '2026-05-08T21:39:00-05:00',
  },
  {
    id: 'b1cbf31a-2c44-4ed8-9f12-c3e5a8b91234',
    daily_number: 46,
    daily_date: '2026-05-08',
    customer_name: 'Steve',
    customer_phone: '+19016511398',
    order_type: 'pickup',
    source: 'voice',
    subtotal_cents: 2799,
    tax_cents: 285,
    total_cents: 3084,
    status: 'completed',
    items: [
      { name: 'Spicy Tuna Roll', quantity: 2, price_cents: 1199 },
      { name: 'Edamame', quantity: 1, price_cents: 401 },
    ],
    created_at: '2026-05-08T10:20:00-05:00',
  },
  {
    id: '486ff6b9-aa12-4c8d-b7e3-12fa9c3b5678',
    daily_number: 45,
    daily_date: '2026-05-07',
    customer_name: 'Steve',
    customer_phone: '+19016511398',
    order_type: 'pickup',
    source: 'voice',
    subtotal_cents: 1799,
    tax_cents: 183,
    total_cents: 1982,
    status: 'pending_payment',
    items: [{ name: 'California Roll', quantity: 2, price_cents: 899 }],
    created_at: '2026-05-07T12:31:00-05:00',
  },
  {
    id: '3e0a3b95-bb33-4def-9abc-3456789abcde',
    daily_number: 44,
    daily_date: '2026-05-07',
    customer_name: 'Steve',
    customer_phone: '+19016511398',
    order_type: 'pickup',
    source: 'voice',
    subtotal_cents: 2098,
    tax_cents: 215,
    total_cents: 2313,
    status: 'failed',
    items: [
      { name: 'Dragon Roll', quantity: 1, price_cents: 1499 },
      { name: 'Miso Soup', quantity: 1, price_cents: 599 },
    ],
    created_at: '2026-05-07T18:46:00-05:00',
  },
  {
    id: 'c2655643-cc44-4567-89ab-4567890bcdef',
    daily_number: 43,
    daily_date: '2026-05-07',
    customer_name: 'Kevin',
    customer_phone: '+19015551234',
    order_type: 'pickup',
    source: 'voice',
    subtotal_cents: 1599,
    tax_cents: 164,
    total_cents: 1763,
    status: 'cancelled',
    items: [{ name: 'Salmon Nigiri', quantity: 3, price_cents: 533 }],
    created_at: '2026-05-07T16:20:00-05:00',
  },
  {
    id: 'cb6eb909-dd55-4678-9abc-5678901cdef0',
    daily_number: 42,
    daily_date: '2026-05-07',
    customer_name: 'Steve',
    customer_phone: '+19016511398',
    order_type: 'pickup',
    source: 'voice',
    subtotal_cents: 2399,
    tax_cents: 245,
    total_cents: 2644,
    status: 'completed',
    items: [
      { name: 'Rainbow Roll', quantity: 1, price_cents: 1799 },
      { name: 'Gyoza', quantity: 1, price_cents: 600 },
    ],
    created_at: '2026-05-07T17:14:00-05:00',
  },
];

export default function OrdersPageDemo() {
  const [selectedOrderId, setSelectedOrderId] = useState(MOCK_ORDERS[0].id);
  const [orders, setOrders] = useState(MOCK_ORDERS);

  const handleCancelOrder = (id) => {
    if (!confirm('Cancel this order? The customer will be notified.')) return;
    setOrders((prev) =>
      prev.map((o) => (o.id === id ? { ...o, status: 'cancelled' } : o))
    );
  };

  const handleResendSms = (id) => {
    console.log('Resend SMS for order', id);
    // In production: call your worker endpoint to re-send the receipt SMS
  };

  const handleResendPayment = (id) => {
    console.log('Resend payment link for order', id);
    // In production: call Stripe to issue a fresh payment link, then SMS it
  };

  const handleManualOrder = () => {
    console.log('Open manual order modal');
  };

  return (
    <OrdersPage
      orders={orders}
      selectedOrderId={selectedOrderId}
      onSelectOrder={setSelectedOrderId}
      onCancelOrder={handleCancelOrder}
      onResendSms={handleResendSms}
      onResendPayment={handleResendPayment}
      onManualOrder={handleManualOrder}
    />
  );
}
