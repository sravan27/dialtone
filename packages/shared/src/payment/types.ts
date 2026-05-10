/**
 * Types for the Stripe + SMS payment paths. Kept pure (no Deno/Node
 * APIs) so Edge Functions and unit tests share the same module.
 */

export interface CheckoutLineInput {
  name: string;             // "Large Pepperoni Pizza with Extra Cheese"
  quantity: number;         // >= 1
  unit_amount_cents: number; // per-unit price including modifier deltas
}

export interface CheckoutSessionInput {
  restaurant_id: string;
  restaurant_name: string;
  order_id: string;
  customer_phone?: string;   // E.164; Stripe prefills the receipt field
  items: CheckoutLineInput[];
  tax_cents: number;
  delivery_fee_cents: number;
  success_url: string;
  cancel_url: string;
}

/**
 * Embedded Checkout Session input (issue #91). Differs from
 * `CheckoutSessionInput` in three ways:
 *   1. `ui_mode='embedded_page'` — Stripe renders the form inline via
 *      `<EmbeddedCheckout>` instead of redirecting to checkout.stripe.com.
 *      Response carries a `client_secret` that the React component
 *      consumes; there is no `url`. (Stripe renamed the original
 *      `'embedded'` value to `'embedded_page'` — caught live in
 *      staging on 2026-05-10 with a 400 from `/v1/checkout/sessions`.)
 *   2. Single `return_url` (post-payment redirect) instead of
 *      `success_url`/`cancel_url` — embedded checkout has no cancel
 *      flow distinct from the customer closing the page.
 *   3. `tip_cents` is its own line so the customer sees it itemized
 *      in Stripe's confirmation UI; the page collected it separately
 *      and passes it through here.
 */
export interface EmbeddedCheckoutSessionInput {
  restaurant_id: string;
  restaurant_name: string;
  order_id: string;
  customer_phone?: string;
  items: CheckoutLineInput[];
  tax_cents: number;
  delivery_fee_cents: number;
  tip_cents: number;
  return_url: string;
}

interface StripeLineItem {
  price_data: {
    currency: 'usd';
    unit_amount: number;
    product_data: { name: string };
  };
  quantity: number;
}

/**
 * Plain-object shape of the Stripe Checkout Session create request.
 * Intentionally matches Stripe's API field names so the form encoder
 * can serialize it directly with no name mapping.
 */
export interface StripeCheckoutSessionRequest {
  mode: 'payment';
  payment_method_types: readonly ['card'];
  line_items: StripeLineItem[];
  success_url: string;
  cancel_url: string;
  metadata: Record<string, string>;
  payment_intent_data: {
    metadata: Record<string, string>;
  };
}

/**
 * Embedded Checkout request shape. `payment_method_types` is omitted
 * so Stripe surfaces whatever methods the account has enabled
 * (card + Apple Pay + Google Pay once domain registration lands in #94).
 */
export interface StripeEmbeddedCheckoutSessionRequest {
  mode: 'payment';
  ui_mode: 'embedded_page';
  line_items: StripeLineItem[];
  return_url: string;
  metadata: Record<string, string>;
  payment_intent_data: {
    metadata: Record<string, string>;
  };
}

export interface CheckoutSessionResponse {
  id: string;
  /** Hosted-mode redirect URL. Null for embedded sessions. */
  url: string | null;
  /** Embedded-mode secret for `<EmbeddedCheckout>`. Null for hosted. */
  client_secret: string | null;
  payment_intent: string | null;
  status: 'open' | 'complete' | 'expired';
  amount_total: number | null;
}

/**
 * The subset of Stripe webhook events we act on. Everything else is
 * logged and acknowledged without side effects.
 */
export type StripeWebhookEventType =
  | 'checkout.session.completed'
  | 'checkout.session.expired'
  | 'payment_intent.payment_failed';

export interface StripeWebhookEvent {
  id: string;
  type: StripeWebhookEventType | string;
  data: {
    object: Record<string, unknown>;
  };
  created: number;
  livemode: boolean;
}

/** Result from `verifyStripeSignature`. Event is present only on success. */
export type SignatureVerification =
  | { ok: true; event: StripeWebhookEvent }
  | { ok: false; reason: SignatureFailureReason };

export type SignatureFailureReason =
  | 'missing_header'
  | 'malformed_header'
  | 'timestamp_outside_tolerance'
  | 'no_matching_signature'
  | 'invalid_json';
