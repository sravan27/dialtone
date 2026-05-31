/**
 * admin_cancel_order — admin-facing endpoint that cancels an order and
 * handles the associated side effects atomically:
 *
 *   1. Issue a Stripe refund if status='paid' and payment_method='card'
 *      (paid cash orders are noted, no refund — money was collected at
 *      counter; staff handles cash refund out of band).
 *   2. Update orders: status='cancelled', cancelled_at=now().
 *   3. Persist a payment_events row with kind='stripe_refund' for audit.
 *   4. Send the customer an orderCancelledSms.
 *
 * Auth: caller must be active staff at the order's restaurant.
 *
 * Refusals:
 *   - cancelled / failed / completed → 409 (terminal or post-fulfilment;
 *     a completed order has already been handed to the customer, so
 *     "cancel" is no longer the right verb — that'd be a post-fulfilment
 *     refund, which is a different operational flow with no v1 UI).
 *
 * The kitchen card disappears automatically: the kitchen app subscribes
 * to orders via realtime and filters non-cancelled statuses client-side.
 *
 * Idempotency: the Stripe refund call carries `Idempotency-Key:
 * cancel-<order_id>`. If the Stripe call succeeds but the subsequent
 * orders.update or payment_events.insert fails, the operator can retry
 * the action — Stripe returns the original refund response for replays
 * within 24h, so no second refund is issued.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { orderCancelledSms } from '../../../packages/shared/src/payment/index.ts';
import { cancelCarrierDelivery } from '../_shared/carrier.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { dispatchSms } from '../_shared/sms.ts';
import { createRefund } from '../_shared/stripe.ts';

const RequestSchema = z.object({
  order_id: z.string().min(1),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    const authHeader = req.headers.get('authorization');
    if (!authHeader) return jsonResponse({ status: 'unauthorized' }, 401);

    const authedClient = createClient<Database>(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_ANON_KEY'),
      {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      },
    );

    const { data: userRes, error: userErr } = await authedClient.auth.getUser();
    if (userErr || !userRes.user) return jsonResponse({ status: 'unauthorized' }, 401);

    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { order_id } = parsed.data;

    const service = serviceClient();

    const { data: order, error: orderErr } = await service
      .from('orders')
      .select(
        'id, restaurant_id, customer_phone, status, payment_method, order_number, total_cents, stripe_payment_intent_id, fulfillment',
      )
      .eq('id', order_id)
      .maybeSingle();
    if (orderErr) throw orderErr;
    if (!order) return jsonResponse({ status: 'not_found' }, 404);

    // Cross-tenant guard
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', order.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    // Terminal-state refusal. `completed` is also blocked here even
    // though it's not technically terminal in the same sense as
    // cancelled/failed — a completed order has already been fulfilled
    // and handed to the customer, so "cancel" is no longer the right
    // verb (it'd be a post-fulfilment refund, which is a different
    // operational flow we don't have a UI for in v1). The UI also
    // hides the Cancel button for `completed` per CANCELLABLE_STATUSES
    // in apps/admin/src/pages/orders/orders-page.tsx, so the only way
    // to hit this case is a direct API call.
    if (
      order.status === 'cancelled' ||
      order.status === 'failed' ||
      order.status === 'completed'
    ) {
      return jsonResponse(
        {
          status: 'invalid_state',
          code: order.status,
          message: `Order is already ${order.status}.`,
        },
        409,
      );
    }

    // Cancel the active DoorDash delivery (if any) BEFORE the Stripe
    // refund + order flip. Non-fatal — if DoorDash cancel fails (5xx,
    // network blip, terminal-state, undocumented endpoint surprise),
    // we still want to flip the order to cancelled and refund. Admin
    // can manually cancel on the DoorDash dashboard if needed. The
    // cancellation fee, when DoorDash returns one, rides through to
    // the response so the operator sees what was assessed. See #324.
    let carrierCancelMode: 'live' | 'mock' | 'noop' | 'error' = 'noop';
    let carrierCancellationFeeCents: number | null = null;
    if (order.fulfillment === 'delivery') {
      try {
        const outcome = await cancelCarrierDelivery(service, order.id);
        carrierCancelMode = outcome.mode;
        carrierCancellationFeeCents = outcome.cancellation_fee_cents;
      } catch (carrierErr) {
        carrierCancelMode = 'error';
        console.error(
          '[admin_cancel_order] carrier cancel failed (non-fatal — order still cancelled, manual DoorDash cleanup needed)',
          carrierErr,
        );
      }
    }

    // Refund path: only paid card orders. Pending_payment never charged
    // the customer, so there's nothing to refund. Cash orders had cash
    // collected at counter; the refund is handled out of band by staff.
    let refund: { id: string; amount_cents: number } | null = null;

    const shouldRefund =
      order.status === 'paid' && order.payment_method === 'card';

    if (shouldRefund) {
      if (!order.stripe_payment_intent_id) {
        // Defensive — a paid card order should always have its PI on the
        // row (set by stripe_webhook when the checkout completes). If
        // we got here without one, that's a server bug, not a client
        // mistake.
        throw new Error(
          `paid card order ${order.id} has no stripe_payment_intent_id`,
        );
      }

      // Idempotency key derived from order.id so retries against the
      // same order return Stripe's original refund response rather than
      // issuing a second refund. Covers the (status flip fails after
      // refund succeeds) failure path.
      const refundOutcome = await createRefund(
        order.stripe_payment_intent_id,
        order.total_cents,
        `cancel-${order.id}`,
      );

      const { error: eventErr } = await service.from('payment_events').insert({
        restaurant_id: order.restaurant_id,
        order_id: order.id,
        kind: 'stripe_refund',
        stripe_payment_intent_id: order.stripe_payment_intent_id,
        amount_cents: order.total_cents,
        raw_payload: refundOutcome.refund as unknown as Record<string, unknown>,
      });
      if (eventErr) throw eventErr;

      refund = { id: refundOutcome.refund.id, amount_cents: order.total_cents };
    }

    // Flip the order status. Kitchen filter on the realtime channel
    // makes the card disappear there within 1-2s.
    const { error: updateErr } = await service
      .from('orders')
      .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
      .eq('id', order.id);
    if (updateErr) throw updateErr;

    const { data: restaurant } = await service
      .from('restaurants')
      .select('name, display_name')
      .eq('id', order.restaurant_id)
      .single();
    const restaurantName = restaurant?.display_name ?? restaurant?.name ?? 'Your order';

    // SMS is best-effort: if it fails the cancel + refund stay. Operator
    // can resend via admin_resend_sms once we relax that path's status
    // gate (it currently 409s on cancelled — future enhancement if
    // needed).
    let smsOutcome: { sms_id: string; mode: 'live' | 'mock' } | null = null;
    try {
      const outcome = await dispatchSms(service, {
        restaurant_id: order.restaurant_id,
        to: order.customer_phone,
        body: orderCancelledSms({
          restaurant_name: restaurantName,
          order_number: order.order_number,
          refund_issued: refund !== null,
          refund_amount_cents: refund?.amount_cents,
        }),
        purpose: 'order_cancelled',
        order_id: order.id,
      });
      smsOutcome = { sms_id: outcome.sms_id, mode: outcome.mode };
    } catch (e) {
      console.error('[admin_cancel_order] cancellation SMS failed', e);
    }

    return jsonResponse({
      status: 'ok',
      order_id: order.id,
      refund,
      sms_outcome: smsOutcome,
      carrier_cancel: {
        mode: carrierCancelMode,
        cancellation_fee_cents: carrierCancellationFeeCents,
      },
    });
  } catch (e) {
    return serverError('admin_cancel_order_failed', e);
  }
});
