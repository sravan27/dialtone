/**
 * stripe_webhook — receives Stripe webhook events.
 *
 * Flow:
 *   1. Read the raw request body (must be exact bytes for HMAC).
 *   2. Verify the Stripe-Signature header against the configured signing
 *      secret(s): STRIPE_WEBHOOK_SECRET (platform endpoint) and, when set,
 *      STRIPE_CONNECT_WEBHOOK_SECRET (Connect endpoint for connected-account
 *      events — Direct-Charge payment_intent.succeeded + account.updated,
 *      TTP-022). Each endpoint signs with its own secret, so we accept the
 *      first secret that verifies.
 *   3. Insert a `payment_events` row. `stripe_event_id` is UNIQUE so
 *      duplicate deliveries (Stripe retries on any non-2xx) are
 *      swallowed by the constraint — that's the idempotency boundary.
 *   4. Dispatch on `event.type`:
 *        checkout.session.completed  -> orders.status = 'paid' + confirmation SMS
 *        payment_intent.payment_failed -> orders.status = 'failed'
 *        checkout.session.expired    -> orders.status = 'failed'
 *      Other events are acknowledged without side effect.
 *   5. Return 200 on success (including "already processed").
 *      Return 400 on signature failure (Stripe won't retry a bad sig).
 *      Return 500 on unexpected error (Stripe will retry).
 *
 * Dev-mode: if NO webhook secret is set and STRIPE_MOCK_MODE != 'never',
 * the signature check is skipped. This lets Supabase CLI + local tests post
 * simulated events without signing. Production must always set the secret(s).
 */

import { verifyStripeSignatureAny } from '../../../packages/shared/src/payment/index.ts';
import type {
  StripeWebhookEvent,
} from '../../../packages/shared/src/payment/index.ts';
import { optionalEnv } from '../_shared/env.ts';
import { jsonResponse, serverError } from '../_shared/http.ts';
import { applyCheckoutSessionPaid } from '../_shared/payment-reconcile.ts';
import { serviceClient } from '../_shared/supabase.ts';

const HANDLED_EVENT_TYPES = new Set([
  'checkout.session.completed',
  'checkout.session.expired',
  'payment_intent.payment_failed',
  'payment_intent.succeeded', // Tap to Pay (card_present) on connected account
  'account.updated', // Connect onboarding state (#302) — looked up by stripe_account_id
]);

