import type { Database } from '@dialtone/shared';

type Order = Database['public']['Tables']['orders']['Row'];
type OrderStatus = Database['public']['Enums']['order_status'];

export type KitchenVisibleStatus = Extract<OrderStatus, 'paid' | 'preparing' | 'ready'>;
export type KitchenColumnKey = 'new' | 'preparing' | 'ready';
export type KitchenConnectionState = 'connected' | 'connecting' | 'error' | 'offline' | 'reconnecting';

export type RealtimeSubscriptionState = 'SUBSCRIBED' | 'CHANNEL_ERROR' | 'TIMED_OUT' | 'CLOSED';

export const VISIBLE_KITCHEN_STATUSES: KitchenVisibleStatus[] = ['paid', 'preparing', 'ready'];

export function getKitchenColumn(status: KitchenVisibleStatus): KitchenColumnKey {
  if (status === 'paid') {
    return 'new';
  }

  if (status === 'preparing') {
    return 'preparing';
  }

  return 'ready';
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