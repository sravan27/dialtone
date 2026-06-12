/**
 * Stripe HTTP client for Edge Functions.
 *
 * Hand-rolled over `fetch` rather than the Stripe npm SDK: the SDK
 * adds ~500 KB to the Deno bundle, and we only need one operation
 * right now (create an Embedded Checkout Session). The shared payment
 * module handles the body shape and form-encoding; this file just adds
 * the auth header and parses the JSON response.
 *
 * Dev-mode behavior: when `STRIPE_SECRET_KEY` is unset (local dev
 * without a Stripe test account) `createEmbeddedCheckoutSession` returns
 * a deterministic placeholder so the admin app and voice pipeline still
 * work end-to-end against the local stack. Set `STRIPE_MOCK_MODE=never`
 * to make missing keys a hard error (used by production deployment).
 */

import {
  buildEmbeddedCheckoutSessionRequest,
  stripeFormBody,
  type CheckoutSessionResponse,
  type EmbeddedCheckoutSessionInput,
} from '../../../packages/shared/src/payment/index.ts';
import { optionalEnv } from './env.ts';

const STRIPE_API_BASE = 'https://api.stripe.com/v1';

export interface CreateCheckoutOutcome {
  session: CheckoutSessionResponse;
  mode: 'live' | 'mock';
}

export interface StripeConnectOptions {
  /** Connected restaurant account for Stripe Connect direct charges. */
  connectedAccountId?: string;
}

export interface TerminalConnectionToken {
  secret: string;
}

export interface CreateTerminalConnectionTokenOutcome {
  token: TerminalConnectionToken;
  mode: 'live' | 'mock';
}

export interface CreateTerminalConnectionTokenInput {
  locationId: string;
}

export async function createTerminalConnectionToken(
  input: CreateTerminalConnectionTokenInput,
  options: StripeConnectOptions = {},
): Promise<CreateTerminalConnectionTokenOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      token: {
        secret: `cpt_mock_${input.locationId}`,
      },
    };
  }

  const body = new URLSearchParams({
    location: input.locationId,
  }).toString();

  const res = await fetch(`${STRIPE_API_BASE}/terminal/connection_tokens`, {
    method: 'POST',
    headers: stripeHeaders(secret, options.connectedAccountId),
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe terminal/connection_tokens failed ${res.status}: ${text.slice(0, 500)}`);
  }

  return {
    mode: 'live',
    token: (await res.json()) as TerminalConnectionToken,
  };
}

export interface TerminalPaymentIntent {
  id: string;
  client_secret: string;
  amount: number;
  status: string;
  payment_method_types?: string[];
}

export interface CreateTerminalPaymentIntentInput {
  orderId: string;
  restaurantId: string;
  amountCents: number;
  applicationFeeCents: number;
}

export interface CreateTerminalPaymentIntentOutcome {
  paymentIntent: TerminalPaymentIntent;
  mode: 'live' | 'mock';
}

export async function createTerminalPaymentIntent(
  input: CreateTerminalPaymentIntentInput,
  options: StripeConnectOptions = {},
): Promise<CreateTerminalPaymentIntentOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      paymentIntent: {
        id: `pi_mock_terminal_${input.orderId}`,
        client_secret: `pi_mock_terminal_${input.orderId}_secret_mock`,
        amount: input.amountCents,
        status: 'requires_payment_method',
        payment_method_types: ['card_present'],
      },
    };
  }

  const body = new URLSearchParams({
    amount: String(input.amountCents),
    currency: 'usd',
    payment_method_types: 'card_present',
    capture_method: 'automatic',
    application_fee_amount: String(input.applicationFeeCents),
    description: `Order ${input.orderId}`,
    'metadata[order_id]': input.orderId,
    'metadata[restaurant_id]': input.restaurantId,
  }).toString();

  const headers = stripeHeaders(secret, options.connectedAccountId);
  headers['Idempotency-Key'] = input.orderId;

  const res = await fetch(`${STRIPE_API_BASE}/payment_intents`, {
    method: 'POST',
    headers,
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe payment_intents failed ${res.status}: ${text.slice(0, 500)}`);
  }

  return {
    mode: 'live',
    paymentIntent: (await res.json()) as TerminalPaymentIntent,
  };
}

