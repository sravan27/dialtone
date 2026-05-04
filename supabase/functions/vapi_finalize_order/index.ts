/**
 * vapi_finalize_order — single source of truth for order totals (core
 * rule #3). The agent never computes money; we read the cart persisted
 * on `voice_calls.raw_payload`, compute tax + delivery against the
 * location's `tax_rate_bps` and `delivery_fee_cents`, write the order
 * tree atomically via `finalize_voice_order()` SQL, create a Stripe
 * Checkout Session for payment, and return the readback text the
 * agent speaks verbatim.
 *
 * M7 delta vs M6: the payment link is now a real Stripe Checkout
 * Session URL (or a deterministic mock when STRIPE_SECRET_KEY is
 * unset — see `_shared/stripe.ts` for the mock-mode rules). The
 * `stripe_checkout_session_id` is persisted on the orders row so the
 * webhook handler can correlate `checkout.session.completed` back to
 * the order.
 */

import { z } from 'zod';

import { computeTotals, readbackText } from '../../../packages/shared/src/voice/cart.ts';
import type { Fulfillment } from '../../../packages/shared/src/voice/types.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';
import { createCheckoutSession } from '../_shared/stripe.ts';
import { optionalEnv } from '../_shared/env.ts';

const DeliveryAddressSchema = z.object({
  line1: z.string().min(1),
  line2: z.string().optional(),
  city: z.string().min(1),
  state: z.string().min(1),
  postal_code: z.string().min(1),
  instructions: z.string().optional(),
});

// Loose E.164 check — leading "+", 8-15 digits. We don't try to
// validate carrier or country specifics here; Telnyx will reject a
// truly malformed number when the SMS is sent. The check is purely
// to catch obvious LLM hallucinations (e.g. "555-1212").
const E164 = /^\+\d{8,15}$/;

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    fulfillment: z.enum(['pickup', 'delivery']),
    customer_name: z.string().min(1),
    sms_phone: z.string().regex(E164).optional(),
    delivery_address: DeliveryAddressSchema.optional(),
  }),
});

/** Simple pickup-time heuristic; refined when kitchen ack lands. */
function estimatedReadyMinutes(fulfillment: Fulfillment): number {
  return fulfillment === 'delivery' ? 45 : 20;
}

/**
 * Human-readable line name for a cart item with modifiers. The Stripe
 * Checkout page renders this verbatim, so it's worth making it scannable.
 */
