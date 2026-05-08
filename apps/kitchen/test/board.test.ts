import { describe, expect, it } from 'vitest';
import type { Database } from '@dialtone/shared';
import {
  createOptimisticAdvance,
  getConnectionStateForNetworkChange,
  getConnectionStateForRealtimeStatus,
  getKitchenColumn,
  getNextKitchenStatus,
  getInitialConnectionState,
  getTimerUrgency,
  isVisibleKitchenStatus,
  shouldAlertForKitchenOrder,
  upsertKitchenOrder,
} from '../src/lib/board';

type Order = Database['public']['Tables']['orders']['Row'];

function createOrder(overrides: Partial<Order> = {}): Order {
  return {
    cancelled_at: null,
    completed_at: null,
    created_at: '2026-04-19T18:00:00.000Z',
    customer_id: null,
    customer_name: 'Test Guest',
    customer_phone: '+15555550123',
    delivery_address_line1: null,
    delivery_address_line2: null,
    delivery_city: null,
    delivery_fee_cents: 0,
    delivery_instructions: null,
    delivery_postal_code: null,
    delivery_state: null,
    fulfillment: 'pickup',
    id: '00000000-0000-0000-0000-000000000001',
    location_id: '10000000-0000-0000-0000-000000000001',
    notes: null,
    paid_at: '2026-04-19T18:00:05.000Z',
    preparing_at: null,
    ready_at: null,
    requested_for: null,
    restaurant_id: '20000000-0000-0000-0000-000000000001',
    source: 'voice',
    status: 'paid',
    stripe_checkout_session_id: null,
    stripe_payment_intent_id: null,
    stripe_payment_link_id: null,
    subtotal_cents: 1800,
    tax_cents: 0,
    tip_cents: 0,
    total_cents: 1800,
    updated_at: '2026-04-19T18:00:05.000Z',
    vapi_call_id: null,
    ...overrides,
  };
}

describe('kitchen board helpers', () => {
  it('identifies statuses visible on the kitchen board', () => {
    expect(isVisibleKitchenStatus('paid')).toBe(true);
    expect(isVisibleKitchenStatus('preparing')).toBe(true);
    expect(isVisibleKitchenStatus('ready')).toBe(true);
    expect(isVisibleKitchenStatus('completed')).toBe(false);
  });

  it('maps visible statuses to their kitchen columns', () => {
    expect(getKitchenColumn('paid')).toBe('new');
    expect(getKitchenColumn('preparing')).toBe('preparing');
    expect(getKitchenColumn('ready')).toBe('ready');
  });

  it('advances the kitchen workflow in order', () => {
    expect(getNextKitchenStatus('paid')).toBe('preparing');
    expect(getNextKitchenStatus('preparing')).toBe('ready');
    expect(getNextKitchenStatus('ready')).toBe('completed');
  });

  it('inserts and sorts visible orders chronologically', () => {
    const newer = createOrder({ created_at: '2026-04-19T18:02:00.000Z', id: '00000000-0000-0000-0000-000000000002' });
    const older = createOrder({ created_at: '2026-04-19T17:59:00.000Z', id: '00000000-0000-0000-0000-000000000003' });

    expect(upsertKitchenOrder([newer], older).map((order) => order.id)).toEqual([
      '00000000-0000-0000-0000-000000000003',
      '00000000-0000-0000-0000-000000000002',
    ]);
  });

  it('removes orders that move into non-visible states', () => {
    const order = createOrder();
    const completed = createOrder({ completed_at: '2026-04-19T18:20:00.000Z', status: 'completed' });

    expect(upsertKitchenOrder([order], completed)).toEqual([]);
  });

  it('alerts only when an order enters the paid state', () => {
    const paid = createOrder();
    const preparing = createOrder({ status: 'preparing' });

    expect(shouldAlertForKitchenOrder(undefined, paid)).toBe(true);
    expect(shouldAlertForKitchenOrder(preparing, paid)).toBe(true);
    expect(shouldAlertForKitchenOrder(paid, createOrder({ updated_at: '2026-04-19T18:02:00.000Z' }))).toBe(false);
  });

  it('maps realtime subscription changes to connection states', () => {
    expect(getInitialConnectionState(true)).toBe('connecting');
    expect(getInitialConnectionState(false)).toBe('offline');
    expect(getConnectionStateForNetworkChange(true)).toBe('reconnecting');
    expect(getConnectionStateForNetworkChange(false)).toBe('offline');
    expect(getConnectionStateForRealtimeStatus('SUBSCRIBED', true)).toBe('connected');
    expect(getConnectionStateForRealtimeStatus('CHANNEL_ERROR', true)).toBe('error');
    expect(getConnectionStateForRealtimeStatus('TIMED_OUT', true)).toBe('reconnecting');
    expect(getConnectionStateForRealtimeStatus('CLOSED', false)).toBe('offline');
  });

  it('builds optimistic transition payloads that can be rolled back to the original order', () => {
    const order = createOrder();
    const now = '2026-04-19T18:10:00.000Z';

    const preparing = createOptimisticAdvance(order, now);
    expect(preparing.nextStatus).toBe('preparing');
    expect(preparing.optimisticOrder.status).toBe('preparing');
    expect(preparing.optimisticOrder.preparing_at).toBe(now);
    expect(preparing.updates).toEqual({
      completed_at: null,
      preparing_at: now,
      ready_at: null,
      status: 'preparing',
    });

    expect(upsertKitchenOrder([order], preparing.optimisticOrder)).toEqual([preparing.optimisticOrder]);
    expect(upsertKitchenOrder([preparing.optimisticOrder], order)).toEqual([order]);

    const ready = createOptimisticAdvance(preparing.optimisticOrder, '2026-04-19T18:18:00.000Z');
    expect(ready.nextStatus).toBe('ready');
    expect(ready.optimisticOrder.status).toBe('ready');
    expect(ready.optimisticOrder.preparing_at).toBe(now);
    expect(ready.optimisticOrder.ready_at).toBe('2026-04-19T18:18:00.000Z');
  });

  describe('getTimerUrgency', () => {
    it('returns normal below the warning threshold', () => {
      expect(getTimerUrgency('preparing', 0)).toBe('normal');
      expect(getTimerUrgency('preparing', 11)).toBe('normal');
    });

    it('returns warning at 12 minutes through 19 minutes', () => {
      expect(getTimerUrgency('preparing', 12)).toBe('warning');
      expect(getTimerUrgency('preparing', 19)).toBe('warning');
    });

    it('returns urgent at 20 minutes and beyond', () => {
      expect(getTimerUrgency('preparing', 20)).toBe('urgent');
      expect(getTimerUrgency('preparing', 25)).toBe('urgent');
    });

    it('always returns normal for non-KDS statuses', () => {
      expect(getTimerUrgency('completed', 0)).toBe('normal');
      expect(getTimerUrgency('completed', 25)).toBe('normal');
      expect(getTimerUrgency('cancelled', 25)).toBe('normal');
      expect(getTimerUrgency('pending_payment', 25)).toBe('normal');
    });

    it('applies the same thresholds to paid and ready statuses', () => {
      expect(getTimerUrgency('paid', 11)).toBe('normal');
      expect(getTimerUrgency('paid', 20)).toBe('urgent');
      expect(getTimerUrgency('ready', 11)).toBe('normal');
      expect(getTimerUrgency('ready', 20)).toBe('urgent');
    });
  });
});
