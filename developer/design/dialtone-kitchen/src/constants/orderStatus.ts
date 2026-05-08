/**
 * orderStatus.ts
 * ──────────────────────────────────────────────────────────────────
 * Single source of truth for every order status in DialTone.
 *
 * STATUS FLOW
 * ───────────
 *
 *  VOICE CALL PATH (AI phone ordering)
 *  ┌─────────────────────────────────────────────────────────────┐
 *  │  [call starts]                                              │
 *  │       │                                                     │
 *  │       ▼                                                     │
 *  │  pending_payment  ◄── AI finalises order, sends Stripe link │
 *  │       │                                                     │
 *  │       ├─── payment succeeds ──► paid                       │
 *  │       │                          │                         │
 *  │       │                          ▼                         │
 *  │       │                     confirmed ◄── kitchen ACKs     │
 *  │       │                          │                         │
 *  │       │                          ▼                         │
 *  │       │                     preparing ◄── cook starts      │
 *  │       │                          │                         │
 *  │       │                          ▼                         │
 *  │       │                       ready ◄── cook marks done    │
 *  │       │                          │                         │
 *  │       │              ┌───────────┴───────────┐             │
 *  │       │              ▼                       ▼             │
 *  │       │          completed             out_for_delivery    │
 *  │       │        (pickup done)         (driver dispatched)   │
 *  │       │                                      │             │
 *  │       │                                      ▼             │
 *  │       │                                  delivered         │
 *  │       │                                                     │
 *  │       ├─── payment fails ──► payment_failed                │
 *  │       │                          │                         │
 *  │       │                          └──► (retry or cancel)    │
 *  │       │                                                     │
 *  │       ├─── link expires ──► expired                        │
 *  │       │                                                     │
 *  │       └─── customer hangs up ──► abandoned                 │
 *  └─────────────────────────────────────────────────────────────┘
 *
 *  MANUAL / ADMIN PATH (walk-in / phone staff entry)
 *  ┌─────────────────────────────────────────────────────────────┐
 *  │  draft ──► confirmed ──► preparing ──► ready ──► completed  │
 *  └─────────────────────────────────────────────────────────────┘
 *
 *  TERMINAL STATUSES (no further transitions)
 *  completed · delivered · cancelled · abandoned · expired
 */

// ── Status string literals ────────────────────────────────────────

export const ORDER_STATUS = {
  // Pre-payment (voice path)
  PENDING_PAYMENT: 'pending_payment',
  PAYMENT_FAILED:  'payment_failed',
  EXPIRED:         'expired',

  // Pre-kitchen (admin / manual path)
  DRAFT:           'draft',

  // Kitchen lifecycle
  PAID:            'paid',        // payment confirmed, not yet ACK'd by kitchen
  CONFIRMED:       'confirmed',   // kitchen has acknowledged the order
  PREPARING:       'preparing',   // cook has started the ticket
  READY:           'ready',       // food is ready for pickup or handoff to driver

  // Fulfillment
  COMPLETED:       'completed',       // customer picked up
  OUT_FOR_DELIVERY:'out_for_delivery', // driver has the order
  DELIVERED:       'delivered',        // driver confirmed delivery

  // Terminal / exceptional
  CANCELLED:       'cancelled',
  ABANDONED:       'abandoned',  // call ended before payment
  REFUNDED:        'refunded',
} as const;

export type OrderStatus = typeof ORDER_STATUS[keyof typeof ORDER_STATUS];

// ── Status metadata dictionary ────────────────────────────────────
// Used by UI components, notifications, and logging.

export interface StatusMeta {
  /** Display label shown in UI */
  label:        string;
  /** Short description for tooltips / logs */
  description:  string;
  /** Who/what triggers this status */
  triggeredBy:  string;
  /** Which statuses can follow this one. Empty = terminal. */
  nextStatuses: OrderStatus[];
  /** Is this a terminal state (no further transitions)? */
  terminal:     boolean;
  /** Should this status appear on the Kitchen Display? */
  showOnKds:    boolean;
  /** Urgency level — drives KDS visual treatment */
  urgency:      'new' | 'active' | 'done' | 'alert' | 'none';
  /** CSS color token for this status */
  color:        'cyan' | 'amber' | 'green' | 'red' | 'muted' | 'white';
}

