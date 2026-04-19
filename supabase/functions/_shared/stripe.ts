/**
 * Stripe HTTP client for Edge Functions.
 *
 * Hand-rolled over `fetch` rather than the Stripe npm SDK: the SDK
 * adds ~500 KB to the Deno bundle, and we only need two operations
 * right now (create Checkout Session, retrieve Checkout Session). The
 * shared payment module handles the body shape and form-encoding; this
 * file just adds the auth header and parses the JSON response.
 *
 * Dev-mode behavior: when `STRIPE_SECRET_KEY` is unset (local dev
 * without a Stripe test account) `createCheckoutSession` returns a
 * deterministic placeholder so the admin app and voice pipeline still
 * work end-to-end against the local stack. Set
 * `STRIPE_MOCK_MODE=never` to make missing keys a hard error (used by
 * the production edge deployment).
 */

import {
  buildCheckoutSessionRequest,
  stripeFormBody,
  type CheckoutSessionInput,
  type CheckoutSessionResponse,
} from '../../../packages/shared/src/payment/index.ts';
import { optionalEnv } from './env.ts';

const STRIPE_API_BASE = 'https://api.stripe.com/v1';

export interface CreateCheckoutOutcome {
  session: CheckoutSessionResponse;
  mode: 'live' | 'mock';
}

export async function createCheckoutSession(
  input: CheckoutSessionInput,
): Promise<CreateCheckoutOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    // Local dev or CI without a Stripe test account — emit a placeholder
    // so downstream code (order creation, SMS dispatch) runs unchanged.
    return {
      mode: 'mock',
      session: {
        id: `cs_mock_${input.order_id}`,
        url: `https://buy.stripe.test/pending/${input.order_id}`,
        payment_intent: `pi_mock_${input.order_id}`,
        status: 'open',
        amount_total: null,
      },
    };
  }

  const body = stripeFormBody(buildCheckoutSessionRequest(input));
  const res = await fetch(`${STRIPE_API_BASE}/checkout/sessions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe checkout/sessions failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const session = (await res.json()) as CheckoutSessionResponse;
  return { mode: 'live', session };
}