Deno.serve(async (req) => {
  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch (e) {
    return serverError('stripe_webhook_body_read_failed', e);
  }

  const signatureHeader = req.headers.get('stripe-signature');
  // Two Stripe endpoints can hit this one URL, each with its own signing
  // secret: the platform-account endpoint (STRIPE_WEBHOOK_SECRET) and the
  // Connect endpoint for connected-account events (STRIPE_CONNECT_WEBHOOK_SECRET,
  // TTP-022). Stripe signs each delivery with the originating endpoint's secret,
  // so verify against whichever is configured and accept the first that matches.
  const secrets = [
    optionalEnv('STRIPE_WEBHOOK_SECRET'),
    optionalEnv('STRIPE_CONNECT_WEBHOOK_SECRET'),
  ].filter((s): s is string => Boolean(s));
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  let event: StripeWebhookEvent;
  if (secrets.length > 0) {
    const verification = await verifyStripeSignatureAny(rawBody, signatureHeader, secrets);
    if (!verification.ok) {
      // 400 — bad signature is client error; Stripe won't retry.
      return jsonResponse(
        { status: 'bad_signature', reason: verification.reason },
        400,
      );
    }
    event = verification.event;
  } else {
    if (mockMode === 'never') {
      return jsonResponse(
        { status: 'bad_signature', reason: 'missing_secret' },
        400,
      );
    }
    // Mock/dev mode — trust the body. Never enabled in production.
    try {
      event = JSON.parse(rawBody) as StripeWebhookEvent;
    } catch {
      return jsonResponse({ status: 'bad_request', message: 'invalid_json' }, 400);
    }
  }

  try {
    const client = serviceClient();
    const data = event.data?.object ?? {};

    // Connect account lifecycle (#302). This is a connected-account event whose
    // object is the Account itself, not an order — resolve the restaurant by
    // stripe_account_id, not order metadata, so it sits ahead of the order
    // path below (which bails when there is no order metadata).
    if (event.type === 'account.updated') {
      const acctId = typeof data['id'] === 'string' ? (data['id'] as string) : null;
      if (!acctId) return jsonResponse({ status: 'ignored', reason: 'no_account_id' });
      // payouts_enabled included so "Connected" can't show while payouts are
      // blocked (matches stripe_connect_status's derivation).
      const onboardingComplete =
        data['charges_enabled'] === true &&
        data['payouts_enabled'] === true &&
        data['details_submitted'] === true;
      const { error } = await client
        .from('restaurants')
        .update({ stripe_onboarding_complete: onboardingComplete })
        .eq('stripe_account_id', acctId);
      if (error) throw error;
      return jsonResponse({ status: 'ok', handled: true, onboarding_complete: onboardingComplete });
    }

    const metadata = (data['metadata'] ?? {}) as Record<string, string>;
    const restaurantId = metadata['restaurant_id'] ?? null;
    const orderId = metadata['order_id'] ?? null;
    const paymentIntentId =
      typeof data['payment_intent'] === 'string'
        ? (data['payment_intent'] as string)
        : typeof data['id'] === 'string' && event.type.startsWith('payment_intent.')
          ? (data['id'] as string)
          : null;
    const amountTotal =
      typeof data['amount_total'] === 'number'
        ? (data['amount_total'] as number)
        : null;

    if (!restaurantId) {
      // Webhook for an event we don't own (maybe Connect account-level).
      // Log and ack; do not error.
      return jsonResponse({ status: 'ignored', reason: 'no_restaurant_metadata' });
    }

    // Idempotency: UNIQUE on payment_events.stripe_event_id. Duplicate
    // deliveries hit the constraint and return a 23505 error — we
    // detect that and return success without doing the status flip
    // twice.
    const { error: insertErr } = await client.from('payment_events').insert({
      restaurant_id: restaurantId,
      order_id: orderId,
      kind: 'stripe_webhook',
      stripe_event_id: event.id,
      stripe_event_type: event.type,
      stripe_payment_intent_id: paymentIntentId,
      amount_cents: amountTotal,
      raw_payload: event as unknown as Record<string, unknown>,
    });

    if (insertErr) {
      // Postgres 23505 = unique_violation. Anything else is a real error.
      if ((insertErr as { code?: string }).code === '23505') {
        return jsonResponse({ status: 'ok', idempotent: true });
      }
      throw insertErr;
    }

    if (!HANDLED_EVENT_TYPES.has(event.type) || !orderId) {
      return jsonResponse({ status: 'ok', handled: false });
    }

    if (event.type === 'checkout.session.completed') {
      // Guarded paid flip + post-charge side effects (confirmation SMS,
      // carrier accept). Shared with the reconciliation paths (#364) so
      // a webhook-driven flip and a Stripe-reconciled flip behave
      // identically; the guard inside makes Stripe retries idempotent.
      await applyCheckoutSessionPaid(client, {
        orderId,
        paymentIntentId,
        sessionId: typeof data['id'] === 'string' ? (data['id'] as string) : null,
      });
    } else if (event.type === 'payment_intent.succeeded') {
      // Tap to Pay (card_present) on connected account. Webhook payloads carry
      // payment_method as an id string, so key off payment_method_types.
      const paymentMethodTypes = Array.isArray(data['payment_method_types'])
        ? data['payment_method_types'].filter((value): value is string => typeof value === 'string')
        : [];
      if (paymentMethodTypes.includes('card_present')) {
        // Same flow as checkout.session.completed: mark paid + send confirmation SMS
        await applyCheckoutSessionPaid(client, {
          orderId,
          paymentIntentId,
          sessionId: null, // Terminal doesn't have a session_id
        });
      }
    } else if (
      event.type === 'payment_intent.payment_failed' ||
      event.type === 'checkout.session.expired'
    ) {
      const { error } = await client
        .from('orders')
        .update({ status: 'failed' })
        .eq('id', orderId)
        .eq('status', 'pending_payment');
      if (error) throw error;
    }

    return jsonResponse({ status: 'ok', handled: true });
  } catch (e) {
    return serverError('stripe_webhook_failed', e);
  }
});
