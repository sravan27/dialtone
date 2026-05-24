/**
 * create_payment_session — embedded-mode Stripe Checkout Session
 * allocator for the customer-facing tip-selection page (issue #91).
 *
 * Flow:
 *
 *   1. Customer taps the SMS payment link → admin.dialtone.menu/p/<short_code>
 *   2. Page loads order summary, presents tip presets (restaurant + driver)
 *   3. Customer picks tip(s) + clicks "Continue to Pay"
 *   4. Page POSTs to this function with `{ order_id, tip_cents,
 *      carrier_tip_cents? }`
 *   5. We update orders.tip_cents (+ carrier_tip_cents) and total_cents.
 *      For delivery orders with a pending carrier_deliveries 'quote' row,
 *      we also call DoorDash accept here (single Stripe charge with the
 *      driver tip baked in per the Phase 0 amendment — DoorDash locks
 *      the tip at accept; no post-accept update). DoorDash accept fires
 *      BEFORE the Stripe session is created so a payment-side failure
 *      doesn't leave us with a dispatched Dasher and no charge.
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

import { acceptCarrierDelivery } from '../_shared/carrier.ts';
import { optionalEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  notFound,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { createEmbeddedCheckoutSession } from '../_shared/stripe.ts';
import { serviceClient } from '../_shared/supabase.ts';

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
        'id, restaurant_id, customer_phone, fulfillment, status, subtotal_cents, tax_cents, delivery_fee_cents, payment_short_code',
      )
      .eq('id', order_id)
      .maybeSingle();
    if (orderErr) throw orderErr;
    if (!order) return notFound(`Order ${order_id} not found`);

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
      carrier_tip_cents;

    // Patch the order row before creating the Stripe session so the
    // session line items + DB total stay consistent. If Stripe's call
    // fails after this update, we leave the row with the new totals
    // but no session — re-calling the endpoint is idempotent and
    // tries again.
    const { error: patchErr } = await client
      .from('orders')
      .update({
        tip_cents,
        carrier_tip_cents: order.fulfillment === 'delivery' ? carrier_tip_cents : null,
        total_cents: totalCents,
      })
      .eq('id', order_id)
      .eq('status', 'pending_payment'); // optimistic guard against a webhook racing in
    if (patchErr) throw patchErr;

    // Accept the carrier delivery (if one is queued) BEFORE the Stripe
    // session is created. DoorDash locks the tip at accept; we need
    // the customer's driver-tip choice baked in here. Failure of this
    // step before the Stripe charge is preferable to a successful
    // Stripe charge with no Dasher (which would require a refund).
    if (order.fulfillment === 'delivery') {
      const { data: existingCarrier, error: carrierLookupErr } = await client
        .from('carrier_deliveries')
        .select('id, status, external_delivery_id')
        .eq('order_id', order_id)
        .eq('provider', 'doordash')
        .maybeSingle();
      if (carrierLookupErr) throw carrierLookupErr;
      if (existingCarrier) {
        const { data: restaurantRow, error: restaurantErr } = await client
          .from('restaurants')
          .select('carrier_markup_bps')
          .eq('id', order.restaurant_id)
          .single();
        if (restaurantErr) throw restaurantErr;
        if (!restaurantRow) {
          throw new Error(
            `restaurant ${order.restaurant_id} not found for carrier markup lookup`,
          );
        }
        await acceptCarrierDelivery(client, {
          order_id,
          // Re-use the persisted external_delivery_id; helper ignores
          // this when an existing row is found and reuses the row's id.
          external_delivery_id: existingCarrier.external_delivery_id,
          tip_cents: carrier_tip_cents,
          markup_bps: restaurantRow.carrier_markup_bps,
        });
      }
      // If no carrier_deliveries row exists, the customer is paying for
      // a delivery without a dispatched Dasher (e.g. the order was
      // created before PR B page-mount wiring landed, or carrier_quote
      // failed). Stripe still charges; admin can dispatch manually
      // post-payment via the existing admin path.
    }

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
      .select('name, display_name')
      .eq('id', order.restaurant_id)
      .single();
    if (restaurantErr) throw restaurantErr;

    const publicBaseUrl =
      optionalEnv('DIALTONE_PUBLIC_BASE_URL') ?? 'https://admin.dialtone.menu';

    // Stripe substitutes {CHECKOUT_SESSION_ID} server-side at redirect
    // time so we don't need to pass session_id through the URL ourselves.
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
      return_url: `${publicBaseUrl}/orders/${order_id}/paid?session_id={CHECKOUT_SESSION_ID}`,
    });

    // Persist session id + url so stripe_webhook can correlate the
    // checkout.session.completed event back to the order.
    const { error: sessionPatchErr } = await client
      .from('orders')
      .update({
        stripe_checkout_session_id: checkout.session.id,
        stripe_payment_url: checkout.session.url,
      })
      .eq('id', order_id);
    if (sessionPatchErr) throw sessionPatchErr;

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
