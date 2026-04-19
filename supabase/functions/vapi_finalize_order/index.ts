/**
 * vapi_finalize_order — single source of truth for order totals (core
 * rule #3). The agent never computes money; we read the cart persisted
 * on `voice_calls.raw_payload`, compute tax + delivery against the
 * location's `tax_rate_bps` and `delivery_fee_cents`, write the order
 * tree atomically via `finalize_voice_order()` SQL, and return the
 * readback text the agent speaks verbatim.
 *
 * Stripe payment-link creation is a stub in M6 — the real Stripe wiring
 * lands in M7. `stripe_payment_link_id` stays null until then. The
 * returned `payment_link_url` uses a deterministic placeholder shape
 * that M6 integration tests assert against.
 */

import { z } from 'zod';

import { computeTotals, readbackText } from '../../../packages/shared/src/voice/cart.ts';
import type { Fulfillment } from '../../../packages/shared/src/voice/types.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';

const DeliveryAddressSchema = z.object({
  line1: z.string().min(1),
  line2: z.string().optional(),
  city: z.string().min(1),
  state: z.string().min(1),
  postal_code: z.string().min(1),
  instructions: z.string().optional(),
});

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    fulfillment: z.enum(['pickup', 'delivery']),
    customer_name: z.string().min(1),
    delivery_address: DeliveryAddressSchema.optional(),
  }),
});

/** Deterministic M6 placeholder — M7 swaps this for a real Stripe payment link. */
function placeholderPaymentLink(orderId: string): string {
  return `https://buy.stripe.test/pending/${orderId}`;
}

/** Simple pickup-time heuristic; refined when kitchen ack lands. */
function estimatedReadyMinutes(fulfillment: Fulfillment): number {
  return fulfillment === 'delivery' ? 45 : 20;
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

    const readback = readbackText(state.cart, args.fulfillment, totals);
    const waitMinutes = estimatedReadyMinutes(args.fulfillment);
    const readbackWithWait = `${readback} Should be ready in about ${waitMinutes} minutes.`;

    return jsonResponse({
      status: 'ok',
      order_id: orderId,
      readback_text: readbackWithWait,
      estimated_ready_minutes: waitMinutes,
      // M6: deterministic placeholder; M7 replaces with real Stripe URL.
      payment_link_url: placeholderPaymentLink(orderId as string),
      totals,
    });
  } catch (e) {
    return serverError('finalize_order_failed', e);
  }
});
