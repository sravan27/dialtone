/**
 * create_payment_session — embedded-mode Stripe Checkout Session
 * allocator for the customer-facing tip-selection page (issue #91).
 *
 * Flow:
 *
 *   1. Customer taps the SMS payment link → admin.dialtone.menu/p/<short_code>
 *   2. Page loads order summary, presents tip presets
 *   3. Customer picks tip + clicks "Continue to Pay"
 *   4. Page POSTs to this function with `{ order_id, tip_cents }`
 *   5. We update orders.tip_cents and total_cents, build a Stripe
 *      Embedded Checkout Session with a Tip line item, persist
 *      stripe_checkout_session_id + stripe_payment_url, and return
 *      `{ client_secret, total_cents, tip_cents }`
 *   6. Page renders <EmbeddedCheckout> with the client_secret (#93)
 *
 * Auth model: PUBLIC (no JWT). The `order_id` is the secret — same
 * trust model as `stripe_webhook` and the `/orders/:id/{paid,cancel}`
 * routes. Anyone with the order_id can drive payment; the order_id
 * leaves our system only inside the SMS we send to the customer's
 * phone, which is treated as the auth medium.
 *
 * Idempotency: the function is safe to re-call with a different
 * tip_cents — it patches the order row and creates a new Stripe
 * session each time. The previous session is orphaned harmlessly
 * (Stripe expires it after 24 hours). This matches the UX of "back
 * button on the page → change tip → continue" without forcing a
 * separate "update_payment_session" endpoint.
 */

import { z } from 'zod';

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

    const client = serviceClient();

    // Fetch the order — need the totals to recompute, restaurant_id
    // for branding metadata, and status to gate.
    const { data: order, error: orderErr } = await client
      .from('orders')
      .select(
        'id, restaurant_id, customer_phone, status, subtotal_cents, tax_cents, delivery_fee_cents, payment_short_code',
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

    // Server-side authoritative total. Mirror the rule in the finalize
    // RPCs: total = subtotal + tax + delivery_fee + tip. Caller-supplied
    // `tip_cents` is the only variable.
    const totalCents =
      order.subtotal_cents +
      order.tax_cents +
      order.delivery_fee_cents +
      tip_cents;

    // Patch the order row before creating the Stripe session so the
    // session line items + DB total stay consistent. If Stripe's call
    // fails after this update, we leave the row with the new
    // tip/total but no session — re-calling the endpoint with the
    // same tip is idempotent and tries again.
    const { error: patchErr } = await client
      .from('orders')
      .update({ tip_cents, total_cents: totalCents })
      .eq('id', order_id)
      .eq('status', 'pending_payment'); // optimistic guard against a webhook racing in
    if (patchErr) throw patchErr;

    // Reconstruct line items from the persisted cart so the customer
    // sees their order itemized in Stripe's confirmation UI. We trust
    // the DB rows over anything the page might send — same single-
    // source-of-truth rule as the finalize RPCs.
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
      return_url: `${publicBaseUrl}/orders/${order_id}/paid?session_id={CHECKOUT_SESSION_ID}`,
    });

    // Persist session id + url so stripe_webhook can correlate the
    // checkout.session.completed event back to the order, and so a
    // page reload can re-mount the same EmbeddedCheckout component
    // without re-creating a session if we add that optimization later.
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
      stripe_mode: checkout.mode,
    });
  } catch (e) {
    return serverError('create_payment_session_failed', e);
  }
});
