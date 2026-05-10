/**
 * Stripe Checkout Session builder + form encoder.
 *
 * The builder is pure — takes an order-shaped payload, returns the
 * plain-object request shape Stripe expects. The encoder flattens that
 * object into the dotted-key form-encoded body Stripe's REST API
 * accepts (Stripe's SDK does the same thing internally; we hand-roll
 * it to keep the Deno bundle small and the encoding deterministically
 * testable).
 *
 * Deliberately not a full Stripe client — only the Checkout Session
 * create path, since that's the only Stripe write we do in M7.
 */

import type {
  CheckoutSessionInput,
  EmbeddedCheckoutSessionInput,
  StripeCheckoutSessionRequest,
  StripeEmbeddedCheckoutSessionRequest,
} from './types.ts';

export function buildCheckoutSessionRequest(
  input: CheckoutSessionInput,
): StripeCheckoutSessionRequest {
  if (input.items.length === 0) {
    throw new Error('buildCheckoutSessionRequest: items must be non-empty');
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

  return {
    mode: 'payment',
    payment_method_types: ['card'],
    line_items,
    success_url: input.success_url,
    cancel_url: input.cancel_url,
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
}

/**
 * Embedded-mode counterpart to `buildCheckoutSessionRequest`. Same line
 * item layout (food rows + tax + delivery_fee), with three differences:
 *   - `ui_mode='embedded_page'` and `return_url` instead of success/cancel
 *     (Stripe renamed the original `'embedded'` value; the legacy name
 *     now returns a 400 on /v1/checkout/sessions.)
 *   - tip is included as its own line item when > 0
 *   - `payment_method_types` omitted so Stripe surfaces card +
 *     Apple Pay + Google Pay (once #94's domain registration lands)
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

  return {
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
 * Serializes a Stripe Checkout Session request (hosted or embedded) to
 * the `application/x-www-form-urlencoded` body Stripe's
 * `/v1/checkout/sessions` endpoint expects.
 */
export function stripeFormBody(
  request: StripeCheckoutSessionRequest | StripeEmbeddedCheckoutSessionRequest,
): string {
  const params = new URLSearchParams();
  for (const [k, v] of flattenForStripe(request)) {
    params.append(k, v);
  }
  return params.toString();
}
