import { describe, expect, it } from 'vitest';

import {
  buildEmbeddedCheckoutSessionRequest,
  checkoutInputTotalCents,
  flattenForStripe,
  stripeFormBody,
} from '../../src/payment/stripe-checkout';
import type { EmbeddedCheckoutSessionInput } from '../../src/payment/types';

describe('flattenForStripe', () => {
  it('flattens simple string/number/boolean values', () => {
    const flat = flattenForStripe({ a: 'x', b: 42, c: true });
    expect(flat).toEqual([
      ['a', 'x'],
      ['b', '42'],
      ['c', 'true'],
    ]);
  });

  it('flattens nested objects with dotted keys in bracket notation', () => {
    expect(flattenForStripe({ outer: { inner: { deep: 'value' } } })).toEqual([
      ['outer[inner][deep]', 'value'],
    ]);
  });

  it('flattens arrays with numeric indices', () => {
    expect(flattenForStripe({ arr: ['a', 'b', 'c'] })).toEqual([
      ['arr[0]', 'a'],
      ['arr[1]', 'b'],
      ['arr[2]', 'c'],
    ]);
  });

  it('skips null and undefined values', () => {
    expect(flattenForStripe({ a: 'x', b: null, c: undefined, d: 'y' })).toEqual([
      ['a', 'x'],
      ['d', 'y'],
    ]);
  });

  it('throws on non-object top-level values', () => {
    expect(() => flattenForStripe('string')).toThrow();
    expect(() => flattenForStripe(42)).toThrow();
    expect(() => flattenForStripe([])).toThrow();
  });
});

function embeddedInput(
  overrides: Partial<EmbeddedCheckoutSessionInput> = {},
): EmbeddedCheckoutSessionInput {
  return {
    restaurant_id: 'rest-123',
    restaurant_name: "Sui's Sushi",
    order_id: 'order-abc',
    items: [{ name: 'California Roll', quantity: 1, unit_amount_cents: 999 }],
    tax_cents: 0,
    delivery_fee_cents: 0,
    tip_cents: 0,
    return_url: 'https://admin.dialtone.menu/orders/order-abc/paid',
    ...overrides,
  };
}