export const STATUS_META: Record<OrderStatus, StatusMeta> = {

  pending_payment: {
    label:        'Awaiting Payment',
    description:  'Order finalised by AI; Stripe payment link sent to customer via SMS. Waiting for payment.',
    triggeredBy:  'vapi_call_start Edge Function after finalize_order tool call',
    nextStatuses: ['paid', 'payment_failed', 'expired', 'abandoned'],
    terminal:     false,
    showOnKds:    false,
    urgency:      'none',
    color:        'muted',
  },

  payment_failed: {
    label:        'Payment Failed',
    description:  'Stripe reported a declined card or failed payment. A retry SMS is sent automatically.',
    triggeredBy:  'stripe_webhook Edge Function on payment_intent.payment_failed',
    nextStatuses: ['pending_payment', 'cancelled'],
    terminal:     false,
    showOnKds:    false,
    urgency:      'alert',
    color:        'red',
  },

  expired: {
    label:        'Link Expired',
    description:  'Stripe Checkout session expired before the customer paid (default: 30 minutes).',
    triggeredBy:  'stripe_webhook Edge Function on checkout.session.expired',
    nextStatuses: [],
    terminal:     true,
    showOnKds:    false,
    urgency:      'none',
    color:        'muted',
  },

  draft: {
    label:        'Draft',
    description:  'Order being built manually in the admin app. Not yet submitted to kitchen.',
    triggeredBy:  'Admin app — staff or manager creating a walk-in / phone order manually',
    nextStatuses: ['confirmed'],
    terminal:     false,
    showOnKds:    false,
    urgency:      'none',
    color:        'muted',
  },

  paid: {
    label:        'Paid — Incoming',
    description:  'Payment confirmed by Stripe. Order is firing to the Kitchen Display. Waiting for kitchen ACK.',
    triggeredBy:  'stripe_webhook Edge Function on checkout.session.completed',
    nextStatuses: ['confirmed', 'cancelled'],
    terminal:     false,
    showOnKds:    true,
    urgency:      'new',
    color:        'cyan',
  },

  confirmed: {
    label:        'Confirmed',
    description:  'Kitchen has acknowledged the order. It is in the queue.',
    triggeredBy:  'Kitchen Display — cook taps "Start Preparing" or auto-ACK after N seconds',
    nextStatuses: ['preparing', 'cancelled'],
    terminal:     false,
    showOnKds:    true,
    urgency:      'new',
    color:        'cyan',
  },

  preparing: {
    label:        'Preparing',
    description:  'Cook has started working the ticket.',
    triggeredBy:  'Kitchen Display — cook taps "Start Preparing"',
    nextStatuses: ['ready'],
    terminal:     false,
    showOnKds:    true,
    urgency:      'active',
    color:        'amber',
  },

  ready: {
    label:        'Ready',
    description:  'Food is ready. Waiting for pickup by customer or handoff to delivery driver.',
    triggeredBy:  'Kitchen Display — cook taps "Mark Ready"',
    nextStatuses: ['completed', 'out_for_delivery'],
    terminal:     false,
    showOnKds:    true,
    urgency:      'done',
    color:        'green',
  },

  completed: {
    label:        'Completed',
    description:  'Customer has picked up their order. Transaction closed.',
    triggeredBy:  'Admin app or Kitchen Display — staff taps "Complete Order"',
    nextStatuses: ['refunded'],
    terminal:     true,
    showOnKds:    false,
    urgency:      'none',
    color:        'muted',
  },

  out_for_delivery: {
    label:        'Out for Delivery',
    description:  'Driver has collected the order and is en route to the customer.',
    triggeredBy:  'Admin app — staff marks order handed to driver',
    nextStatuses: ['delivered'],
    terminal:     false,
    showOnKds:    true,
    urgency:      'active',
    color:        'amber',
  },

  delivered: {
    label:        'Delivered',
    description:  'Driver has confirmed delivery to the customer.',
    triggeredBy:  'Admin app or driver confirmation',
    nextStatuses: ['refunded'],
    terminal:     true,
    showOnKds:    false,
    urgency:      'none',
    color:        'muted',
  },

  cancelled: {
    label:        'Cancelled',
    description:  'Order cancelled by staff or manager. May trigger a Stripe refund if payment was captured.',
    triggeredBy:  'Admin app — manager or owner cancels order',
    nextStatuses: ['refunded'],
    terminal:     true,
    showOnKds:    false,
    urgency:      'none',
    color:        'red',
  },

  abandoned: {
    label:        'Abandoned',
    description:  'Call ended before payment was completed. No order was placed.',
    triggeredBy:  'vapi_call_start Edge Function on end-of-call-report with no payment',
    nextStatuses: [],
    terminal:     true,
    showOnKds:    false,
    urgency:      'none',
    color:        'muted',
  },

  refunded: {
    label:        'Refunded',
    description:  'Payment refunded via Stripe. Terminal state.',
    triggeredBy:  'Admin app — manager processes refund',
    nextStatuses: [],
    terminal:     true,
    showOnKds:    false,
    urgency:      'none',
    color:        'muted',
  },
};

// ── Helper functions ──────────────────────────────────────────────

/** Returns true if this status should display on the Kitchen Display */
export const isKdsStatus = (s: OrderStatus): boolean =>
  STATUS_META[s].showOnKds;

/** Returns valid next statuses for a given current status */
export const getNextStatuses = (s: OrderStatus): OrderStatus[] =>
  STATUS_META[s].nextStatuses;

/** Returns true if no further transitions are possible */
export const isTerminal = (s: OrderStatus): boolean =>
  STATUS_META[s].terminal;

/** Returns the KDS column for a status */
export const getKdsColumn = (s: OrderStatus): 'new' | 'preparing' | 'ready' | 'delivery' | null => {
  switch (s) {
    case 'paid':
    case 'confirmed':
      return 'new';
    case 'preparing':
      return 'preparing';
    case 'ready':
      return 'ready';
    case 'out_for_delivery':
      return 'delivery';
    default:
      return null;
  }
};

/** Returns urgency level based on elapsed minutes */
export const getTimerUrgency = (
  status: OrderStatus,
  elapsedMinutes: number,
): 'normal' | 'warning' | 'urgent' => {
  if (!isKdsStatus(status)) return 'normal';
  if (elapsedMinutes >= 20) return 'urgent';
  if (elapsedMinutes >= 12) return 'warning';
  return 'normal';
};
