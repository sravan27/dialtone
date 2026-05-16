/**
 * vapi_create_reservation — called by the voice agent after the caller
 * confirms their reservation details. Writes a confirmed reservation row
 * via the transactional `vapi_create_reservation` SQL function (which
 * holds a row-level lock to prevent double-booking) and dispatches a
 * confirmation SMS to the caller.
 *
 * Input (from Vapi tool-call parameters, forwarded by vapi_call_start):
 *   call_id               — active vapi_call_id
 *   arguments.date        — ISO date "YYYY-MM-DD" in restaurant local tz
 *   arguments.time        — 24-hour "HH:MM" in restaurant local tz
 *   arguments.party_size
 *   arguments.customer_name
 *   arguments.special_requests?
 *
 * Output:
 *   { status: "ok", reservation_id, requested_for_display }
 *   Error shapes (400 / 409 / 500) if slot is gone or DB write fails.
 */

import { z } from 'zod';

import { reservationConfirmationSms } from '../../../packages/shared/src/payment/sms-templates.ts';
import { localToUtc } from '../_shared/tz.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { dispatchSms } from '../_shared/sms.ts';
import { loadCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD'),
    time: z.string().regex(/^\d{2}:\d{2}$/, 'Expected HH:MM'),
    party_size: z.number().int().min(1),
    customer_name: z.string().min(1),
    seating_preference: z.string().optional(),
    special_requests: z.string().optional(),
  }),
});

/** Format a UTC timestamptz for SMS display in the restaurant's local tz. */
function formatForSms(utcIso: string, tz: string): string {
  const d = new Date(utcIso);
  return d.toLocaleString('en-US', {
    timeZone: tz,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id, arguments: args } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    // Fetch restaurant timezone and name for SMS formatting.
    const { data: restaurant, error: rErr } = await client
      .from('restaurants')
      .select('id, name, display_name, timezone')
      .eq('id', state.restaurant_id)
      .maybeSingle();
    if (rErr) throw rErr;
    if (!restaurant) return notFound(`Restaurant not found for call ${call_id}`);

    const requestedForUtc = localToUtc(args.date, args.time, restaurant.timezone);

    // Transactional insert with double-booking lock.
    const { data: reservationId, error: fnErr } = await client.rpc(
      'vapi_create_reservation',
      {
        p_vapi_call_id: call_id,
        p_requested_for: requestedForUtc,
        p_party_size: args.party_size,
        p_customer_name: args.customer_name,
        p_seating_preference: args.seating_preference ?? null,
        p_special_requests: args.special_requests ?? null,
      },
    );

    if (fnErr) {
      // Distinguish "slot gone" (raised by re-check inside the lock) from
      // unexpected errors so the agent can offer alternatives vs just apologise.
      const msg = fnErr.message ?? '';
      if (msg.includes('Slot no longer available') || msg.includes('no longer available')) {
        return jsonResponse(
          { status: 'conflict', error: 'slot_unavailable', message: msg },
          409,
        );
      }
      if (msg.includes('not enabled')) {
        return jsonResponse(
          { status: 'conflict', error: 'reservations_disabled', message: msg },
          409,
        );
      }
      throw fnErr;
    }

    const requested_for_display = formatForSms(requestedForUtc, restaurant.timezone);

    // Confirmation SMS — best-effort (failure does not roll back the booking).
    try {
      await dispatchSms(client, {
        restaurant_id: state.restaurant_id,
        to: state.caller_phone,
        body: reservationConfirmationSms({
          restaurant_name: restaurant.display_name ?? restaurant.name,
          requested_for_display,
          party_size: args.party_size,
        }),
        purpose: 'reservation_confirmation',
      });
    } catch (smsErr) {
      console.error('[vapi_create_reservation] confirmation SMS failed (booking still created)', smsErr);
    }

    return jsonResponse({
      status: 'ok',
      reservation_id: reservationId,
      requested_for_display,
    });
  } catch (e) {
    return serverError('create_reservation_failed', e);
  }
});
