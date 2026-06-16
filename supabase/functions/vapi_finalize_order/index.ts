/**
 * vapi_finalize_order — single source of truth for order totals (core
 * rule #3). The agent never computes money; we read the cart persisted
 * on `voice_calls.raw_payload`, compute tax against the location's
 * `tax_rate_bps`, write the order tree atomically via
 * `finalize_voice_order()` SQL, and return the readback text the agent
 * speaks verbatim.
 *
 * #336 — voice delivery support. The agent collects pickup/dine-in/
 * delivery early in the call (persisted via `vapi_get_menu`) and, for
 * delivery, the dropoff address is gathered + readback-confirmed and
 * passed inline at finalize time as `arguments.delivery_address`. The
 * earlier hardcoded pickup-only behavior (issue #147) was removed once
 * Phase 3 DoorDash Drive shipped — the post-payment receipt page
 * (`carrier_quote_for_order`) is the authoritative coverage check, not
 * the voice agent. Carrier fee is NOT included in the totals computed
 * here; it's added at /p/<short_code> when the customer opens the
 * payment link.
 *
 * Payment-funnel delta (issue #90): Stripe Checkout Session creation
 * is deferred to `create_payment_session` (#91), invoked by the
 * customer-facing tip-selection page after the caller picks a tip.
 * Finalize now writes only the order tree and a `payment_short_code`
 * (allocated by the SQL RPC); the SMS body points to
 * `<customer-host>/p/<short_code>` rather than directly to Stripe.
 */

import { z } from 'zod';

import { computeTotals, readbackText } from '../../../packages/shared/src/voice/cart.ts';
import { localDayOfWeek } from '../../../packages/shared/src/voice/hours.ts';
// Fulfillment type no longer imported directly — resolveVoiceFulfillment handles it inline.
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';
import { customerBaseUrlForSlug } from '../_shared/env.ts';
import {
  formatSpokenPickup,
  validateTargetServeTime,
  type OperatingHoursRow,
} from '../_shared/serve-window.ts';

// Loose E.164 check — leading "+", 8-15 digits. We don't try to
// validate carrier or country specifics here; Telnyx will reject a
// truly malformed number when the SMS is sent. The check is purely
// to catch obvious LLM hallucinations (e.g. "555-1212").
const E164 = /^\+\d{8,15}$/;

// #336 — delivery address shape. The four core fields are required when
// fulfillment='delivery'; line2 and instructions are always optional.
// Mirrors the JSONB shape `finalize_voice_order` already pulls keys out
// of (`->>'line1'` etc — migration 0024). Phone-grade STT mangles ZIPs
// and unit numbers regularly, so the prompt requires explicit readback
// confirmation BEFORE invoking finalize; the schema is just the floor.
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
    customer_name: z.string().min(1),
    // vapi_get_menu on the first menu lookup). Either source is fine;
    // resolveVoiceFulfillment below prefers the args value (more
    // recent caller intent) and falls back to state, then 'pickup'.
    fulfillment: z.enum(['pickup', 'dine_in', 'delivery']).optional(),
    delivery_address: DeliveryAddressSchema.optional(),
    sms_phone: z.string().regex(E164).optional(),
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

type VoiceFulfillment = 'pickup' | 'dine_in' | 'delivery';

/** #336 — args take precedence over call state (more recent caller
 *  intent). State value is preserved as a fallback for backward compat
 *  with old call flows where the LLM relies on vapi_get_menu's earlier
 *  fulfillment hint rather than passing it at finalize. Defaults to
 *  'pickup' if neither is set. */
