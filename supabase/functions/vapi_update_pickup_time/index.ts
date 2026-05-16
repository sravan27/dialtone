/**
 * vapi_update_pickup_time — caller-correctable pickup time on a
 * scheduled order AFTER finalize_order has run.
 *
 * Why this exists: when the caller hears the readback ("for pickup
 * at 1:00 PM tomorrow") and corrects it ("no, today" / "actually
 * make that 2 PM"), the order is already created with the original
 * time. Without this tool the agent has no way to update — would
 * have to leave a wrong time on the order or cancel and re-finalize
 * (which would reallocate a payment_short_code and break the SMS
 * flow that's already been narrated).
 *
 * Contract:
 *   - Looks up the existing order via voice_calls.order_id (set by
 *     finalize_voice_order at creation time).
 *   - Re-validates the new target_serve_time using the same shared
 *     serve-window helper as finalize — same error codes + speakable
 *     copy, no drift.
 *   - On success, UPDATEs orders.target_serve_time and returns the
 *     fresh readback fragment + wait_time_text so the agent can
 *     reconfirm with the new value.
 *
 * Refusals:
 *   - call_id has no order linked yet → 404 (caller must call
 *     finalize_order first; agent shouldn't reach this state).
 *   - new target_serve_time outside bounds → validation_error with
 *     the same shape finalize_order returns.
 */

import { z } from 'zod';

import { localDayOfWeek } from '../../../packages/shared/src/voice/hours.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';
import {
  formatSpokenPickup,
  validateTargetServeTime,
  type OperatingHoursRow,
} from '../_shared/serve-window.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    target_serve_time: z.string().datetime({ offset: true }),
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

    // Find the order this call created. voice_calls.order_id is set
    // by finalize_voice_order — null means finalize hasn't run yet.
    const { data: callRow, error: callErr } = await client
      .from('voice_calls')
      .select('order_id')
      .eq('vapi_call_id', call_id)
      .maybeSingle();
    if (callErr) throw callErr;
    if (!callRow?.order_id) {
      return jsonResponse({
        status: 'validation_error',
        error: 'no_order_yet',
        message: "There's no finalized order to update — let's go through the order first.",
      });
    }
    const orderId = callRow.order_id;

    // Restaurant tz + today's hours for the same validation flow as
    // finalize. Parallelized to keep the agent-perceived latency low.
    const [restaurantRes, hoursRes] = await Promise.all([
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
    if (restaurantRes.error) throw restaurantRes.error;
    if (hoursRes.error) throw hoursRes.error;
    const restaurantTz = restaurantRes.data.timezone;
    const nowDate = new Date();
    const todayDow = localDayOfWeek(nowDate, restaurantTz);
    const hoursToday: OperatingHoursRow | null =
      hoursRes.data.find((row) => row.day_of_week === todayDow) ?? null;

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

    // Persist the new time. UPDATE rather than upsert — order row
    // exists by construction (we just looked it up).
    const { error: updateErr } = await client
      .from('orders')
      .update({ target_serve_time: args.target_serve_time })
      .eq('id', orderId);
    if (updateErr) throw updateErr;

    const targetDate = new Date(args.target_serve_time);
    const targetSpoken = formatSpokenPickup(targetDate, nowDate, restaurantTz);
    const waitMinutes = Math.max(
      0,
      Math.round((targetDate.getTime() - nowDate.getTime()) / 60_000),
    );

    return jsonResponse({
      status: 'ok',
      order_id: orderId,
      target_serve_time: args.target_serve_time,
      // Speakable confirmation the agent uses verbatim. Mirrors the
      // wait_time_text shape from finalize_order so the agent's
      // mental model stays consistent — server-authored copy, not
      // LLM-derived.
      acknowledgment_text: `Updated. Your order will be ready by ${targetSpoken}.`,
      wait_time_text: `Your order will be ready by ${targetSpoken}.`,
      estimated_ready_minutes: waitMinutes,
    });
  } catch (e) {
    return serverError('update_pickup_time_failed', e);
  }
});
