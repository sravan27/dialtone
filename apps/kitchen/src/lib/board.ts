import type { Database } from '@dialtone/shared';

type Order = Database['public']['Tables']['orders']['Row'];
type OrderStatus = Database['public']['Enums']['order_status'];

export type KitchenVisibleStatus = Extract<OrderStatus, 'paid' | 'preparing' | 'ready'>;
export type KitchenColumnKey = 'new' | 'preparing' | 'ready';
export type KitchenConnectionState = 'connected' | 'connecting' | 'error' | 'offline' | 'reconnecting';
export type TimerUrgency = 'normal' | 'warning' | 'urgent';

export type RealtimeSubscriptionState = 'SUBSCRIBED' | 'CHANNEL_ERROR' | 'TIMED_OUT' | 'CLOSED';

export const VISIBLE_KITCHEN_STATUSES: KitchenVisibleStatus[] = ['paid', 'preparing', 'ready'];

export const TIMER_WARNING_MINUTES = 12;
export const TIMER_URGENT_MINUTES = 20;

/**
 * #149 — a paid order with `target_serve_time` is held in the
 * "Scheduled" section above the regular columns until the target
 * is within this many minutes, then promoted to the "New" column
 * for urgent kitchen action. Hardcoded for now; per-restaurant
 * configuration can come later if a restaurant asks.
 */
export const SCHEDULED_PROMOTE_MINUTES = 30;

/**
 * True iff this paid order should be held in the Scheduled section
 * (target_serve_time is set AND more than SCHEDULED_PROMOTE_MINUTES
 * away). Once inside the threshold the order falls through to the
 * normal "New" column so the cook treats it like any other ticket.
 */
export function isScheduledOrder(
  order: Pick<Order, 'status' | 'target_serve_time'>,
  nowMs: number,
): boolean {
  if (order.status !== 'paid') return false;
  if (!order.target_serve_time) return false;
  const targetMs = Date.parse(order.target_serve_time);
  if (Number.isNaN(targetMs)) return false;
  const promoteThresholdMs = nowMs + SCHEDULED_PROMOTE_MINUTES * 60_000;
  return targetMs > promoteThresholdMs;
}

export function getTimerUrgency(status: OrderStatus, elapsedMinutes: number): TimerUrgency {
  if (!isVisibleKitchenStatus(status)) return 'normal';
  if (elapsedMinutes >= TIMER_URGENT_MINUTES) return 'urgent';
  if (elapsedMinutes >= TIMER_WARNING_MINUTES) return 'warning';
  return 'normal';
}

export function getKitchenColumn(status: KitchenVisibleStatus): KitchenColumnKey {
  if (status === 'paid') {
    return 'new';
  }

  if (status === 'preparing') {
    return 'preparing';
  }

  return 'ready';
}

// ---------------------------------------------------------------------------
// Per-station completion (beverage KDS, #441)
// ---------------------------------------------------------------------------

export type StationLineStatus = 'new' | 'preparing' | 'ready';

/** Minimal `order_items` shape needed to derive a station's board state. */
export interface StationLine {
  station: string;
  station_status: string;
}

function stationRank(s: string): number {
  return s === 'ready' ? 2 : s === 'preparing' ? 1 : 0;
}

const RANK_COLUMN: Record<number, KitchenColumnKey> = { 0: 'new', 1: 'preparing', 2: 'ready' };

/**
 * The board column for a station's portion of an order, derived from that
 * station's lines (`order_items.station_status`). All lines at a station
 * advance together, so they're uniform in practice; we take the furthest-along
 * defensively. Returns null when the order has NO lines for this station —
 * e.g. an all-beverage order doesn't belong on the kitchen board.
 *
 * Single-station parity: for an all-'kitchen' order this tracks exactly the
 * paid→preparing→ready columns the legacy order.status grouping produced.
 */
