/**
 * vapi_send_payment_link — explicit in-call SMS dispatch for finalized
 * voice orders. This removes dependence on end-of-call timing for the
 * happy path: after caller consent, the assistant invokes this tool and
 * gets a deterministic send/skip response.
 *
 * Idempotency:
 * - If a non-failed payment_link SMS already exists for this order,
 *   returns `{ status: 'ok', already_sent: true }` without sending again.
 * - If a prior attempt failed (`twilio_status='failed'`), retries once.
 */

import { z } from 'zod';

import { paymentLinkSms } from '../../../packages/shared/src/payment/index.ts';
import { loadCallState } from '../_shared/call-state.ts';
import { customerBaseUrlForSlug } from '../_shared/env.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { dispatchSms } from '../_shared/sms.ts';
import { serviceClient } from '../_shared/supabase.ts';

const E164 = /^\+\d{8,15}$/;

// Spoken verbatim by the agent after consent (prompt step 7c). Returned on
// every status='ok' so the next-steps narration is tool-delivered like
// wait_time_text — prompt-only narration here was getting skipped/paraphrased.
const NEXT_STEPS_TEXT =
  "Tap the link to complete payment. Once it's paid, your order goes straight to the kitchen, and you'll get another text when it's ready.";

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z
    .object({
      sms_phone: z.string().regex(E164).optional(),
    })
    .optional()
    .default({}),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id, arguments: args } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    const { data: voiceCall, error: vcErr } = await client
      .from('voice_calls')
      .select('restaurant_id, customer_phone, order_id, raw_payload')
      .eq('vapi_call_id', call_id)
      .maybeSingle();
    if (vcErr) throw vcErr;
    if (!voiceCall) return notFound(`No active call ${call_id}`);
    if (!voiceCall.order_id) {
      return jsonResponse({
        status: 'validation_error',
        error: 'order_not_finalized',
        message: 'No finalized order exists yet. Call finalize_order before sending payment link SMS.',
      });
    }

    const smsTarget =
      args.sms_phone ??
      state.sms_phone_override ??
      voiceCall.customer_phone;

    if (!smsTarget) {
      return jsonResponse({
        status: 'validation_error',
        error: 'sms_phone_missing',
        message: 'No SMS destination number is available for this call.',
      });
    }

    const prior = await latestPaymentLinkSmsStatus(client, voiceCall.order_id);
    if (prior && prior.twilio_status !== 'failed') {
      return jsonResponse({
        status: 'ok',
        sent: false,
        already_sent: true,
        to: prior.to_number,
        mode: prior.mode,
        next_steps_text: NEXT_STEPS_TEXT,
      });
    }

    const { data: order, error: orderErr } = await client
      .from('orders')
      .select('id, customer_id, status, payment_short_code')
      .eq('id', voiceCall.order_id)
      .single();
    if (orderErr) throw orderErr;

    if (order.status === 'cancelled') {
      return jsonResponse({
        status: 'validation_error',
        error: 'order_cancelled',
        message: 'This order is cancelled, so no payment-link SMS can be sent.',
      });
    }

    if (!order.payment_short_code) {
      return jsonResponse({
        status: 'validation_error',
        error: 'missing_payment_short_code',
        message: 'Order has no payment_short_code yet. Try finalize_order again.',
      });
    }

    const { data: restaurant, error: restaurantErr } = await client
      .from('restaurants')
      .select('name, display_name, slug')
      .eq('id', voiceCall.restaurant_id)
      .single();
    if (restaurantErr) throw restaurantErr;

    // Stripe Checkout Session creation has been deferred to the
    // tip-selection page (`create_payment_session`, issue #91). The SMS
    // body now points to <slug>.pay.dialtone.menu/p/<short_code> — the
    // branded per-restaurant host (#395). The customer picks a tip
    // there, which triggers the actual Stripe session creation, then the
    // page redirects to Stripe Checkout.
    const publicBaseUrl = customerBaseUrlForSlug(restaurant.slug);
    const paymentUrl = `${publicBaseUrl}/p/${order.payment_short_code}`;

    const body = paymentLinkSms({
      restaurant_name: restaurant.display_name ?? restaurant.name,
      payment_url: paymentUrl,
    });

    const outcome = await dispatchSms(client, {
      restaurant_id: voiceCall.restaurant_id,
      to: smsTarget,
      body,
      purpose: 'payment_link',
      order_id: order.id,
      customer_id: order.customer_id ?? undefined,
    });

    return jsonResponse({
      status: 'ok',
      sent: true,
      already_sent: false,
      to: smsTarget,
      mode: outcome.mode,
      purpose: 'payment_link',
      next_steps_text: NEXT_STEPS_TEXT,
    });
  } catch (e) {
    return serverError('send_payment_link_failed', e);
  }
});

async function latestPaymentLinkSmsStatus(
  client: ReturnType<typeof serviceClient>,
  orderId: string,
): Promise<
  | {
      twilio_status: string | null;
      to_number: string;
      mode: 'live' | 'mock';
    }
  | null
> {
  const { data, error } = await client
    .from('sms_messages')
    .select('twilio_status, to_number, twilio_sid')
    .eq('order_id', orderId)
    .eq('purpose', 'payment_link')
    .eq('direction', 'outbound')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;

  return {
    twilio_status: data.twilio_status,
    to_number: data.to_number,
    mode: data.twilio_sid?.startsWith('TX_mock_') ? 'mock' : 'live',
  };
}
