/**
 * Stripe Embedded Checkout Session builder + form encoder.
 *
 * The builder is pure — takes an order-shaped payload, returns the
 * plain-object request shape Stripe expects. The encoder flattens that
 * object into the dotted-key form-encoded body Stripe's REST API
 * accepts (Stripe's SDK does the same thing internally; we hand-roll
 * it to keep the Deno bundle small and the encoding deterministically
 * testable).
 *
 * Embedded-mode only — the hosted-mode Checkout Session path was
 * removed in #117 after the payment funnel migrated to embedded
 * (#91/#92/#93). The customer never leaves admin.dialtone.menu.
 */

import type {
  EmbeddedCheckoutSessionInput,
  StripeEmbeddedCheckoutSessionRequest,
} from './types.ts';

/**
 * Build a Stripe Embedded Checkout Session request shape:
 *   - `ui_mode='embedded_page'` and `return_url` (Stripe renamed the
 *     legacy `'embedded'` value; using the old name returns a 400 on
 *     /v1/checkout/sessions.)
 *   - line items: food rows + tax + delivery_fee + tip when > 0
 *   - `payment_method_types` intentionally omitted so Stripe surfaces
 *     all methods enabled on the account (Card, Apple Pay, Google Pay,
 *     Link, etc.) based on the customer's device
 */
export function buildEmbeddedCheckoutSessionRequest(
  input: EmbeddedCheckoutSessionInput,
): StripeEmbeddedCheckoutSessionRequest {
  if (input.items.length === 0) {
    throw new Error('buildEmbeddedCheckoutSessionRequest: items must be non-empty');
  }
  if (!Number.isInteger(input.tip_cents) || input.tip_cents < 0) {
    throw new Error('buildEmbeddedCheckoutSessionRequest: tip_cents must be a non-negative integer');
  }
  const applicationFeeCents = input.application_fee_cents ?? 0;
  if (!Number.isInteger(applicationFeeCents) || applicationFeeCents < 0) {
    throw new Error(
      'buildEmbeddedCheckoutSessionRequest: application_fee_cents must be a non-negative integer when supplied',
    );
  }
  const discountCents = input.discount_cents ?? 0;
  if (!Number.isInteger(discountCents) || discountCents < 0) {
    throw new Error(
      'buildEmbeddedCheckoutSessionRequest: discount_cents must be a non-negative integer when supplied',
    );
  }
  if (discountCents > 0 && !input.discount_coupon_id) {
    throw new Error('buildEmbeddedCheckoutSessionRequest: discount_coupon_id is required when discount_cents > 0');
  }

  const line_items = input.items.map((item) => ({
    price_data: {
      currency: 'usd' as const,
      unit_amount: item.unit_amount_cents,
      product_data: { name: truncateName(item.name) },
    },
    quantity: item.quantity,
  }));

  if (input.tax_cents > 0) {
    line_items.push({
      price_data: {
        currency: 'usd' as const,
        unit_amount: input.tax_cents,
        product_data: { name: 'Tax' },
      },
      quantity: 1,
    });
  }

  if (input.delivery_fee_cents > 0) {
    line_items.push({
      price_data: {
        currency: 'usd' as const,
        unit_amount: input.delivery_fee_cents,
        product_data: { name: 'Delivery fee' },
      },
      quantity: 1,
    });
  }

  if (input.tip_cents > 0) {
    line_items.push({
      price_data: {
        currency: 'usd' as const,
        unit_amount: input.tip_cents,
        product_data: { name: 'Tip' },
      },
      quantity: 1,
    });
  }

  // Driver tip (Phase 3) — separate line so the customer sees both
  // tips itemized in Stripe's confirmation UI. We don't fold it into
  // `tip_cents` because that's allocated to the restaurant; the
  // driver tip rides through to DoorDash via carrier_accept_quote.
  const carrierTipCents = input.carrier_tip_cents ?? 0;
  if (!Number.isInteger(carrierTipCents) || carrierTipCents < 0) {
    throw new Error(
      'buildEmbeddedCheckoutSessionRequest: carrier_tip_cents must be a non-negative integer when supplied',
    );
  }
  if (carrierTipCents > 0) {
    line_items.push({
      price_data: {
        currency: 'usd' as const,
        unit_amount: carrierTipCents,
        product_data: { name: 'Driver tip' },
      },
      quantity: 1,
    });
  }

  const request: StripeEmbeddedCheckoutSessionRequest = {
    mode: 'payment',
    ui_mode: 'embedded_page',
    line_items,
    return_url: input.return_url,
    metadata: {
      order_id: input.order_id,
      restaurant_id: input.restaurant_id,
      restaurant_name: input.restaurant_name,
    },
    payment_intent_data: {
      metadata: {
        order_id: input.order_id,
        restaurant_id: input.restaurant_id,
      },
    },
  };
  if (applicationFeeCents > 0) {
    request.payment_intent_data.application_fee_amount = applicationFeeCents;
  }
  if (discountCents > 0) {
    request.discounts = [{ coupon: input.discount_coupon_id! }];
  }
  return request;
}

export function checkoutInputTotalCents(input: EmbeddedCheckoutSessionInput): number {
  const lineItemsTotal = input.items.reduce(
    (sum, item) => sum + item.unit_amount_cents * item.quantity,
    0,
  );
  return (
    lineItemsTotal +
    input.tax_cents +
    input.delivery_fee_cents +
    input.tip_cents +
    (input.carrier_tip_cents ?? 0) -
    (input.discount_cents ?? 0)
  );
}

/**
 * Stripe's `product.name` hard-caps at 250 characters. Our names are
 * typically short but long modifier lists can exceed it — trim to stay
 * well under the limit.
 */
function truncateName(raw: string): string {
  const max = 240;
  if (raw.length <= max) return raw;
  return `${raw.slice(0, max - 1)}…`;
}

/**
 * Encodes a nested object into the `key[sub][0]` form-encoding Stripe
 * expects. Arrays use numeric indices; booleans render as 'true'/'false';
 * numbers render as their string form; null/undefined are skipped.
 *
 * Exported for unit tests. Callers normally use `stripeFormBody` which
 * wraps the output in URLSearchParams form-encoding.
 */
export function flattenForStripe(value: unknown, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];

  const push = (key: string, v: unknown): void => {
    if (v === null || v === undefined) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out.push([key, String(v)]);
      return;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        push(`${key}[${i}]`, v[i]);
      }
      return;
    }
    if (typeof v === 'object') {
      for (const [nestedKey, nestedVal] of Object.entries(v)) {
        push(`${key}[${nestedKey}]`, nestedVal);
      }
      return;
    }
  };

  if (prefix) {
    push(prefix, value);
  } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      push(k, v);
    }
  } else {
    throw new Error('flattenForStripe: top-level value must be a plain object');
  }
  return out;
}

/**
 * Serializes a Stripe Embedded Checkout Session request to the
 * `application/x-www-form-urlencoded` body Stripe's
 * `/v1/checkout/sessions` endpoint expects.
 */
export function stripeFormBody(
  request: StripeEmbeddedCheckoutSessionRequest,
): string {
  const params = new URLSearchParams();
  for (const [k, v] of flattenForStripe(request)) {
    params.append(k, v);
  }
  return params.toString();
}
