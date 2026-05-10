import { describe, expect, it } from 'vitest';

import {
  buildCheckoutSessionRequest,
  buildEmbeddedCheckoutSessionRequest,
  flattenForStripe,
  stripeFormBody,
} from '../../src/payment/stripe-checkout';
import type {
  CheckoutSessionInput,
  EmbeddedCheckoutSessionInput,
} from '../../src/payment/types';

function baseInput(overrides: Partial<CheckoutSessionInput> = {}): CheckoutSessionInput {
  return {
    restaurant_id: 'rest-123',
    restaurant_name: "Sui's Sushi",
    order_id: 'order-abc',
    items: [
      { name: 'California Roll', quantity: 1, unit_amount_cents: 999 },
    ],
    tax_cents: 0,
    delivery_fee_cents: 0,
    success_url: 'https://dialtone.menu/thanks',
    cancel_url: 'https://dialtone.menu/cancel',
    ...overrides,
  };
}

describe('buildCheckoutSessionRequest', () => {
  it('emits one line item per order item with correct amount + quantity', () => {
    const req = buildCheckoutSessionRequest(
      baseInput({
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
    expect(req.line_items[1]?.quantity).toBe(1);
  });

  it('adds a Tax line item when tax_cents > 0', () => {
    const req = buildCheckoutSessionRequest(baseInput({ tax_cents: 102 }));
    expect(req.line_items).toHaveLength(2);
    expect(req.line_items[1]).toMatchObject({
      price_data: { unit_amount: 102, product_data: { name: 'Tax' } },
      quantity: 1,
    });
  });

  it('adds a Delivery fee line item when delivery_fee_cents > 0', () => {
    const req = buildCheckoutSessionRequest(
      baseInput({ tax_cents: 102, delivery_fee_cents: 399 }),
    );
    expect(req.line_items).toHaveLength(3);
    expect(req.line_items[2]?.price_data.product_data.name).toBe('Delivery fee');
    expect(req.line_items[2]?.price_data.unit_amount).toBe(399);
  });

  it('omits Tax and Delivery lines when zero', () => {
    const req = buildCheckoutSessionRequest(baseInput());
    expect(req.line_items).toHaveLength(1);
  });

  it('puts order_id and restaurant_id in both top-level and payment_intent metadata', () => {
    const req = buildCheckoutSessionRequest(baseInput());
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

  it('throws when items is empty', () => {
    expect(() => buildCheckoutSessionRequest(baseInput({ items: [] }))).toThrow(
      /items must be non-empty/,
    );
  });

  it("truncates long names to stay under Stripe's product_data.name cap", () => {
    const longName = 'A'.repeat(500);
    const req = buildCheckoutSessionRequest(
      baseInput({ items: [{ name: longName, quantity: 1, unit_amount_cents: 500 }] }),
    );
    const emitted = req.line_items[0]?.price_data.product_data.name ?? '';
    expect(emitted.length).toBeLessThanOrEqual(250);
    expect(emitted.endsWith('…')).toBe(true);
  });
});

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

describe('stripeFormBody', () => {
  it('produces Stripe-compatible URL-encoded form body for a full request', () => {
    const req = buildCheckoutSessionRequest(
      baseInput({ tax_cents: 50, items: [{ name: 'Roll', quantity: 1, unit_amount_cents: 999 }] }),
    );
    const body = stripeFormBody(req);

    // Parse back with URLSearchParams and assert key pairs exist.
    const params = new URLSearchParams(body);
    expect(params.get('mode')).toBe('payment');
    expect(params.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(params.get('line_items[0][price_data][unit_amount]')).toBe('999');
    expect(params.get('line_items[0][price_data][product_data][name]')).toBe('Roll');
    expect(params.get('line_items[0][quantity]')).toBe('1');
    expect(params.get('line_items[1][price_data][product_data][name]')).toBe('Tax');
    expect(params.get('metadata[order_id]')).toBe('order-abc');
    expect(params.get('payment_intent_data[metadata][order_id]')).toBe('order-abc');
  });

  it('uses payment_method_types[0]=card (Stripe requires the bracket-index form)', () => {
    const req = buildCheckoutSessionRequest(baseInput());
    const params = new URLSearchParams(stripeFormBody(req));
    expect(params.get('payment_method_types[0]')).toBe('card');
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

  it('rejects empty items array', () => {
    expect(() => buildEmbeddedCheckoutSessionRequest(embeddedInput({ items: [] }))).toThrow(
      /items must be non-empty/,
    );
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
    expect(params.get('payment_method_types[0]')).toBeNull(); // omitted
  });
});
