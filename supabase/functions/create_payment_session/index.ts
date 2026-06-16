/**
 * create_payment_session — embedded-mode Stripe Checkout Session
 * allocator for the customer-facing tip-selection page (issue #91).
 *
 * Flow:
 *
 *   1. Customer taps the SMS payment link → <customer-host>/p/<short_code>
 *   2. Page loads order summary, presents tip presets (restaurant + driver)
 *   3. Customer picks tip(s) + clicks "Continue to Pay"
 *   4. Page POSTs to this function with `{ order_id, tip_cents,
 *      carrier_tip_cents? }`
 *   5. We update orders.tip_cents (+ carrier_tip_cents) and total_cents.
 *      DoorDash accept does NOT fire here — it was moved to the
 *      stripe_webhook handler (post-charge) per #325/#326 so an
 *      abandoned Stripe checkout never commits (and bills) a Dasher.
 *      Before re-charging, we also reconcile against Stripe (#364): a
 *      prior attempt may have been paid with the webhook missed, leaving
 *      the order stuck at pending_payment — we flip it to paid instead
 *      of creating a second charge.
 *   6. We build a Stripe Embedded Checkout Session with separate
 *      Restaurant Tip / Driver Tip line items, persist
 *      stripe_checkout_session_id + stripe_payment_url, and return
 *      `{ client_secret, total_cents, tip_cents, carrier_tip_cents }`
 *   7. Page renders <EmbeddedCheckout> with the client_secret (#93)
 *
 * Auth model: PUBLIC (no JWT). The `order_id` is the secret — same
 * trust model as `stripe_webhook` and the `/orders/:id/{paid,cancel}`
 * routes.
 *
 * Idempotency: safe to re-call with different tip amounts — patches
 * the row + creates a new Stripe session each time. The carrier accept
 * step is itself idempotent (see `acceptCarrierDelivery`).
 */

import { z } from 'zod';

import { customerBaseUrlForSlug } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  notFound,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { reconcileOrderPayment } from '../_shared/payment-reconcile.ts';
import { createAmountOffCoupon, createEmbeddedCheckoutSession } from '../_shared/stripe.ts';
import { serviceClient } from '../_shared/supabase.ts';

/**
 * Build the response for when an order flips out of pending_payment
 * under us — a webhook (paid) or sweeper (cancelled/failed) racing in
 * between our initial read and a guarded write. Our DB status is
 * authoritative here, so re-read it and report already_paid for any
 * paid-ish state or a 409 conflict otherwise. Critically, we return
 * this INSTEAD of minting/returning a checkout session, so a concurrent
 * paid can never hand the customer a fresh client_secret to pay again.
 */
async function orderFlippedResponse(
  client: ReturnType<typeof serviceClient>,
  orderId: string,
) {
  const { data: cur } = await client
    .from('orders')
    .select('status')
    .eq('id', orderId)
    .maybeSingle();
  const status = cur?.status ?? 'unknown';
  const paidish =
    status === 'paid' ||
    status === 'preparing' ||
    status === 'ready' ||
    status === 'completed';
  if (paidish) {
    return jsonResponse({ status: 'already_paid', order_id: orderId });
  }
  return jsonResponse(
    {
      status: 'conflict',
      code: 'order_not_pending_payment',
      message: `Order is in status '${status}', not pending_payment`,
    },
    409,
  );
}