describe('buildEmbeddedCheckoutSessionRequest', () => {
  it('sets ui_mode=embedded_page and a single return_url instead of success/cancel', () => {
    // Stripe renamed `embedded` → `embedded_page` (caught live in staging
    // on 2026-05-10 with a 400 from /v1/checkout/sessions).
    const req = buildEmbeddedCheckoutSessionRequest(embeddedInput());
    expect(req.ui_mode).toBe('embedded_page');
    expect(req.return_url).toBe('https://admin.dialtone.menu/orders/order-abc/paid');
    expect((req as unknown as Record<string, unknown>)['success_url']).toBeUndefined();
    expect((req as unknown as Record<string, unknown>)['cancel_url']).toBeUndefined();
    expect((req as unknown as Record<string, unknown>)['payment_method_types']).toBeUndefined();
  });

  it('emits one line item per order item with correct amount + quantity', () => {
    const req = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({
        items: [
          { name: 'California Roll', quantity: 2, unit_amount_cents: 999 },
          { name: 'Green Tea', quantity: 1, unit_amount_cents: 299 },
        ],
      }),
    );
    expect(req.line_items).toHaveLength(2);
    expect(req.line_items[0]).toMatchObject({
      price_data: {
        currency: 'usd',
        unit_amount: 999,
        product_data: { name: 'California Roll' },
      },
      quantity: 2,
    });
  });

  it('adds Tax + Delivery fee + Tip line items in order when each > 0', () => {
    const req = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({
        tax_cents: 102,
        delivery_fee_cents: 399,
        tip_cents: 200,
      }),
    );
    expect(req.line_items).toHaveLength(4);
    expect(req.line_items[1]?.price_data.product_data.name).toBe('Tax');
    expect(req.line_items[2]?.price_data.product_data.name).toBe('Delivery fee');
    expect(req.line_items[3]).toMatchObject({
      price_data: { unit_amount: 200, product_data: { name: 'Tip' } },
      quantity: 1,
    });
  });

  it('omits the Tip line item when tip_cents is 0', () => {
    const req = buildEmbeddedCheckoutSessionRequest(embeddedInput({ tip_cents: 0 }));
    const tipLine = req.line_items.find(
      (l) => l.price_data.product_data.name === 'Tip',
    );
    expect(tipLine).toBeUndefined();
  });

  it('rejects negative tip_cents', () => {
    expect(() =>
      buildEmbeddedCheckoutSessionRequest(embeddedInput({ tip_cents: -100 })),
    ).toThrow(/tip_cents/);
  });

  it('rejects non-integer tip_cents (no fractional cents allowed)', () => {
    expect(() =>
      buildEmbeddedCheckoutSessionRequest(embeddedInput({ tip_cents: 1.5 })),
    ).toThrow(/tip_cents/);
  });

  it('adds a Driver tip line item after Tip when carrier_tip_cents > 0', () => {
    const req = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({
        tax_cents: 100,
        delivery_fee_cents: 599,
        tip_cents: 200,
        carrier_tip_cents: 150,
      }),
    );
    // food + tax + delivery + restaurant tip + driver tip = 5 items
    expect(req.line_items).toHaveLength(5);
    expect(req.line_items[3]?.price_data.product_data.name).toBe('Tip');
    expect(req.line_items[4]).toMatchObject({
      price_data: { unit_amount: 150, product_data: { name: 'Driver tip' } },
      quantity: 1,
    });
  });

  it('omits the Driver tip line item when carrier_tip_cents is 0 or undefined', () => {
    const reqZero = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({ carrier_tip_cents: 0 }),
    );
    expect(
      reqZero.line_items.find((l) => l.price_data.product_data.name === 'Driver tip'),
    ).toBeUndefined();
    const reqUndef = buildEmbeddedCheckoutSessionRequest(embeddedInput());
    expect(
      reqUndef.line_items.find((l) => l.price_data.product_data.name === 'Driver tip'),
    ).toBeUndefined();
  });

  it('rejects negative or non-integer carrier_tip_cents', () => {
    expect(() =>
      buildEmbeddedCheckoutSessionRequest(embeddedInput({ carrier_tip_cents: -50 })),
    ).toThrow(/carrier_tip_cents/);
    expect(() =>
      buildEmbeddedCheckoutSessionRequest(embeddedInput({ carrier_tip_cents: 1.25 })),
    ).toThrow(/carrier_tip_cents/);
  });

  it('adds application_fee_amount only when application_fee_cents is positive', () => {
    const withFee = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({ application_fee_cents: 123 }),
    );
    expect(withFee.payment_intent_data.application_fee_amount).toBe(123);

    const zeroFee = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({ application_fee_cents: 0 }),
    );
    expect(zeroFee.payment_intent_data.application_fee_amount).toBeUndefined();

    const omittedFee = buildEmbeddedCheckoutSessionRequest(embeddedInput());
    expect(omittedFee.payment_intent_data.application_fee_amount).toBeUndefined();
  });

  it('adds a single coupon discount when discount_cents is positive', () => {
    const req = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({ discount_cents: 250, discount_coupon_id: 'coupon_123' }),
    );
    expect(req.discounts).toEqual([{ coupon: 'coupon_123' }]);
  });

  it('requires a coupon id when discount_cents is positive', () => {
    expect(() =>
      buildEmbeddedCheckoutSessionRequest(embeddedInput({ discount_cents: 250 })),
    ).toThrow(/discount_coupon_id/);
  });

  it('computes checkout totals as line items minus coupon amount_off', () => {
    expect(
      checkoutInputTotalCents(
        embeddedInput({
          items: [{ name: 'Roll', quantity: 2, unit_amount_cents: 999 }],
          tax_cents: 155,
          delivery_fee_cents: 399,
          tip_cents: 200,
          carrier_tip_cents: 150,
          discount_cents: 250,
          discount_coupon_id: 'coupon_123',
        }),
      ),
    ).toBe(1998 + 155 + 399 + 200 + 150 - 250);
  });

  it('rejects negative or non-integer application_fee_cents', () => {
    expect(() =>
      buildEmbeddedCheckoutSessionRequest(embeddedInput({ application_fee_cents: -1 })),
    ).toThrow(/application_fee_cents/);
    expect(() =>
      buildEmbeddedCheckoutSessionRequest(embeddedInput({ application_fee_cents: 1.25 })),
    ).toThrow(/application_fee_cents/);
  });

  it('rejects empty items array', () => {
    expect(() => buildEmbeddedCheckoutSessionRequest(embeddedInput({ items: [] }))).toThrow(
      /items must be non-empty/,
    );
  });

  it("truncates long names to stay under Stripe's product_data.name cap", () => {
    const longName = 'A'.repeat(500);
    const req = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({ items: [{ name: longName, quantity: 1, unit_amount_cents: 500 }] }),
    );
    const emitted = req.line_items[0]?.price_data.product_data.name ?? '';
    expect(emitted.length).toBeLessThanOrEqual(250);
    expect(emitted.endsWith('…')).toBe(true);
  });

  it('attaches metadata so stripe_webhook can correlate session to order', () => {
    const req = buildEmbeddedCheckoutSessionRequest(embeddedInput());
    expect(req.metadata).toMatchObject({
      order_id: 'order-abc',
      restaurant_id: 'rest-123',
      restaurant_name: "Sui's Sushi",
    });
    expect(req.payment_intent_data.metadata).toMatchObject({
      order_id: 'order-abc',
      restaurant_id: 'rest-123',
    });
  });

  it('serializes through stripeFormBody with ui_mode + return_url', () => {
    const req = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({ tip_cents: 200 }),
    );
    const params = new URLSearchParams(stripeFormBody(req));
    expect(params.get('mode')).toBe('payment');
    expect(params.get('ui_mode')).toBe('embedded_page');
    expect(params.get('return_url')).toBe(
      'https://admin.dialtone.menu/orders/order-abc/paid',
    );
    // payment_method_types is intentionally omitted from embedded
    // requests so Stripe surfaces all account-enabled methods
    // (card, Apple Pay, Google Pay, Link, Cash App, etc.).
    expect(params.get('payment_method_types[0]')).toBeNull();
    // Line items serialize with the bracket-index form Stripe expects.
    expect(params.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(params.get('line_items[0][price_data][unit_amount]')).toBe('999');
    expect(params.get('line_items[0][price_data][product_data][name]')).toBe(
      'California Roll',
    );
  });

  it('serializes application_fee_amount into payment_intent_data', () => {
    const req = buildEmbeddedCheckoutSessionRequest(
      embeddedInput({ application_fee_cents: 321 }),
    );
    const params = new URLSearchParams(stripeFormBody(req));
    expect(params.get('payment_intent_data[application_fee_amount]')).toBe('321');
  });
});
