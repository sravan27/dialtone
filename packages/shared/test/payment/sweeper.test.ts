import { describe, expect, it } from 'vitest';

import {
  CARRIER_CANCELLABLE_STATUSES,
  classifyStaleOrder,
  isCarrierCommitted,
} from '../../src/payment/sweeper.ts';

describe('isCarrierCommitted', () => {
  it('treats null / undefined / empty as not committed', () => {
    expect(isCarrierCommitted(null)).toBe(false);
    expect(isCarrierCommitted(undefined)).toBe(false);
    expect(isCarrierCommitted('')).toBe(false);
  });

  it('treats the cancellable statuses as not committed', () => {
    for (const status of CARRIER_CANCELLABLE_STATUSES) {
      expect(isCarrierCommitted(status)).toBe(false);
    }
  });

  it('treats any other (committed) status as committed', () => {
    expect(isCarrierCommitted('accepted')).toBe(true);
    expect(isCarrierCommitted('DASHER_CONFIRMED')).toBe(true);
    expect(isCarrierCommitted('DASHER_PICKED_UP')).toBe(true);
    expect(isCarrierCommitted('ENROUTE_TO_DROPOFF')).toBe(true);
  });
});

describe('classifyStaleOrder', () => {
  it('a reconciled (paid) order is never cancelled, regardless of carrier state', () => {
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'reconciled',
        fulfillment: 'pickup',
        carrierStatus: null,
      }),
    ).toBe('reconciled');
    // Even with a committed carrier delivery, 'reconciled' wins (the
    // reconcile flip already ran its own carrier accept).
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'reconciled',
        fulfillment: 'delivery',
        carrierStatus: 'accepted',
      }),
    ).toBe('reconciled');
  });

  it('an unpaid pickup order is cancelled', () => {
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'unpaid',
        fulfillment: 'pickup',
        carrierStatus: null,
      }),
    ).toBe('cancel');
  });

  it('an unpaid order with no session is cancelled', () => {
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'no_session',
        fulfillment: 'pickup',
        carrierStatus: null,
      }),
    ).toBe('cancel');
  });

  it('an unpaid delivery order with only a quote (uncommitted) is cancelled', () => {
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'unpaid',
        fulfillment: 'delivery',
        carrierStatus: 'quote',
      }),
    ).toBe('cancel');
  });

  it('an unpaid delivery order with no carrier row is cancelled', () => {
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'unpaid',
        fulfillment: 'delivery',
        carrierStatus: null,
      }),
    ).toBe('cancel');
  });

  it('an unpaid delivery order in a terminal carrier state is cancelled', () => {
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'unpaid',
        fulfillment: 'delivery',
        carrierStatus: 'DELIVERY_CANCELLED',
      }),
    ).toBe('cancel');
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'unpaid',
        fulfillment: 'delivery',
        carrierStatus: 'DASHER_DROPPED_OFF',
      }),
    ).toBe('cancel');
  });

  it('an unpaid delivery order with a COMMITTED Dasher is held, never cancelled (#322)', () => {
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'unpaid',
        fulfillment: 'delivery',
        carrierStatus: 'accepted',
      }),
    ).toBe('carrier_held');
    expect(
      classifyStaleOrder({
        reconcileOutcome: 'no_session',
        fulfillment: 'delivery',
        carrierStatus: 'DASHER_CONFIRMED',
      }),
    ).toBe('carrier_held');
  });
});
