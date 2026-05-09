/**
 * KitchenBoard.tsx
 * ──────────────────────────────────────────────────────────────────
 * Full kitchen display board with New / Preparing / Ready columns.
 * Connects to Supabase Realtime for live order updates.
 *
 * Usage:
 *   <KitchenBoard restaurantId="uuid" />
 */

import { useState, useEffect, useCallback } from 'react';
import { createClient } from '@supabase/supabase-js';
import type { KdsOrder } from '../types/order';
import type { OrderStatus } from '../constants/orderStatus';
import {
  ORDER_STATUS,
  STATUS_META,
  getKdsColumn,
  getTimerUrgency,
} from '../constants/orderStatus';
import { KitchenTicket } from './KitchenTicket';
import styles from './KitchenBoard.module.css';

// ── Supabase client ───────────────────────────────────────────────
const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL as string,
  import.meta.env.VITE_SUPABASE_ANON_KEY as string,
);

// ── Column config ─────────────────────────────────────────────────
const COLUMNS = [
  { id: 'new',      label: 'New',      statuses: [ORDER_STATUS.PAID, ORDER_STATUS.CONFIRMED] },
  { id: 'preparing',label: 'Preparing',statuses: [ORDER_STATUS.PREPARING] },
  { id: 'ready',    label: 'Ready',    statuses: [ORDER_STATUS.READY, ORDER_STATUS.OUT_FOR_DELIVERY] },
] as const;

// ── Helper: map DB row → KdsOrder ─────────────────────────────────
function toKdsOrder(row: Record<string, unknown>): KdsOrder {
  const status = row.status as OrderStatus;
  const paidAt = row.paid_at as string | null;
  const confirmedAt = row.confirmed_at as string | null;
  const preparingAt = row.preparing_at as string | null;

  const startTime = preparingAt ?? confirmedAt ?? paidAt ?? (row.created_at as string);
  const elapsedMs = Date.now() - new Date(startTime).getTime();
  const elapsedSeconds = Math.floor(elapsedMs / 1000);
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);

  const items = (row.order_items as Record<string, unknown>[]) ?? [];
  const hasAllergens     = items.some((i: Record<string, unknown>) =>
    Array.isArray(i.allergen_flags) && (i.allergen_flags as unknown[]).length > 0);
  const hasSpecialNotes  = items.some((i: Record<string, unknown>) => !!i.special_instructions);
  const kdsColumn        = getKdsColumn(status) ?? 'new';
  const timerUrgency     = getTimerUrgency(status, elapsedMinutes);

  return {
    ...(row as unknown as KdsOrder),
    elapsed_seconds:   elapsedSeconds,
    timer_urgency:     timerUrgency,
    kds_column:        kdsColumn,
    has_allergens:     hasAllergens,
    has_special_notes: hasSpecialNotes,
    item_count:        items.length,
    items:             items as KdsOrder['items'],
  };
}

// ── KDS statuses to subscribe to ─────────────────────────────────
const KDS_STATUSES = [
  ORDER_STATUS.PAID,
  ORDER_STATUS.CONFIRMED,
  ORDER_STATUS.PREPARING,
  ORDER_STATUS.READY,
  ORDER_STATUS.OUT_FOR_DELIVERY,
];

// ── Component ─────────────────────────────────────────────────────

interface KitchenBoardProps {
  restaurantId: string;
}