function resolveVoiceFulfillment(
  argsFulfillment: VoiceFulfillment | undefined,
  stateFulfillment: string | null | undefined,
): VoiceFulfillment {
  if (argsFulfillment === 'pickup' || argsFulfillment === 'dine_in' || argsFulfillment === 'delivery') {
    return argsFulfillment;
  }
  if (stateFulfillment === 'dine_in' || stateFulfillment === 'delivery') return stateFulfillment;
  return 'pickup';
}
const ESTIMATED_READY_MINUTES = 20;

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

    // Load location + restaurant tz + today's hours in parallel —
    // location's tax_rate_bps drives the totals computation; restaurant
    // timezone is needed for the target_serve_time valid-window
    // computation below. Restaurant timezone is load-bearing: without
    // it, the spoken bounds in the validation error would land in UTC
    // and the agent would relay the wrong wall-clock time to the caller.
    const [locationRes, restaurantRes, hoursRes] = await Promise.all([
      client
        .from('locations')
        .select('tax_rate_bps')
        .eq('id', state.location_id)
        .single(),
      client
        .from('restaurants')
        .select('timezone')
        .eq('id', state.restaurant_id)
        .single(),
      client
        .from('operating_hours')
        .select('day_of_week, close_time, is_closed')
        .eq('location_id', state.location_id),
    ]);
    if (locationRes.error) throw locationRes.error;
    if (restaurantRes.error) throw restaurantRes.error;
    if (hoursRes.error) throw hoursRes.error;
    const location = locationRes.data;
    const restaurantTz = restaurantRes.data.timezone;
    const nowDate = new Date();
    const todayDow = localDayOfWeek(nowDate, restaurantTz);
    const hoursToday: OperatingHoursRow | null =
      hoursRes.data.find((row) => row.day_of_week === todayDow) ?? null;

    // Validate target_serve_time bounds with concrete recovery hints —
    // include earliest/latest valid times in the error so the agent
    // doesn't have to do temporal arithmetic (badly). Issue #149
    // smoke test: caller asks 1 PM (past), old code returned bare
    // "what time?" and the LLM hallucinated another past time. New
    // code returns "Earliest is 2:25 PM, latest is 9:00 PM" anchors.
    if (args.target_serve_time) {
      const v = validateTargetServeTime(
        args.target_serve_time,
        nowDate,
        hoursToday,
        restaurantTz,
      );
      if (!v.ok) {
        return jsonResponse({
          status: 'validation_error',
          error: v.error,
          message: v.message,
          ...(v.window ?? {}),
        });
      }
    }

    const fulfillment = resolveVoiceFulfillment(args.fulfillment, state.fulfillment);

    // #336 — delivery requires the dropoff address inline. Surfacing
    // this as `validation_error` rather than a generic 400 lets the
    // prompt's recovery handler ask the caller for the missing fields
    // of truth (out-of-radius surfaces there with a fall-back-to-
    // pickup option).
    if (fulfillment === 'delivery' && !args.delivery_address) {
      return jsonResponse({
        status: 'validation_error',
        error: 'delivery_address_required',
        message:
          'Please provide your delivery address, including your house or apartment number, street and zipcode.',
      });
    }

    const totals = computeTotals(
      state.cart,
      fulfillment,
      location.tax_rate_bps,
      0,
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
      p_fulfillment: fulfillment,
      p_customer_name: args.customer_name,
      p_subtotal_cents: totals.subtotal_cents,
      p_tax_cents: totals.tax_cents,
      p_delivery_fee_cents: totals.delivery_fee_cents,
      p_total_cents: totals.total_cents,
      p_discount_type: totals.discount_type,
      p_discount_bps: totals.discount_bps,
      p_discount_cents: totals.discount_cents,
      p_discount_note: totals.discount_note,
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

    // #154 — order-level notes pass-through. The agent calls
    // `set_order_notes` for whole-party constraints (allergies,
    // "all to-go") and we persist the value on the call state; here
    // we copy it onto `orders.notes` so the kitchen card banner
    // (#150) and admin OrderDetailPanel pick it up. Follow-up UPDATE
    // for the same reason as target_serve_time above (avoids widening
    // the SQL signature). Non-fatal on error because a throw here
    // would race the original RPC commit — Vapi would retry the tool
    // call and `finalize_voice_order` would create a duplicate order.
    // The console.error makes silent regressions visible in the
    // function logs (allergy-loss is a safety concern; we want a
    // loud paper trail even on non-fatal failure).
    if (state.order_notes && state.order_notes.trim() !== '') {
      const { error: notesErr } = await client
        .from('orders')
        .update({ notes: state.order_notes.trim() })
        .eq('id', orderId as string);
      if (notesErr) {
        console.error('[vapi_finalize_order] order_notes update failed (non-fatal)', notesErr);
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

    const { data: restaurantRow } = await client
      .from('restaurants')
      .select('slug')
      .eq('id', state.restaurant_id)
      .single();

    // SMS link points at the branded per-restaurant host
    // <slug>.pay.dialtone.menu/p/<code> (#395). The page itself is the
    // admin app's public /p route, served on the pay subdomain too.
    const publicBaseUrl = customerBaseUrlForSlug(restaurantRow?.slug);
    const paymentLinkUrl = `${publicBaseUrl}/p/${orderRow.payment_short_code}`;

    // Pre-format the spoken target_serve_time once — used by both
    // the readback (so the caller hears immediate acknowledgment of
    // the time during cart confirmation) and the wait-time text
    // (after SMS consent). Without including it in the readback the
    // caller hears "for pickup, total comes to $7. Sound good?" with
    // no audible signal that 8 PM was registered — bit live during
    // #175 staging smoke ("the agent isn't acknowledging the
    // pickup time"). Day-aware formatter so cross-day pre-orders
    // read as "1:00 PM tomorrow" / "1:00 PM on Wednesday" — ambiguous
    // "1:00 PM" alone bit again ("agent should state 1 PM tomorrow").
    const targetSpoken = args.target_serve_time
      ? formatSpokenPickup(new Date(args.target_serve_time), nowDate, restaurantTz)
      : undefined;

    const readback = readbackText(state.cart, fulfillment, totals, targetSpoken);
    // The readback (order + total) is spoken before payment-consent;
    // the wait-time line is reserved for AFTER the caller agrees to
    // receive the SMS payment link. Splitting these two into separate
    // fields lets the prompt pace them across discrete turns instead
    // of dumping everything into one pre-payment monologue.
    //
    // Scheduled orders get a clock-time line ("ready by 8:00 PM")
    // instead of the ASAP "in 20 minutes" copy — the latter is
    // wrong by construction once a target_serve_time is set, and
    // bit during #149 staging smoke (caller pre-ordered for 8 PM,
    // agent still said "ready in 20 minutes").
    let waitTimeText: string;
    let waitMinutesForResponse: number;
    if (args.target_serve_time && targetSpoken) {
      const targetDate = new Date(args.target_serve_time);
      waitTimeText = `Your order will be ready by ${targetSpoken}.`;
      waitMinutesForResponse = Math.max(
        0,
        Math.round((targetDate.getTime() - nowDate.getTime()) / 60_000),
      );
    } else {
      waitMinutesForResponse = ESTIMATED_READY_MINUTES;
      waitTimeText = `Should be ready in about ${waitMinutesForResponse} minutes.`;
    }

    return jsonResponse({
      status: 'ok',
      order_id: orderId,
      readback_text: readback,
      wait_time_text: waitTimeText,
      estimated_ready_minutes: waitMinutesForResponse,
      payment_link_url: paymentLinkUrl,
      payment_short_code: orderRow.payment_short_code,
      totals,
    });
  } catch (e) {
    return serverError('finalize_order_failed', e);
  }
});
