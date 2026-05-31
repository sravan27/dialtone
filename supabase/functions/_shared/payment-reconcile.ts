/**
 * payment-reconcile — shared "mark an order paid" + "reconcile against
 * Stripe" logic (#364).
 *
 * Two distinct problems this solves:
 *
 *  1. The stripe_webhook handler and the reconciliation paths must flip
 *     pending_payment → paid IDENTICALLY (same guarded update, same
 *     confirmation SMS, same post-charge carrier accept). Extracting
 *     `applyCheckoutSessionPaid` keeps the two from drifting.
 *
 *  2. When a `checkout.session.completed` webhook is missed (Stripe
 *     outage, endpoint unregistered, signature drift) the customer is
 *     charged but the order is stranded at pending_payment forever.
 *     `reconcileOrderPayment` asks Stripe directly whether the order's
 *     Checkout Session was paid and, if so, applies the same paid flip
 *     the webhook would have — making both the resume-payment path
 *     (create_payment_session) and the sweeper safe.
 *
 * Reconciliation audit trail: a reconcile-driven flip writes a
 * payment_events row with kind='stripe_webhook' (it represents a real,
 * Stripe-confirmed payment) but a synthetic
 * `stripe_event_id = 'reconcile_<session_id>'` and
 * `stripe_event_type = 'checkout.session.reconciled'`. This satisfies
 * the existing payment_events_shape_chk (both stripe fields non-null),
 * preserves UNIQUE-based idempotency, and stays queryable
 * (`stripe_event_id like 'reconcile_%'`) without a new enum value /
 * migration. The synthetic id also dedupes a later real webhook
 * redelivery — that arrives with a genuine `evt_...` id, inserts its
 * own row, then no-ops the already-paid order.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { orderConfirmedSms } from '../../../packages/shared/src/payment/index.ts';
import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { acceptCarrierDelivery } from './carrier.ts';
import { dispatchSms } from './sms.ts';
import { retrieveCheckoutSession } from './stripe.ts';

type Client = SupabaseClient<Database>;

export interface ApplyPaidInput {
  orderId: string;
  /** Stripe PaymentIntent id, when known. */
  paymentIntentId: string | null;
  /** Checkout Session id to persist on the order, when known. */
  sessionId: string | null;
}

/**
 * Flip an order pending_payment → paid and run the post-charge side
 * effects (confirmation SMS + carrier accept). Idempotent: the UPDATE
 * is guarded on `status='pending_payment'`, so a row that's already
 * paid (webhook + reconcile race, Stripe retry) flips zero rows and the
 * side effects are skipped. Returns true iff THIS call flipped the row.
 *
 * Side-effect failures (SMS, DoorDash accept) are non-fatal — the
 * customer has paid; an admin reconciles out of band.
 */
export async function applyCheckoutSessionPaid(
  client: Client,
  { orderId, paymentIntentId, sessionId }: ApplyPaidInput,
): Promise<boolean> {
  const { data: updatedRows, error } = await client
    .from('orders')
    .update({
      status: 'paid',
      paid_at: new Date().toISOString(),
      stripe_payment_intent_id: paymentIntentId,
      stripe_checkout_session_id: sessionId,
    })
    .eq('id', orderId)
    // Guard against re-applying if the order is already past pending_payment.
    .eq('status', 'pending_payment')
    .select('id')
    .maybeSingle();
  if (error) throw error;

  // updatedRows is null when zero rows matched (order already paid or
  // further along) — skip side effects so retries don't duplicate them.
  if (!updatedRows) return false;

  // Single fetch shared by both side-effect blocks below — pulls
  // everything we need for the confirmation SMS AND the carrier accept
  // (markup_bps + carrier_tip_cents).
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
      const items = (orderRow.order_items as { is_alcohol: boolean }[] | null) ?? [];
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
      console.error('[payment-reconcile] order_confirmed SMS failed (non-fatal)', smsErr);
    }
  }

  // --- Carrier accept (post-charge, per #325) ---
  // DoorDash accept fires only after the customer has actually paid, so
  // committing to a Dasher no longer risks eating a cancel fee on an
  // abandoned cart. If the 5-min DoorDash quote expired in the gap,
  // acceptCarrierDelivery re-quotes with a fresh external_delivery_id
  // and retries once (#320 + #321). Accept failure is non-fatal.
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
    } catch (acceptErr) {
      console.error(
        '[payment-reconcile] carrier accept failed (non-fatal — customer paid, admin must reconcile)',
        acceptErr,
      );
    }
  }

  return true;
}

export type ReconcileOutcome =
  | 'reconciled' // Stripe says paid; order is now (or already was) paid
  | 'unpaid' // Stripe says not paid — safe to re-charge or cancel
  | 'no_session'; // no Checkout Session id on the order — nothing to reconcile against

export interface ReconcileOrderInput {
  id: string;
  restaurant_id: string;
  stripe_checkout_session_id: string | null;
}

/**
 * Ask Stripe whether the order's Checkout Session was actually paid and,
 * if so, apply the same paid flip the webhook would have. Used by the
 * resume-payment path (create_payment_session — don't double-charge a
 * charged-but-stuck order) and the sweeper (don't cancel a paid order).
 *
 * Returns 'reconciled' whenever Stripe reports the session as paid —
 * whether THIS call flipped the row or a racing webhook already did.
 * The audit row + side effects only fire on the flip we win.
 */
export async function reconcileOrderPayment(
  client: Client,
  order: ReconcileOrderInput,
): Promise<ReconcileOutcome> {
  if (!order.stripe_checkout_session_id) return 'no_session';

  const { session } = await retrieveCheckoutSession(order.stripe_checkout_session_id);
  if (session.payment_status !== 'paid') return 'unpaid';

  const flipped = await applyCheckoutSessionPaid(client, {
    orderId: order.id,
    paymentIntentId: session.payment_intent,
    sessionId: order.stripe_checkout_session_id,
  });

  if (flipped) {
    // Audit the reconciliation. Best-effort: the canonical paid state
    // already lives on the order row, so a failed audit insert must not
    // unwind the flip. A UNIQUE collision (a prior reconcile audited the
    // same session) is expected and benign.
    const { error: auditErr } = await client.from('payment_events').insert({
      restaurant_id: order.restaurant_id,
      order_id: order.id,
      kind: 'stripe_webhook',
      stripe_event_id: `reconcile_${order.stripe_checkout_session_id}`,
      stripe_event_type: 'checkout.session.reconciled',
      stripe_payment_intent_id: session.payment_intent,
      amount_cents: session.amount_total,
      raw_payload: { reconciled: true, session } as unknown as Record<string, unknown>,
    });
    if (auditErr && (auditErr as { code?: string }).code !== '23505') {
      console.error('[payment-reconcile] audit insert failed (non-fatal)', auditErr);
    }
  }

  return 'reconciled';
}
