/**
 * vapi_cancel_order — flips a pending_payment order to cancelled when
 * the caller declines the SMS payment-link consent (step 10 of the
 * order flow). Server-side state change so the post-call SMS dispatch
 * in vapi_call_end can gate on order.status === 'pending_payment' and
 * stay silent for cancelled orders, even if the LLM forgets to invoke
 * end_call(reason='customer_declined') after the cancellation.
 *
 * Idempotent on the order row: a cancelled order won't transition to
 * cancelled twice. Returns ok in both cases so the LLM can call this
 * without a wrapping conditional.
 *
 * Note: this Edge Function only handles voice-initiated cancellations
 * for orders linked to the active voice_calls row. Admin/staff
 * cancellations for arbitrary orders go through a different path
 * (M12 admin order history work).
 */

import { z } from 'zod';

import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    reason: z.string().min(1),
  }),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id, arguments: args } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    // Look up the order row associated with this call. If finalize_order
    // hasn't run yet there's nothing to cancel — return ok so the LLM
    // can call this defensively without a precondition check.
    const { data: voiceCall, error: vcErr } = await client
      .from('voice_calls')
      .select('order_id')
      .eq('vapi_call_id', call_id)
      .maybeSingle();
    if (vcErr) throw vcErr;
    if (!voiceCall?.order_id) {
      return jsonResponse({
        status: 'ok',
        message: 'no_order_to_cancel',
        cancelled: false,
      });
    }

    const { data: order, error: orderErr } = await client
      .from('orders')
      .select('id, status')
      .eq('id', voiceCall.order_id)
      .single();
    if (orderErr) throw orderErr;

    // Idempotent on already-cancelled.
    if (order.status === 'cancelled') {
      return jsonResponse({
        status: 'ok',
        message: 'already_cancelled',
        cancelled: true,
      });
    }

    // Only cancel pending_payment orders. A paid or kitchen-advanced
    // order shouldn't be cancellable from the voice path — kitchen
    // owns those state transitions.
    if (order.status !== 'pending_payment') {
      return jsonResponse({
        status: 'validation_error',
        error: 'order_not_cancellable',
        message: `Order is in status "${order.status}" — only pending_payment orders can be cancelled from the voice agent.`,
        cancelled: false,
      });
    }

    // We don't have a dedicated cancellation_reason column on orders
    // (no migration in this PR), so the reason is preserved in two
    // places: the call transcript Vapi captures, and a structured
    // prefix on orders.notes so admin order history can show it.
    const reasonNote = `[cancelled: ${args.reason}]`;
    const { error: updateErr } = await client
      .from('orders')
      .update({
        status: 'cancelled',
        cancelled_at: new Date().toISOString(),
        notes: reasonNote,
      })
      .eq('id', voiceCall.order_id)
      .eq('status', 'pending_payment'); // optimistic-concurrency guard
    if (updateErr) throw updateErr;

    return jsonResponse({
      status: 'ok',
      cancelled: true,
      reason: args.reason,
    });
  } catch (e) {
    return serverError('cancel_order_failed', e);
  }
});