export function stationColumnForLines(
  lines: StationLine[],
  station: string,
): KitchenColumnKey | null {
  const own = lines.filter((l) => l.station === station);
  if (own.length === 0) return null;
  const top = own.reduce((max, l) => Math.max(max, stationRank(l.station_status)), 0);
  return RANK_COLUMN[top];
}

/**
 * The station's current line status to send as the optimistic-concurrency guard
 * when advancing (kds_advance_station). Takes the LEAST-advanced line so a
 * second tap drains any laggards. Null when the station has no lines here, or
 * 'ready' when the station is already done (nothing left to advance).
 */
export function stationLineStatusForLines(
  lines: StationLine[],
  station: string,
): StationLineStatus | null {
  const own = lines.filter((l) => l.station === station);
  if (own.length === 0) return null;
  const low = own.reduce((min, l) => Math.min(min, stationRank(l.station_status)), 2);
  return RANK_COLUMN[low] as StationLineStatus;
}

export function getNextKitchenStatus(status: KitchenVisibleStatus): Extract<OrderStatus, 'preparing' | 'ready' | 'completed'> {
  if (status === 'paid') {
    return 'preparing';
  }

  if (status === 'preparing') {
    return 'ready';
  }

  return 'completed';
}

export function isVisibleKitchenStatus(status: OrderStatus): status is KitchenVisibleStatus {
  return VISIBLE_KITCHEN_STATUSES.includes(status as KitchenVisibleStatus);
}

export function shouldAlertForKitchenOrder(previous: Order | undefined, incoming: Order): boolean {
  if (incoming.status !== 'paid') {
    return false;
  }

  if (!previous) {
    return true;
  }

  return previous.status !== 'paid';
}

export function upsertKitchenOrder(orders: Order[], incoming: Order): Order[] {
  const withoutIncoming = orders.filter((order) => order.id !== incoming.id);

  if (!isVisibleKitchenStatus(incoming.status)) {
    return sortKitchenOrders(withoutIncoming);
  }

  return sortKitchenOrders([...withoutIncoming, incoming]);
}

export function getConnectionStateForRealtimeStatus(
  status: RealtimeSubscriptionState,
  isOnline: boolean,
): KitchenConnectionState {
  if (!isOnline) {
    return 'offline';
  }

  if (status === 'SUBSCRIBED') {
    return 'connected';
  }

  if (status === 'CHANNEL_ERROR') {
    return 'error';
  }

  return 'reconnecting';
}

export function getConnectionStateForNetworkChange(isOnline: boolean): KitchenConnectionState {
  return isOnline ? 'reconnecting' : 'offline';
}

export function getInitialConnectionState(isOnline: boolean): KitchenConnectionState {
  return isOnline ? 'connecting' : 'offline';
}

export function createOptimisticAdvance(order: Order, now: string): {
  nextStatus: Extract<OrderStatus, 'preparing' | 'ready' | 'completed'>;
  optimisticOrder: Order;
  updates: Pick<Order, 'completed_at' | 'preparing_at' | 'ready_at' | 'status'>;
} {
  const nextStatus = getNextKitchenStatus(order.status as KitchenVisibleStatus);

  const updates = {
    completed_at: nextStatus === 'completed' ? now : order.completed_at,
    preparing_at: nextStatus === 'preparing' ? now : order.preparing_at,
    ready_at: nextStatus === 'ready' ? now : order.ready_at,
    status: nextStatus,
  };

  return {
    nextStatus,
    optimisticOrder: {
      ...order,
      ...updates,
      updated_at: now,
    },
    updates,
  };
}

function sortKitchenOrders(orders: Order[]): Order[] {
  return [...orders].sort((left, right) => {
    const leftTime = Date.parse(left.created_at);
    const rightTime = Date.parse(right.created_at);

    if (leftTime !== rightTime) {
      return leftTime - rightTime;
    }

    return left.id.localeCompare(right.id);
  });
}