/**
 * KitchenTicket.tsx
 * ──────────────────────────────────────────────────────────────────
 * Single order ticket for the Kitchen Display System.
 *
 * Props:
 *   order          — KdsOrder object
 *   onAdvance      — called when cook taps the advance button
 *   className      — optional extra class names
 */

import { useCallback } from 'react';
import type { KdsOrder } from '../types/order';
import {
  ORDER_STATUS,
  STATUS_META,
  getNextStatuses,
} from '../constants/orderStatus';
import type { OrderStatus } from '../constants/orderStatus';
import { useElapsedTimer } from '../hooks/useElapsedTimer';
import styles from './KitchenTicket.module.css';

// ── Advance button label map ──────────────────────────────────────
const ADVANCE_LABEL: Partial<Record<OrderStatus, string>> = {
  [ORDER_STATUS.PAID]:      '→ Confirm Order',
  [ORDER_STATUS.CONFIRMED]: '→ Start Preparing',
  [ORDER_STATUS.PREPARING]: '→ Mark Ready',
  [ORDER_STATUS.READY]:     '✓ Complete Order',
  [ORDER_STATUS.OUT_FOR_DELIVERY]: '✓ Delivered',
};

// ── Sub-components ────────────────────────────────────────────────

function FulfillmentBadge({ type }: { type: KdsOrder['fulfillment'] }) {
  const labels: Record<KdsOrder['fulfillment'], string> = {
    pickup:   'Pickup',
    delivery: 'Delivery',
    dine_in:  'Dine In',
  };
  return (
    <span className={`${styles.fulfillment} ${styles[`fulfillment_${type}`]}`}>
      {labels[type]}
    </span>
  );
}

function AllergenFlag({ allergen, note }: { allergen: string; note: string }) {
  return (
    <div className={styles.allergenFlag} role="alert">
      <span className={styles.allergenIcon}>⚠</span>
      <span className={styles.allergenText}>
        {allergen.replace('_', ' ').toUpperCase()} — {note}
      </span>
    </div>
  );
}

function ItemRow({ item }: { item: KdsOrder['items'][number] }) {
  return (
    <div className={styles.orderItem}>
      <div className={styles.itemMain}>
        <span className={styles.itemQty}>{item.quantity}×</span>
        <span className={styles.itemName}>{item.name.toUpperCase()}</span>
      </div>

      {item.modifiers.length > 0 && (
        <div className={styles.modifiers}>
          {item.modifiers.map(mod => (
            <span key={mod.id} className={styles.modifier}>
              {mod.name}
              {mod.price_delta !== 0 && (
                <span className={styles.modifierPrice}>
                  {mod.price_delta > 0 ? '+' : ''}
                  {(mod.price_delta / 100).toFixed(2)}
                </span>
              )}
            </span>
          ))}
        </div>
      )}

      {item.special_instructions && (
        <div className={styles.specialNote} role="note">
          {item.special_instructions}
        </div>
      )}

      {item.allergen_flags.map((flag, i) => (
        <AllergenFlag key={i} allergen={flag.allergen} note={flag.note} />
      ))}
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────

interface KitchenTicketProps {
  order:      KdsOrder;
  onAdvance:  (orderId: string, nextStatus: OrderStatus) => void;
  className?: string;
}

export function KitchenTicket({ order, onAdvance, className = '' }: KitchenTicketProps) {
  // Use paid_at or confirmed_at or preparing_at as the start time
  const timerStart =
    order.preparing_at ?? order.confirmed_at ?? order.paid_at ?? order.created_at;

  const { display, urgency } = useElapsedTimer(timerStart, order.status);

  const nextStatuses  = getNextStatuses(order.status);
  const nextStatus    = nextStatuses[0] ?? null;
  const advanceLabel  = nextStatus ? (ADVANCE_LABEL[order.status] ?? `→ ${STATUS_META[nextStatus].label}`) : null;

  const handleAdvance = useCallback(() => {
    if (nextStatus) onAdvance(order.id, nextStatus);
  }, [nextStatus, order.id, onAdvance]);

  // Urgency class for the left accent bar and timer
  const urgencyClass = order.status === ORDER_STATUS.PAID || order.status === ORDER_STATUS.CONFIRMED
    ? styles.urgencyNew
    : urgency === 'urgent'
      ? styles.urgencyUrgent
      : urgency === 'warning'
        ? styles.urgencyWarning
        : styles.urgencyNormal;

  // Group items by category
  const itemsByCategory = order.items.reduce((acc, item) => {
    const cat = item.category || 'Other';
    if (!acc[cat]) acc[cat] = [];
    acc[cat].push(item);
    return acc;
  }, {} as Record<string, KdsOrder['items']>);

  return (
    <article
      className={`${styles.ticket} ${urgencyClass} ${className}`}
      aria-label={`Order #${order.order_number} for ${order.customer_name}`}
    >
      {/* ── Header ── */}
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <div className={styles.orderNum}>
            #{String(order.order_number).padStart(3, '0')}
            {order.status === ORDER_STATUS.PAID && (
              <span className={styles.newBadge}>NEW</span>
            )}
          </div>
          <div className={styles.customerName}>{order.customer_name.toUpperCase()}</div>
        </div>

        <div className={styles.headerRight}>
          <FulfillmentBadge type={order.fulfillment} />
          <div className={`${styles.timer} ${styles[`timer_${urgency}`]}`}>
            {order.status === ORDER_STATUS.READY ? 'READY' : display}
          </div>
          <div className={styles.itemCount}>{order.item_count} item{order.item_count !== 1 ? 's' : ''}</div>
        </div>
      </header>

      {/* ── Items ── */}
      <div className={styles.items}>
        {Object.entries(itemsByCategory).map(([category, items]) => (
          <div key={category} className={styles.categoryGroup}>
            {Object.keys(itemsByCategory).length > 1 && (
              <div className={styles.categoryLabel}>{category}</div>
            )}
            {items.map(item => (
              <ItemRow key={item.id} item={item} />
            ))}
          </div>
        ))}
      </div>

      {/* ── Footer ── */}
      <footer className={styles.footer}>
        <span className={styles.source}>
          {order.source === 'phone' ? '📞 Phone' : order.source === 'walk_in' ? '🚶 Walk-in' : '🌐 Online'}
        </span>

        {order.pickup_time && (
          <div className={styles.pickupTime}>
            <div className={styles.pickupLabel}>
              {order.fulfillment === 'delivery' ? 'Est. delivery' : 'Pickup'}
            </div>
            <div className={styles.pickupValue}>{order.pickup_time}</div>
          </div>
        )}
      </footer>

      {/* ── Advance button ── */}
      {advanceLabel && (
        <button
          className={`${styles.advanceBtn} ${order.status === ORDER_STATUS.READY ? styles.advanceBtnReady : ''}`}
          onClick={handleAdvance}
          aria-label={advanceLabel}
        >
          {advanceLabel}
        </button>
      )}
    </article>
  );
}

export default KitchenTicket;