export async function retrievePaymentIntent(
  paymentIntentId: string,
  options: StripeConnectOptions = {},
): Promise<CreateTerminalPaymentIntentOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      paymentIntent: {
        id: paymentIntentId,
        client_secret: `${paymentIntentId}_secret_mock`,
        amount: 0,
        status: 'requires_payment_method',
        payment_method_types: paymentIntentId.includes('terminal') ? ['card_present'] : ['card'],
      },
    };
  }

  const res = await fetch(`${STRIPE_API_BASE}/payment_intents/${encodeURIComponent(paymentIntentId)}`, {
    method: 'GET',
    headers: stripeHeaders(secret, options.connectedAccountId),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe payment_intents retrieve failed ${res.status}: ${text.slice(0, 500)}`);
  }

  return {
    mode: 'live',
    paymentIntent: (await res.json()) as TerminalPaymentIntent,
  };
}

/**
 * Create a Stripe Embedded Checkout Session. Returns a `client_secret`
 * for the React `<EmbeddedCheckout>` component to consume; the customer
 * never leaves admin.dialtone.menu.
 *
 * Mock-mode response shape mirrors what Stripe returns in live mode
 * (id + client_secret, null url) so the page can branch on the same
 * field shape regardless of mode.
 */
export async function createEmbeddedCheckoutSession(
  input: EmbeddedCheckoutSessionInput,
  options: StripeConnectOptions = {},
): Promise<CreateCheckoutOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      session: {
        id: `cs_mock_${input.order_id}`,
        url: null,
        client_secret: `cs_mock_${input.order_id}_secret_mock`,
        payment_intent: `pi_mock_${input.order_id}`,
        status: 'open',
        amount_total: null,
      },
    };
  }

  const body = stripeFormBody(buildEmbeddedCheckoutSessionRequest(input));
  const res = await fetch(`${STRIPE_API_BASE}/checkout/sessions`, {
    method: 'POST',
    headers: stripeHeaders(secret, options.connectedAccountId),
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe checkout/sessions (embedded) failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const session = (await res.json()) as CheckoutSessionResponse;
  return { mode: 'live', session };
}

export interface RetrievedCheckoutSession {
  id: string;
  /** 'paid' | 'unpaid' | 'no_payment_required' — the canonical charge state. */
  payment_status: string;
  /** PaymentIntent id (string when not expanded), or null. */
  payment_intent: string | null;
  amount_total: number | null;
  /** 'open' | 'complete' | 'expired'. */
  status: string;
}

export interface RetrieveCheckoutOutcome {
  session: RetrievedCheckoutSession;
  mode: 'live' | 'mock';
}

/**
 * Retrieve a Stripe Checkout Session by id to read its canonical
 * `payment_status`. This is the reconciliation anchor for the
 * charged-but-webhook-missed case (#364): the order carries
 * `stripe_checkout_session_id` from create_payment_session, so we can
 * ask Stripe "did this actually get paid?" without a webhook.
 *
 * Mock mode (STRIPE_SECRET_KEY unset): returns `payment_status='paid'`
 * when the session id contains `paid`, else `'unpaid'`. Real mock
 * sessions minted by createEmbeddedCheckoutSession are `cs_mock_<id>`
 * (→ unpaid, correct — a freshly created session isn't paid yet); a
 * test simulates the webhook-missed-but-charged scenario by setting the
 * order's session id to one containing `paid` (e.g. `cs_mock_paid_<id>`).
 */
export async function retrieveCheckoutSession(
  sessionId: string,
): Promise<RetrieveCheckoutOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    const paid = sessionId.includes('paid');
    return {
      mode: 'mock',
      session: {
        id: sessionId,
        payment_status: paid ? 'paid' : 'unpaid',
        payment_intent: sessionId.replace(/^cs_/, 'pi_'),
        amount_total: null,
        status: paid ? 'complete' : 'open',
      },
    };
  }

  const res = await fetch(`${STRIPE_API_BASE}/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${secret}` },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe checkout/sessions retrieve failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const raw = (await res.json()) as Record<string, unknown>;
  return {
    mode: 'live',
    session: {
      id: String(raw['id'] ?? sessionId),
      payment_status: typeof raw['payment_status'] === 'string' ? raw['payment_status'] : 'unpaid',
      payment_intent: typeof raw['payment_intent'] === 'string' ? raw['payment_intent'] : null,
      amount_total: typeof raw['amount_total'] === 'number' ? raw['amount_total'] : null,
      status: typeof raw['status'] === 'string' ? raw['status'] : 'open',
    },
  };
}

export interface StripeRefund {
  id: string;
  amount: number;
  currency: string;
  status: string;
  payment_intent: string;
  [key: string]: unknown;
}

export interface CreateRefundOutcome {
  refund: StripeRefund;
  mode: 'live' | 'mock';
}

/**
 * Issue a Stripe refund against a payment_intent. Used by
 * admin_cancel_order when cancelling a paid card order.
 *
 * Mock-mode response mirrors the live shape (id starting with `re_`,
 * status='succeeded') so callers don't need to branch on mode for the
 * audit-log write.
 */
export async function createRefund(
  paymentIntentId: string,
  amountCents: number,
  idempotencyKey?: string,
  connectedAccountId?: string,
): Promise<CreateRefundOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      refund: {
        id: `re_mock_${paymentIntentId}`,
        amount: amountCents,
        currency: 'usd',
        status: 'succeeded',
        payment_intent: paymentIntentId,
      },
    };
  }

  const body = new URLSearchParams({
    payment_intent: paymentIntentId,
    amount: String(amountCents),
  }).toString();

  // Idempotency-Key lets the caller retry safely. Stripe returns the
  // original response for replays within 24h, preventing a double-refund
  // when the caller retries after a mid-flight failure.
  const headers = stripeHeaders(secret, connectedAccountId);
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  const res = await fetch(`${STRIPE_API_BASE}/refunds`, {
    method: 'POST',
    headers,
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe refunds failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const refund = (await res.json()) as StripeRefund;
  return { mode: 'live', refund };
}

export function stripeHeaders(secret: string, connectedAccountId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secret}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  const account = connectedAccountId?.trim();
  if (account) {
    headers['Stripe-Account'] = account;
  }
  return headers;
}
