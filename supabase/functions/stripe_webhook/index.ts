/**
 * stripe_webhook — receives Stripe webhook events.
 *
 * Flow:
 *   1. Read the raw request body (must be exact bytes for HMAC).
 *   2. Verify the Stripe-Signature header against STRIPE_WEBHOOK_SECRET.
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
 * Dev-mode: if STRIPE_WEBHOOK_SECRET is unset and
 * STRIPE_MOCK_MODE != 'never', the signature check is skipped. This
 * lets Supabase CLI + local tests post simulated events without
 * signing. Production must always set the secret.
 */

import { verifyStripeSignature } from '../../../packages/shared/src/payment/index.ts';
import type {
  StripeWebhookEvent,
} from '../../../packages/shared/src/payment/index.ts';
import { orderConfirmedSms } from '../../../packages/shared/src/payment/index.ts';
import { acceptCarrierDelivery } from '../_shared/carrier.ts';
import { optionalEnv } from '../_shared/env.ts';
import { jsonResponse, serverError } from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { dispatchSms } from '../_shared/sms.ts';

const HANDLED_EVENT_TYPES = new Set([
  'checkout.session.completed',
  'checkout.session.expired',
  'payment_intent.payment_failed',
]);

Deno.serve(async (req) => {
  let rawBody: string;
  try {
    rawBody = await req.text();
  } catch (e) {
    return serverError('stripe_webhook_body_read_failed', e);
  }

  const signatureHeader = req.headers.get('stripe-signature');
  const secret = optionalEnv('STRIPE_WEBHOOK_SECRET');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  let event: StripeWebhookEvent;
  if (secret) {
    const verification = await verifyStripeSignature(rawBody, signatureHeader, secret);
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
    const metadata = (data['metadata'] ?? {}) as Record<string, string>;
    const restaurantId = metadata['restaurant_id'] ?? null;
    const orderId = metadata['order_id'] ?? null;
    const paymentIntentId =
      typeof data['payment_intent'] === 'string'
        ? (data['payment_intent'] as string)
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
      // Return the updated row so we can confirm a row was actually changed.
      // Supabase resolves with error:null and data:[] when zero rows match,
      // so we must inspect data rather than relying on the absence of an error.
      const { data: updatedRows, error } = await client
        .from('orders')
        .update({
          status: 'paid',
          paid_at: new Date().toISOString(),
          stripe_payment_intent_id: paymentIntentId,
          stripe_checkout_session_id:
            typeof data['id'] === 'string' ? (data['id'] as string) : null,
        })
        .eq('id', orderId)
        // Guard against re-applying if the order is already past pending_payment.
        .eq('status', 'pending_payment')
        .select('id')
        .maybeSingle();
      if (error) throw error;

      // Only run downstream side effects (SMS + carrier accept) when
      // this event actually flipped the status. updatedRows is null when
      // zero rows matched (order already paid or further along),
      // preventing duplicates on Stripe retries.
      if (updatedRows) {
        // Single fetch shared by both side-effect blocks below — pulls
        // everything we need for the confirmation SMS AND the carrier
        // accept (markup_bps + carrier_tip_cents).
        const { data: orderRow } = await client
          .from('orders')
          .select(
            'customer_phone, restaurant_id, total_cents, tip_cents, carrier_tip_cents, fulfillment, restaurants(name, display_name, carrier_markup_bps), order_items(is_alcohol)',
          )
          .eq('id', orderId)
          .single();
        const restaurantData = orderRow?.restaurants as
          | { name: string; display_name: string | null; carrier_markup_bps: number }
          | null;

        // --- Customer confirmation SMS ---
        if (orderRow?.customer_phone) {
          try {
            const restaurantName =
              restaurantData?.display_name ?? restaurantData?.name ?? 'Your restaurant';
            const items =
              (orderRow.order_items as { is_alcohol: boolean }[] | null) ?? [];
            const hasAlcohol = items.some((i) => i.is_alcohol === true);
            await dispatchSms(client, {
              restaurant_id: orderRow.restaurant_id,
              to: orderRow.customer_phone,
              body: orderConfirmedSms({
                restaurant_name: restaurantName,
                total_cents: orderRow.total_cents,
                tip_cents: orderRow.tip_cents,
                has_alcohol: hasAlcohol,
                fulfillment: orderRow.fulfillment,
              }),
              purpose: 'order_confirmed',
              order_id: orderId,
            });
          } catch (smsErr) {
            console.error('[stripe_webhook] order_confirmed SMS failed (non-fatal)', smsErr);
          }
        }

        // --- Carrier accept (post-charge, per #325) ---
        // DoorDash accept moved here from create_payment_session: customer
        // has now actually paid, so committing to a Dasher no longer means
        // "potentially eat a $5 cancel fee on an abandoned cart". If the
        // 5-min DoorDash quote expired during the gap, acceptCarrierDelivery
        // re-quotes with a fresh external_delivery_id and retries once
        // (#320 + #321). Accept failure is non-fatal — customer is paid,
        // admin must reconcile (manual retry / refund / out-of-band
        // dispatch). Future incident_events surface (#323) will capture
        // these for in-product visibility.
        if (orderRow?.fulfillment === 'delivery') {
          try {
            const { data: carrierRow } = await client
              .from('carrier_deliveries')
              .select('external_delivery_id, status')
              .eq('order_id', orderId)
              .eq('provider', 'doordash')
              .maybeSingle();
            if (carrierRow && carrierRow.status === 'quote') {
              await acceptCarrierDelivery(client, {
                order_id: orderId,
                external_delivery_id: carrierRow.external_delivery_id,
                tip_cents: orderRow.carrier_tip_cents ?? 0,
                markup_bps: restaurantData?.carrier_markup_bps ?? 1000,
              });
            }
            // No carrier row OR row past 'quote' → no-op. The former
            // means the page-load quote step never ran (rare; e.g.
            // legacy order created via direct admin path); the latter
            // means accept has already happened (idempotent replay).
          } catch (acceptErr) {
            console.error(
              '[stripe_webhook] carrier accept failed (non-fatal — customer paid, admin must reconcile)',
              acceptErr,
            );
          }
        }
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