function formatLineName(item: { name: string; modifiers: Array<{ option_name: string }> }): string {
  const mods = item.modifiers
    .map((m) => m.option_name)
    .filter((n) => n.toLowerCase() !== 'none');
  if (mods.length === 0) return item.name;
  return `${item.name} (${mods.join(', ')})`;
}

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id, arguments: args } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    if (state.cart.items.length === 0) {
      return jsonResponse({
        status: 'validation_error',
        error: 'empty_cart',
        message: "We haven't added anything yet — what would you like to order?",
      });
    }

    if (args.fulfillment === 'delivery' && !args.delivery_address) {
      return jsonResponse({
        status: 'validation_error',
        error: 'delivery_address_required',
        message: "I need the delivery address to finish up — what's the street address?",
      });
    }

    const { data: location, error: locErr } = await client
      .from('locations')
      .select('tax_rate_bps, delivery_fee_cents, delivery_enabled')
      .eq('id', state.location_id)
      .single();
    if (locErr) throw locErr;

    if (args.fulfillment === 'delivery' && !location.delivery_enabled) {
      return jsonResponse({
        status: 'validation_error',
        error: 'delivery_disabled',
        message: "We don't offer delivery right now — can I set this up as a pickup instead?",
      });
    }

    const totals = computeTotals(
      state.cart,
      args.fulfillment,
      location.tax_rate_bps,
      location.delivery_fee_cents,
    );

    const itemsPayload = state.cart.items.map((i, idx) => ({
      menu_item_id: i.menu_item_id,
      name: i.name,
      base_price_cents: i.base_price_cents,
      quantity: i.quantity,
      line_total_cents: i.line_total_cents,
      notes: i.notes ?? '',
      sort_order: idx,
      modifiers: i.modifiers,
    }));

    // Persist the SMS-phone override on raw_payload so vapi_call_end
    // can read it when dispatching the payment-link SMS. We do this
    // BEFORE the SQL finalize so that even if order creation fails,
    // a retry preserves the override.
    if (args.sms_phone && args.sms_phone !== state.caller_phone) {
      const { error: overrideErr } = await client
        .from('voice_calls')
        .update({
          raw_payload: {
            ...(state as unknown as Record<string, unknown>),
            sms_phone_override: args.sms_phone,
          },
        })
        .eq('vapi_call_id', call_id);
      // Throw on failure rather than swallow: a silently-dropped
      // override would send the SMS to the auto-detected caller ID
      // instead of the number the caller explicitly corrected to,
      // and we'd have no log trail for the regression.
      if (overrideErr) throw overrideErr;
    }

    const { data: orderId, error: rpcErr } = await client.rpc('finalize_voice_order', {
      p_vapi_call_id: call_id,
      p_fulfillment: args.fulfillment,
      p_customer_name: args.customer_name,
      p_subtotal_cents: totals.subtotal_cents,
      p_tax_cents: totals.tax_cents,
      p_delivery_fee_cents: totals.delivery_fee_cents,
      p_total_cents: totals.total_cents,
      p_delivery_address: args.delivery_address ?? {},
      p_items: itemsPayload,
    });
    if (rpcErr) throw rpcErr;
    if (!orderId) throw new Error('finalize_voice_order returned no order_id');

    // Stripe Checkout Session creation. In mock mode the URL is a
    // deterministic placeholder; in live mode it's the real hosted URL.
    const { data: restaurant } = await client
      .from('restaurants')
      .select('name')
      .eq('id', state.restaurant_id)
      .single();

    // See comment in admin_create_manual_order — landing pages live in
    // the admin app at admin.dialtone.menu, NOT the marketing site.
    const publicBaseUrl =
      optionalEnv('DIALTONE_PUBLIC_BASE_URL') ?? 'https://admin.dialtone.menu';

    const checkout = await createCheckoutSession({
      restaurant_id: state.restaurant_id,
      restaurant_name: restaurant?.name ?? 'your order',
      order_id: orderId as string,
      customer_phone: args.sms_phone ?? state.caller_phone,
      items: state.cart.items.map((i) => ({
        name: formatLineName(i),
        quantity: i.quantity,
        // `line_total_cents = unit * quantity` in our cart math, so the
        // division is mathematically an integer. Math.round guards
        // against IEEE-754 drift — Stripe rejects fractional cents.
        unit_amount_cents: Math.round(i.line_total_cents / i.quantity),
      })),
      tax_cents: totals.tax_cents,
      delivery_fee_cents: totals.delivery_fee_cents,
      success_url: `${publicBaseUrl}/orders/${orderId}/paid`,
      cancel_url: `${publicBaseUrl}/orders/${orderId}/cancel`,
    });

    // Persist the session id + URL so the webhook can correlate and
    // the post-call SMS can be sent without a second Stripe round-trip.
    const { error: patchErr } = await client
      .from('orders')
      .update({
        stripe_checkout_session_id: checkout.session.id,
        stripe_payment_url: checkout.session.url,
      })
      .eq('id', orderId as string);
    if (patchErr) throw patchErr;

    const readback = readbackText(state.cart, args.fulfillment, totals);
    const waitMinutes = estimatedReadyMinutes(args.fulfillment);
    // The readback (order + total) is spoken before payment-consent;
    // the wait-time line is reserved for AFTER the caller agrees to
    // receive the SMS payment link. Splitting these two into separate
    // fields lets the prompt pace them across discrete turns instead
    // of dumping everything into one pre-payment monologue.
    const waitTimeText = `Should be ready in about ${waitMinutes} minutes.`;

    return jsonResponse({
      status: 'ok',
      order_id: orderId,
      readback_text: readback,
      wait_time_text: waitTimeText,
      estimated_ready_minutes: waitMinutes,
      payment_link_url: checkout.session.url,
      stripe_checkout_session_id: checkout.session.id,
      stripe_mode: checkout.mode,
      totals,
    });
  } catch (e) {
    return serverError('finalize_order_failed', e);
  }
});