const RequestSchema = z.object({
  order_id: z.string().uuid(),
  tip_cents: z.number().int().min(0),
  /**
   * Driver tip for carrier-fulfilled deliveries. Optional + defaults to
   * 0 — backwards-compatible with the pre-PR-B page that only sent
   * `tip_cents`. The frontend (PR B.2) is what introduces the
   * customer-facing driver-tip picker that populates this.
   */
  carrier_tip_cents: z.number().int().min(0).optional(),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) {
      return badRequest('Invalid payload', parsed.error.flatten());
    }
    const { order_id, tip_cents } = parsed.data;
    const carrier_tip_cents = parsed.data.carrier_tip_cents ?? 0;

    const client = serviceClient();

    // Fetch the order — need the totals to recompute, restaurant_id
    // for branding metadata + markup, and status to gate.
    const { data: order, error: orderErr } = await client
      .from('orders')
      .select(
        'id, restaurant_id, customer_phone, fulfillment, status, subtotal_cents, discount_cents, tax_cents, delivery_fee_cents, payment_short_code, stripe_checkout_session_id',
      )
      .eq('id', order_id)
      .maybeSingle();
    if (orderErr) throw orderErr;
    if (!order) return notFound(`Order ${order_id} not found`);

    // Reconcile before re-charging (#364). A prior attempt may have
    // created a Checkout Session the customer actually paid, with the
    // confirming webhook missed (Stripe outage / unregistered endpoint).
    // The order is still pending_payment locally, so creating a fresh
    // session here would DOUBLE-CHARGE. Ask Stripe whether the existing
    // session was paid; if so, flip to paid and tell the page the order
    // is already settled instead of charging again.
    if (order.status === 'pending_payment' && order.stripe_checkout_session_id) {
      const outcome = await reconcileOrderPayment(client, {
        id: order.id,
        restaurant_id: order.restaurant_id,
        stripe_checkout_session_id: order.stripe_checkout_session_id,
      });
      if (outcome === 'reconciled') {
        return jsonResponse({ status: 'already_paid', order_id: order.id });
      }
    }

    if (order.status !== 'pending_payment') {
      return jsonResponse(
        {
          status: 'conflict',
          code: 'order_not_pending_payment',
          message: `Order is in status '${order.status}', not pending_payment`,
        },
        409,
      );
    }

    if (order.fulfillment !== 'delivery' && carrier_tip_cents > 0) {
      // Non-delivery orders have no driver to tip. Surface as a clean
      // validation error rather than silently dropping the value.
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'carrier_tip_not_applicable',
          message: 'Driver tip only applies to delivery orders.',
        },
        422,
      );
    }

    // Server-side authoritative total = subtotal + tax + delivery_fee
    // + restaurant tip + driver tip. Caller-supplied tip fields are
    // the only variables.
    const totalCents =
      order.subtotal_cents +
      order.tax_cents +
      order.delivery_fee_cents +
      tip_cents +
      carrier_tip_cents -
      (order.discount_cents ?? 0);

    // Patch the order row before creating the Stripe session so the
    // session line items + DB total stay consistent. If Stripe's call
    // fails after this update, we leave the row with the new totals
    // but no session — re-calling the endpoint is idempotent and
    // tries again.
    const { data: patched, error: patchErr } = await client
      .from('orders')
      .update({
        tip_cents,
        carrier_tip_cents: order.fulfillment === 'delivery' ? carrier_tip_cents : null,
        total_cents: totalCents,
      })
      .eq('id', order_id)
      .eq('status', 'pending_payment') // optimistic guard against a webhook racing in
      .select('id')
      .maybeSingle();
    if (patchErr) throw patchErr;
    if (!patched) {
      // The guarded patch matched zero rows: the order flipped out of
      // pending_payment between the read above and now. Do NOT create a
      // session for a possibly-paid order — report its real state.
      return await orderFlippedResponse(client, order_id);
    }

    // Note: DoorDash accept does NOT fire here. It fires from
    // stripe_webhook on `checkout.session.completed` (post-charge),
    // per the Phase 0 amendment + #325. Accepting pre-charge meant
    // every abandoned Stripe checkout left the restaurant on the hook
    // for a DoorDash cancellation fee — we now defer the commitment
    // until after the customer actually pays. Quote-expiry retry
    // (the only path that requires re-quoting) still runs from inside
    // acceptCarrierDelivery — just invoked from the webhook handler now.

    // Reconstruct line items from the persisted cart so the customer
    // sees their order itemized in Stripe's confirmation UI.
    const { data: itemRows, error: itemErr } = await client
      .from('order_items')
      .select('name, quantity, line_total_cents, sort_order')
      .eq('order_id', order_id)
      .order('sort_order');
    if (itemErr) throw itemErr;
    if (!itemRows || itemRows.length === 0) {
      throw new Error(`Order ${order_id} has no order_items rows`);
    }

    const stripeItems = itemRows.map((row) => ({
      name: row.name,
      quantity: row.quantity,
      // line_total = unit_amount * quantity in our cart math; the
      // division is mathematically integer. Math.round guards against
      // IEEE-754 drift — Stripe rejects fractional cents.
      unit_amount_cents: Math.round(row.line_total_cents / row.quantity),
    }));

    const { data: restaurant, error: restaurantErr } = await client
      .from('restaurants')
      .select('name, display_name, slug')
      .eq('id', order.restaurant_id)
      .single();
    if (restaurantErr) throw restaurantErr;

    // Keep the Stripe return URL on the branded per-restaurant host so the
    // customer stays on <slug>.pay.dialtone.menu through the redirect (#395).
    const publicBaseUrl = customerBaseUrlForSlug(restaurant?.slug);

    // Stripe substitutes {CHECKOUT_SESSION_ID} server-side at redirect
    // time so we don't need to pass session_id through the URL ourselves.
    const coupon =
      (order.discount_cents ?? 0) > 0
        ? await createAmountOffCoupon({
            orderId: order_id,
            restaurantId: order.restaurant_id,
            amountCents: order.discount_cents ?? 0,
          })
        : null;
    if (coupon && coupon.amountOff !== order.discount_cents) {
      throw new Error(
        `Stripe coupon amount ${coupon.amountOff} did not match order discount ${order.discount_cents}`,
      );
    }

    const checkout = await createEmbeddedCheckoutSession({
      restaurant_id: order.restaurant_id,
      restaurant_name: restaurant?.display_name ?? restaurant?.name ?? 'your order',
      order_id: order_id,
      customer_phone: order.customer_phone ?? undefined,
      items: stripeItems,
      tax_cents: order.tax_cents,
      delivery_fee_cents: order.delivery_fee_cents,
      tip_cents,
      carrier_tip_cents: carrier_tip_cents > 0 ? carrier_tip_cents : undefined,
      discount_cents: (order.discount_cents ?? 0) > 0 ? order.discount_cents : undefined,
      discount_coupon_id: coupon?.couponId,
      return_url: `${publicBaseUrl}/orders/${order_id}/paid?session_id={CHECKOUT_SESSION_ID}`,
    });
    if (checkout.request_total_cents !== totalCents) {
      throw new Error(
        `Stripe checkout request total ${checkout.request_total_cents} did not match order total ${totalCents}`,
      );
    }
    if (checkout.mode === 'live' && typeof checkout.session.amount_total === 'number' && checkout.session.amount_total !== totalCents) {
      throw new Error(
        `Stripe checkout session amount_total ${checkout.session.amount_total} did not match order total ${totalCents}`,
      );
    }

    // Persist session id + url so stripe_webhook can correlate the
    // checkout.session.completed event back to the order. Still guarded
    // on status: if the order flipped to paid between the totals patch
    // and now, we must not attach this session or return its
    // client_secret (the just-created Stripe session is then an orphan,
    // harmless unless mounted).
    const { data: sessionPatched, error: sessionPatchErr } = await client
      .from('orders')
      .update({
        stripe_checkout_session_id: checkout.session.id,
        stripe_payment_url: checkout.session.url,
      })
      .eq('id', order_id)
      .eq('status', 'pending_payment')
      .select('id')
      .maybeSingle();
    if (sessionPatchErr) throw sessionPatchErr;
    if (!sessionPatched) {
      return await orderFlippedResponse(client, order_id);
    }

    return jsonResponse({
      status: 'ok',
      client_secret: checkout.session.client_secret,
      total_cents: totalCents,
      tip_cents,
      carrier_tip_cents,
      stripe_mode: checkout.mode,
    });
  } catch (e) {
    return serverError('create_payment_session_failed', e);
  }
});