export function KitchenBoard({ restaurantId }: KitchenBoardProps) {
  const [orders, setOrders]       = useState<KdsOrder[]>([]);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading]     = useState(true);
  const [clock, setClock]         = useState('');

  // Live clock
  useEffect(() => {
    const tick = () =>
      setClock(new Date().toLocaleTimeString('en-US', {
        hour: '2-digit', minute: '2-digit', second: '2-digit'
      }));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  // Initial load
  useEffect(() => {
    const load = async () => {
      const { data, error } = await supabase
        .from('orders')
        .select(`
          *,
          order_items (
            id, menu_item_id, name, quantity,
            unit_price, line_total, modifiers,
            special_instructions, allergen_flags, category
          )
        `)
        .eq('restaurant_id', restaurantId)
        .in('status', KDS_STATUSES)
        .order('created_at', { ascending: true });

      if (!error && data) {
        setOrders(data.map(toKdsOrder));
      }
      setLoading(false);
    };
    load();
  }, [restaurantId]);

  // Realtime subscription
  useEffect(() => {
    const channel = supabase
      .channel(`kds:${restaurantId}`)
      .on(
        'postgres_changes',
        {
          event:  '*',
          schema: 'public',
          table:  'orders',
          filter: `restaurant_id=eq.${restaurantId}`,
        },
        (payload) => {
          const row = payload.new as Record<string, unknown>;
          const status = row?.status as OrderStatus | undefined;

          if (payload.eventType === 'DELETE' || !status || !KDS_STATUSES.includes(status)) {
            // Remove from board if terminal or deleted
            setOrders(prev => prev.filter(o => o.id !== (payload.old as {id:string}).id));
            return;
          }

          const updated = toKdsOrder(row);
          setOrders(prev => {
            const idx = prev.findIndex(o => o.id === updated.id);
            if (idx === -1) {
              // New order — play alert sound if browser allows
              try { new Audio('/sounds/new-order.mp3').play(); } catch {}
              return [updated, ...prev];
            }
            const next = [...prev];
            next[idx] = updated;
            return next;
          });
        }
      )
      .subscribe(status => setConnected(status === 'SUBSCRIBED'));

    return () => { supabase.removeChannel(channel); };
  }, [restaurantId]);

  // Advance order status
  const handleAdvance = useCallback(async (orderId: string, nextStatus: OrderStatus) => {
    // Optimistic update
    setOrders(prev => {
      const updated = prev.map(o => {
        if (o.id !== orderId) return o;
        const now = new Date().toISOString();
        return toKdsOrder({
          ...o,
          status:       nextStatus,
          confirmed_at: nextStatus === ORDER_STATUS.CONFIRMED ? now : o.confirmed_at,
          preparing_at: nextStatus === ORDER_STATUS.PREPARING  ? now : o.preparing_at,
          ready_at:     nextStatus === ORDER_STATUS.READY       ? now : o.ready_at,
          completed_at: nextStatus === ORDER_STATUS.COMPLETED   ? now : o.completed_at,
        });
      });
      // Remove completed/terminal orders after animation
      return updated.filter(o => KDS_STATUSES.includes(o.status as typeof KDS_STATUSES[number]));
    });

    // Persist to DB
    await supabase
      .from('orders')
      .update({ status: nextStatus, updated_at: new Date().toISOString() })
      .eq('id', orderId);
  }, []);

  if (loading) {
    return (
      <div className={styles.loading}>
        <div className={styles.loadingDot} />
        <span>Loading kitchen display...</span>
      </div>
    );
  }

  return (
    <div className={styles.board}>
      {/* ── KDS Header ── */}
      <header className={styles.boardHeader}>
        <div className={styles.boardTitle}>
          DialTone <span className={styles.boardTitleDim}>·</span> Kitchen Display
        </div>

        <div className={styles.boardStats}>
          {COLUMNS.map(col => {
            const count = orders.filter(o => col.statuses.includes(o.status as typeof col.statuses[number])).length;
            return (
              <div key={col.id} className={`${styles.stat} ${styles[`stat_${col.id}`]}`}>
                <div className={styles.statDot} />
                <span>{count} {col.label.toLowerCase()}</span>
              </div>
            );
          })}
        </div>

        <div className={styles.connectionRow}>
          <div className={`${styles.connDot} ${connected ? styles.connDotLive : styles.connDotOff}`} />
          <span className={styles.connLabel}>{connected ? 'Live' : 'Reconnecting...'}</span>
          <span className={styles.clock}>{clock}</span>
        </div>
      </header>

      {/* ── Columns ── */}
      <div className={styles.columns}>
        {COLUMNS.map(col => {
          const colOrders = orders
            .filter(o => col.statuses.includes(o.status as typeof col.statuses[number]))
            .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

          return (
            <section key={col.id} className={`${styles.column} ${styles[`column_${col.id}`]}`}>
              <div className={styles.colHeader}>
                <span className={styles.colLabel}>{col.label}</span>
                <span className={styles.colCount}>{colOrders.length}</span>
              </div>

              <div className={styles.ticketList}>
                {colOrders.length === 0 ? (
                  <div className={styles.empty}>No orders</div>
                ) : (
                  colOrders.map(order => (
                    <KitchenTicket
                      key={order.id}
                      order={order}
                      onAdvance={handleAdvance}
                    />
                  ))
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

export default KitchenBoard;
