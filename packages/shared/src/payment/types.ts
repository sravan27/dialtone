/**
 * Types for the Stripe + SMS payment paths. Kept pure (no Deno/Node
 * APIs) so Edge Functions and unit tests share the same module.
 */

export interface CheckoutLineInput {
  name: string;             // "Large Pepperoni Pizza with Extra Cheese"
  quantity: number;         // >= 1
  unit_amount_cents: number; // per-unit price including modifier deltas
}

/**
 * Embedded Checkout Session input (issue #91). The payment funnel
 * uses embedded mode exclusively as of #117 — the customer never
 * leaves admin.dialtone.menu.
 *
 *   - `ui_mode='embedded_page'` — Stripe renders the form inline via
 *     `<EmbeddedCheckout>` instead of redirecting to checkout.stripe.com.
 *     Response carries a `client_secret` that the React component
 *     consumes; there is no `url`. (Stripe renamed the original
 *     `'embedded'` value to `'embedded_page'` — caught live in
 *     staging on 2026-05-10 with a 400 from `/v1/checkout/sessions`.)
 *   - Single `return_url` (post-payment redirect) — embedded checkout
 *     has no cancel flow distinct from the customer closing the page.
 *   - `tip_cents` is its own line so the customer sees it itemized
 *     in Stripe's confirmation UI; the page collected it separately
 *     and passes it through here.
 */
export interface EmbeddedCheckoutSessionInput {
  restaurant_id: string;
  restaurant_name: string;
  order_id: string;
  customer_phone?: string;
  items: CheckoutLineInput[];
  tax_cents: number;
  delivery_fee_cents: number;
  /** Restaurant tip (existing). */
  tip_cents: number;
  /**
   * Driver tip for carrier-fulfilled deliveries (Phase 3). Rendered as
   * a separate "Driver tip" line item in Stripe Checkout so the
   * customer sees the two tips itemized distinctly. Defaults to 0 when
   * absent or for non-delivery orders.
   */
  carrier_tip_cents?: number;
  /**
   * Stripe Connect platform fee for voice/card orders. Omitted or 0
   * means "no platform fee" and keeps manual/web orders unchanged.
   */
  application_fee_cents?: number;
  /**
   * Order-level food discount. Stripe receives full-price food rows and
   * a one-time amount-off coupon, so tax/tips stay explicit line items
   * and the final charge matches orders.total_cents.
   */
  discount_cents?: number;
  discount_coupon_id?: string;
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
 * Embedded Checkout request shape. `payment_method_types` is omitted
 * so Stripe surfaces whatever methods the account has enabled
 * (card + Apple Pay + Google Pay + Link + Cash App + etc., based on
 * dashboard config and the customer's device).
 *
 * Intentionally matches Stripe's API field names so the form encoder
 * can serialize it directly with no name mapping.
 */
export interface StripeEmbeddedCheckoutSessionRequest {
  mode: 'payment';
  ui_mode: 'embedded_page';
  line_items: StripeLineItem[];
  discounts?: Array<{ coupon: string }>;
  return_url: string;
  metadata: Record<string, string>;
  payment_intent_data: {
    metadata: Record<string, string>;
    application_fee_amount?: number;
  };
}

export interface CheckoutSessionResponse {
  id: string;
  /** Always null for embedded-mode sessions; kept for shape parity
   *  with Stripe's raw response (which has this field on hosted
   *  Sessions, just not on embedded). */
  url: string | null;
  /** Embedded-mode secret consumed by `<EmbeddedCheckout>` in the page. */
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
  | 'invalid_json'
  | 'missing_secret';
