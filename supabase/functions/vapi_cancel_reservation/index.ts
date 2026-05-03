/**
 * vapi_cancel_reservation — called by the voice agent when a caller
 * wants to cancel an existing reservation.
 *
 * Looks up the most recent non-cancelled/non-completed reservation for
 * the caller's phone number at this restaurant. The `confirmation_details`
 * string (e.g. "Friday at 8pm") is included in the response readback but
 * is not used for DB lookup — caller phone is the authoritative identifier
 * in the voice channel.
 *
 * If the caller has multiple upcoming reservations, cancels the nearest
 * one chronologically. This matches the most natural user intent ("cancel
 * my reservation" = "cancel my next reservation").
 *
 * Input (from Vapi tool-call parameters, forwarded by vapi_call_start):
 *   call_id                       — active vapi_call_id
 *   arguments.confirmation_details — freeform string from caller for agent readback
 *
 * Output:
 *   { status: "ok", cancelled_for: "Friday, May 10 at 8:00pm", party_size: 4 }
 *   { status: "not_found", error: "no_upcoming_reservation" }
 */

import { z } from 'zod';

import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    confirmation_details: z.string().min(1),
  }),
});

function formatForReadback(utcIso: string, tz: string): string {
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

    const { call_id } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    const { data: restaurant, error: rErr } = await client
      .from('restaurants')
      .select('timezone')
      .eq('id', state.restaurant_id)
      .maybeSingle();
    if (rErr) throw rErr;
    if (!restaurant) return notFound(`Restaurant not found for call ${call_id}`);

    // Find the nearest upcoming cancellable reservation for this caller,
    // scoped to the specific location of this call. Using location_id rather
    // than restaurant_id prevents cross-location cancellations in
    // multi-location deployments (e.g., caller at downtown location cannot
    // accidentally cancel a reservation at the airport location).
    const { data: reservation, error: fetchErr } = await client
      .from('reservations')
      .select('id, requested_for, party_size, status')
      .eq('location_id', state.location_id)
      .eq('customer_phone', state.caller_phone)
      .in('status', ['confirmed', 'reminded'])
      .gte('requested_for', new Date().toISOString())
      .order('requested_for', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (fetchErr) throw fetchErr;

    if (!reservation) {
      return jsonResponse(
        { status: 'not_found', error: 'no_upcoming_reservation' },
        404,
      );
    }

    // Atomic cancel with optimistic guard — only cancel if still in a
    // cancellable status (another channel may have already seated/cancelled).
    const { data: updated, error: updateErr } = await client
      .from('reservations')
      .update({
        status: 'cancelled',
        cancelled_at: new Date().toISOString(),
      })
      .eq('id', reservation.id)
      .in('status', ['confirmed', 'reminded'])
      .select('id, requested_for, party_size')
      .maybeSingle();
    if (updateErr) throw updateErr;

    if (!updated) {
      // Already seated or cancelled by another channel since the SELECT.
      return jsonResponse(
        { status: 'not_found', error: 'no_upcoming_reservation' },
        404,
      );
    }

    return jsonResponse({
      status: 'ok',
      cancelled_for: formatForReadback(updated.requested_for, restaurant.timezone),
      party_size: updated.party_size,
    });
  } catch (e) {
    return serverError('cancel_reservation_failed', e);
  }
});
