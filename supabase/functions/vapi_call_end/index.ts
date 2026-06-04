/**
 * vapi_call_end — fires when Vapi ends the call. Patches the
 * `voice_calls` row with duration, transcript, recording URL, cost, and
 * the `ended_reason` the agent reported. Also dispatches follow-up SMS
 * when the reason matches a notification-worthy state:
 *
 *   'order_placed'         -> payment link SMS via dispatchSms
 *   'reservation_booked'   -> (M9) reservation confirmation SMS
 *   'reservation_cancelled'-> no SMS (verbal confirmation sufficed)
 *   anything else          -> no follow-up
 *
 * SMS failures are logged but don't fail the webhook — the row gets
 * patched either way, so Vapi doesn't retry and cause a duplicate
 * order.
 */

import { z } from 'zod';

import { paymentLinkSms } from '../../../packages/shared/src/payment/index.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { customerBaseUrlForSlug } from '../_shared/env.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { dispatchSms } from '../_shared/sms.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  ended_reason: z.string().optional(),
  ended_at: z.string().datetime().optional(),
  duration_seconds: z.number().int().nonnegative().optional(),
  transcript: z.string().optional(),
  recording_url: z.string().url().optional(),
  cost_cents: z.number().int().nonnegative().optional(),
  notes: z.string().optional(),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const {
      call_id,
      ended_reason,
      ended_at,
      duration_seconds,
      transcript,
      recording_url,
      cost_cents,
    } = parsed.data;

    const client = serviceClient();
    const { data: existing, error: fetchErr } = await client
      .from('voice_calls')
      .select('id, restaurant_id, customer_phone, order_id, raw_payload')
      .eq('vapi_call_id', call_id)
      .maybeSingle();
    if (fetchErr) throw fetchErr;
    if (!existing) return notFound(`No active call ${call_id}`);

    const patch: Record<string, unknown> = {
      ended_at: ended_at ?? new Date().toISOString(),
      ended_reason: ended_reason ?? null,
      duration_seconds: duration_seconds ?? null,
      transcript: transcript ?? null,
      recording_url: recording_url ?? null,
      cost_cents: cost_cents ?? null,
    };

    const { error: updateErr } = await client
      .from('voice_calls')
      .update(patch)
      .eq('vapi_call_id', call_id);
    if (updateErr) throw updateErr;

    // Follow-up SMS dispatch. Best-effort: log on failure, do not throw.
    // Override the SMS recipient with the caller-confirmed number when
    // they corrected the auto-detected caller ID (set by
    // vapi_finalize_order on raw_payload.sms_phone_override).
    const rawPayload = existing.raw_payload as { sms_phone_override?: string } | null;
    const smsTarget = rawPayload?.sms_phone_override ?? existing.customer_phone;
    let sms_dispatched: { mode: 'live' | 'mock'; purpose: string } | null = null;

    // Defense-in-depth on SMS dispatch — three independent gates so
    // any single one held by an unreliable LLM tool call still blocks
    // an SMS to a caller who explicitly declined:
    //
    //   GATE 1 (server-side state, set by vapi_cancel_order):
    //     order.status === 'cancelled' → never send. The LLM is
    //     instructed to call cancel_order BEFORE end_call on the
    //     decline path, so even if end_call is forgotten this gate
    //     still blocks correctly. This is the reliable gate.
    //
    //   GATE 2 (call-end reason, set by end_call invocation):
    //     ended_reason === 'customer_declined' → never send. Catches
    //     the case where cancel_order was forgotten but end_call
    //     wasn't.
    //
    //   FALLBACK (loose default): order_id exists + smsTarget set →
    //     send. Catches the happy-path case where the LLM speaks
    //     goodbye but forgets to invoke end_call (Vapi reports
    //     'customer-ended-call'). Without this loose default the
    //     payment-link SMS dropped silently — observed live May 4
    //     2026. Risk is bounded: caller initiated the transactional
    //     order, the consent ask precedes finalize_order in the
    //     prompt, and 10DLC permits transactional SMS for
    //     caller-initiated transactions.
    let orderStatus: string | null = null;
    if (existing.order_id) {
      const { data: orderRow, error: orderErr } = await client
        .from('orders')
        .select('status')
        .eq('id', existing.order_id)
        .maybeSingle();
      if (!orderErr && orderRow) orderStatus = orderRow.status;
    }
    const shouldDispatchSms =
      existing.order_id &&
      smsTarget &&
      orderStatus !== 'cancelled' && // Gate 1 — explicit server-side cancel
      ended_reason !== 'customer_declined'; // Gate 2 — explicit call-end reason
    if (shouldDispatchSms) {
      try {
        const hasPriorPaymentLink = await hasNonFailedPaymentLinkSms(client, existing.order_id!);
        if (!hasPriorPaymentLink) {
          sms_dispatched = await dispatchOrderPaymentSms(
            client,
            existing.restaurant_id,
            existing.order_id!,
            smsTarget!,
          );
        }
      } catch (e) {
        console.error('[call_end_sms_failed]', e);
      }
    }

    return jsonResponse({ status: 'ok', sms_dispatched });
  } catch (e) {
    return serverError('call_end_failed', e);
  }
});

async function dispatchOrderPaymentSms(
  client: ReturnType<typeof serviceClient>,
  restaurantId: string,
  orderId: string,
  to: string,
): Promise<{ mode: 'live' | 'mock'; purpose: string }> {
  const { data: order, error: orderErr } = await client
    .from('orders')
    .select('id, customer_id, payment_short_code')
    .eq('id', orderId)
    .single();
  if (orderErr) throw orderErr;

  if (!order.payment_short_code) {
    throw new Error(`Order ${orderId} has no payment_short_code persisted`);
  }

  const { data: restaurant } = await client
    .from('restaurants')
    .select('name, display_name, slug')
    .eq('id', restaurantId)
    .single();

  // Stripe Checkout Session creation is deferred to the tip-selection
  // page (`create_payment_session`, issue #91). The SMS body now points
  // to <slug>.pay.dialtone.menu/p/<short_code> — the branded
  // per-restaurant host (#395). The customer picks a tip there, which
  // triggers the actual Stripe session creation, then the page redirects
  // to Stripe Checkout.
  const publicBaseUrl = customerBaseUrlForSlug(restaurant?.slug);
  const paymentUrl = `${publicBaseUrl}/p/${order.payment_short_code}`;

  const body = paymentLinkSms({
    restaurant_name: restaurant?.display_name ?? restaurant?.name ?? 'Your order',
    payment_url: paymentUrl,
  });

  const outcome = await dispatchSms(client, {
    restaurant_id: restaurantId,
    to,
    body,
    purpose: 'payment_link',
    order_id: orderId,
    customer_id: order.customer_id ?? undefined,
  });
  return { mode: outcome.mode, purpose: 'payment_link' };
}

async function hasNonFailedPaymentLinkSms(
  client: ReturnType<typeof serviceClient>,
  orderId: string,
): Promise<boolean> {
  const { data, error } = await client
    .from('sms_messages')
    .select('twilio_status')
    .eq('order_id', orderId)
    .eq('purpose', 'payment_link')
    .eq('direction', 'outbound')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) return false;
  return data.twilio_status !== 'failed';
}
