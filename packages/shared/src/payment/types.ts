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
 * Plain-object shape of the Stripe Checkout Session create request.
 * Intentionally matches Stripe's API field names so the form encoder
 * can serialize it directly with no name mapping.
 */
export interface StripeCheckoutSessionRequest {
  mode: 'payment';
  payment_method_types: readonly ['card'];
  line_items: Array<{
    price_data: {
      currency: 'usd';
      unit_amount: number;
      product_data: { name: string };
    };
    quantity: number;
  }>;
  success_url: string;
  cancel_url: string;
  metadata: Record<string, string>;
  payment_intent_data: {
    metadata: Record<string, string>;
  };
}

export interface CheckoutSessionResponse {
  id: string;
  url: string;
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
