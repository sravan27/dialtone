import { describe, expect, it } from 'vitest';
import type { Database } from '@dialtone/shared';
import {
  createOptimisticAdvance,
  customerLabel,
  getConnectionStateForNetworkChange,
  getConnectionStateForRealtimeStatus,
  getKitchenColumn,
  getNextKitchenStatus,
  getInitialConnectionState,
  getTimerUrgency,
  isScheduledOrder,
  isVisibleKitchenStatus,
  shouldAlertForKitchenOrder,
  upsertKitchenOrder,
  SCHEDULED_PROMOTE_MINUTES,
  stationColumnForLines,
  stationLineStatusForLines,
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
    dine_in_arrive_at: null,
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
    table_number: null,
    target_serve_time: null,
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

  // #149 — paid orders with target_serve_time more than
  // SCHEDULED_PROMOTE_MINUTES out should be held in the Scheduled
  // section instead of the urgent New column. Inside the threshold
  // they fall through to normal column routing.
  describe('isScheduledOrder', () => {
    const NOW_MS = Date.parse('2026-05-14T18:00:00.000Z');

    it('returns false when target_serve_time is null (ASAP order)', () => {
      const order = createOrder({ status: 'paid', target_serve_time: null });
      expect(isScheduledOrder(order, NOW_MS)).toBe(false);
    });

    it('returns false for non-paid statuses (only paid orders are held)', () => {
      const future = new Date(NOW_MS + 90 * 60_000).toISOString();
      const order = createOrder({ status: 'preparing', target_serve_time: future });
      expect(isScheduledOrder(order, NOW_MS)).toBe(false);
    });

    it('returns true when target is well outside the promote threshold', () => {
      const future = new Date(NOW_MS + 90 * 60_000).toISOString(); // +90 min
      const order = createOrder({ status: 'paid', target_serve_time: future });
      expect(isScheduledOrder(order, NOW_MS)).toBe(true);
    });

    it('returns false when target is exactly at the promote threshold', () => {
      const atThreshold = new Date(NOW_MS + SCHEDULED_PROMOTE_MINUTES * 60_000).toISOString();
      const order = createOrder({ status: 'paid', target_serve_time: atThreshold });
      // `>` not `>=` — the threshold is the promotion edge; at the
      // exact boundary the order should already be in the New column.
      expect(isScheduledOrder(order, NOW_MS)).toBe(false);
    });

    it('returns false when target is inside the promote threshold (15 min out)', () => {
      const inside = new Date(NOW_MS + 15 * 60_000).toISOString();
      const order = createOrder({ status: 'paid', target_serve_time: inside });
      expect(isScheduledOrder(order, NOW_MS)).toBe(false);
    });

    it('returns false for malformed target_serve_time', () => {
      const order = createOrder({ status: 'paid', target_serve_time: 'not-an-iso-timestamp' });
      expect(isScheduledOrder(order, NOW_MS)).toBe(false);
    });

    it('returns false for past target_serve_time (defensive)', () => {
      const past = new Date(NOW_MS - 60 * 60_000).toISOString();
      const order = createOrder({ status: 'paid', target_serve_time: past });
      expect(isScheduledOrder(order, NOW_MS)).toBe(false);
    });
  });

  describe('customerLabel (#451)', () => {
    it('prefers a non-empty trimmed name', () => {
      expect(customerLabel(createOrder({ customer_name: 'Tre', customer_phone: '+15555550123' }))).toBe('Tre');
      expect(customerLabel(createOrder({ customer_name: '  Tre  ', customer_phone: '+15555550123' }))).toBe('Tre');
    });

    it('falls back to the phone when the name is missing or blank', () => {
      expect(customerLabel(createOrder({ customer_name: null, customer_phone: '+15555550123' }))).toBe('+15555550123');
      expect(customerLabel(createOrder({ customer_name: '   ', customer_phone: '+15555550123' }))).toBe('+15555550123');
    });

    it('falls back to "Walk-in" when neither name nor phone is present (no crash, no "UNKNOWN")', () => {
      expect(customerLabel(createOrder({ customer_name: null, customer_phone: null }))).toBe('Walk-in');
      expect(customerLabel(createOrder({ customer_name: '', customer_phone: '' }))).toBe('Walk-in');
    });
  });

  describe('stationColumnForLines (#441)', () => {
    const line = (station: string, station_status: string) => ({ station, station_status });

    it('returns null when the order has no lines for the station', () => {
      expect(stationColumnForLines([line('beverage', 'new')], 'kitchen')).toBeNull();
      expect(stationColumnForLines([], 'kitchen')).toBeNull();
    });

    it('maps the kitchen lines status to its column', () => {
      expect(stationColumnForLines([line('kitchen', 'new')], 'kitchen')).toBe('new');
      expect(stationColumnForLines([line('kitchen', 'preparing')], 'kitchen')).toBe('preparing');
      expect(stationColumnForLines([line('kitchen', 'ready')], 'kitchen')).toBe('ready');
    });

    it('ignores the other station and takes the furthest-along kitchen line', () => {
      const lines = [line('kitchen', 'new'), line('kitchen', 'preparing'), line('beverage', 'ready')];
      expect(stationColumnForLines(lines, 'kitchen')).toBe('preparing');
      expect(stationColumnForLines(lines, 'beverage')).toBe('ready');
    });

    it('drops a station off its board once all its lines are completed (#441)', () => {
      // The bar completed its drink independently — gone from the beverage
      // board — while the kitchen is still cooking and stays on the kitchen board.
      const lines = [line('kitchen', 'preparing'), line('beverage', 'completed')];
      expect(stationColumnForLines(lines, 'beverage')).toBeNull();
      expect(stationColumnForLines(lines, 'kitchen')).toBe('preparing');
    });

    it('reports the active line and ignores a completed sibling', () => {
      const lines = [line('kitchen', 'completed'), line('kitchen', 'preparing')];
      expect(stationColumnForLines(lines, 'kitchen')).toBe('preparing');
    });
  });

  describe('stationLineStatusForLines (#441)', () => {
    const line = (station: string, station_status: string) => ({ station, station_status });

    it('returns null when the station has no lines', () => {
      expect(stationLineStatusForLines([line('beverage', 'new')], 'kitchen')).toBeNull();
    });

    it('takes the least-advanced line so a second tap drains laggards', () => {
      const lines = [line('kitchen', 'new'), line('kitchen', 'preparing')];
      expect(stationLineStatusForLines(lines, 'kitchen')).toBe('new');
    });

    it('reports ready when the station is fully done', () => {
      expect(stationLineStatusForLines([line('kitchen', 'ready'), line('kitchen', 'ready')], 'kitchen')).toBe('ready');
    });

    it('returns null once the station has completed all its lines (#441)', () => {
      expect(stationLineStatusForLines([line('beverage', 'completed')], 'beverage')).toBeNull();
    });

    it('ignores completed lines and guards on the least-advanced active one', () => {
      const lines = [line('kitchen', 'completed'), line('kitchen', 'preparing')];
      expect(stationLineStatusForLines(lines, 'kitchen')).toBe('preparing');
    });
  });
});
