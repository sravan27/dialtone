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
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe checkout/sessions (embedded) failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const session = (await res.json()) as CheckoutSessionResponse;
  return { mode: 'live', session };
}
