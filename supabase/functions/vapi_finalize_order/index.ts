/**
 * vapi_finalize_order — single source of truth for order totals (core
 * rule #3). The agent never computes money; we read the cart persisted
 * on `voice_calls.raw_payload`, compute tax + delivery against the
 * location's `tax_rate_bps` and `delivery_fee_cents`, write the order
 * tree atomically via `finalize_voice_order()` SQL, and return the
 * readback text the agent speaks verbatim.
 *
 * Payment-funnel delta (issue #90): Stripe Checkout Session creation
 * is deferred to `create_payment_session` (#91), invoked by the
 * customer-facing tip-selection page after the caller picks a tip.
 * Finalize now writes only the order tree and a `payment_short_code`
 * (allocated by the SQL RPC); the SMS body points to
 * `admin.dialtone.menu/p/<short_code>` rather than directly to Stripe.
 */

import { z } from 'zod';

import { computeTotals, readbackText } from '../../../packages/shared/src/voice/cart.ts';
import type { Fulfillment } from '../../../packages/shared/src/voice/types.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';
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
    // #149 — optional pre-order metadata. The agent passes
    // target_serve_time when the caller mentions a specific time
    // ("have it ready for 7pm" / "I have a reservation at 8");
    // table_number when the caller volunteers it on the call. Both
    // are stored on `orders` and surfaced on the kitchen card.
    //
    // `{ offset: true }` is load-bearing: the prompt instructs the
    // LLM to pass ISO 8601 with the restaurant's timezone offset
    // (e.g. `2026-05-14T20:00:00-05:00`). Default `z.string().datetime()`
    // only accepts Z-terminated UTC, so an offset-form string would
    // silently fail schema parse and hit the generic 400 instead of
    // the user-friendly `target_serve_time_invalid` branch below —
    // the scheduled time would be dropped without explanation.
    target_serve_time: z.string().datetime({ offset: true }).optional(),
    table_number: z.string().min(1).max(40).optional(),
  }),
});

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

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

    // Validate target_serve_time bounds — defensive guard against an
    // LLM hallucinating a past timestamp or one absurdly far in the
    // future. Issue #149: must be > now() and < now() + 14 days.
    if (args.target_serve_time) {
      const t = Date.parse(args.target_serve_time);
      const now = Date.now();
      if (Number.isNaN(t)) {
        return jsonResponse({
          status: 'validation_error',
          error: 'target_serve_time_invalid',
          message: "I couldn't read that time — could you say it again?",
        });
      }
      if (t <= now) {
        return jsonResponse({
          status: 'validation_error',
          error: 'target_serve_time_in_past',
          message: "That time has already passed — what time would you like instead?",
        });
      }
      if (t > now + FOURTEEN_DAYS_MS) {
        return jsonResponse({
          status: 'validation_error',
          error: 'target_serve_time_too_far',
          message: "That's a bit too far out — we can only schedule up to two weeks ahead.",
        });
      }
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
      is_alcohol: i.is_alcohol,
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

    // Persist the optional dine-in metadata after the RPC creates the
    // row. Done as a follow-up UPDATE rather than threading two more
    // params through finalize_voice_order — these are non-financial
    // metadata and don't need atomicity with the order tree creation.
    // Failure here is non-fatal: the order is already created and
    // payable, the caller just won't see the scheduled-time / table
    // metadata until staff sets it manually. Logged so we can spot
    // recurring failures.
    if (args.target_serve_time || args.table_number) {
      const metadataUpdate: { target_serve_time?: string; table_number?: string } = {};
      if (args.target_serve_time) metadataUpdate.target_serve_time = args.target_serve_time;
      if (args.table_number) metadataUpdate.table_number = args.table_number;
      const { error: metaErr } = await client
        .from('orders')
        .update(metadataUpdate)
        .eq('id', orderId as string);
      if (metaErr) {
        console.error('[vapi_finalize_order] metadata update failed (non-fatal)', metaErr);
      }
    }

    // Read back the short code the SQL allocator wrote on the order so
    // the SMS body can point at our tip-selection page instead of a
    // raw Stripe URL. Stripe session creation is deferred to
    // `create_payment_session` (#91), invoked when the caller picks a
    // tip on /p/<code>.
    const { data: orderRow, error: orderErr } = await client
      .from('orders')
      .select('payment_short_code')
      .eq('id', orderId as string)
      .single();
    if (orderErr) throw orderErr;
    if (!orderRow?.payment_short_code) {
      throw new Error('finalize_voice_order did not allocate a payment_short_code');
    }

    // See comment in admin_create_manual_order — landing pages live in
    // the admin app at admin.dialtone.menu, NOT the marketing site.
    const publicBaseUrl =
      optionalEnv('DIALTONE_PUBLIC_BASE_URL') ?? 'https://admin.dialtone.menu';
    const paymentLinkUrl = `${publicBaseUrl}/p/${orderRow.payment_short_code}`;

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
      payment_link_url: paymentLinkUrl,
      payment_short_code: orderRow.payment_short_code,
      totals,
    });
  } catch (e) {
    return serverError('finalize_order_failed', e);
  }
});
