/**
 * vapi_check_availability — called by the voice agent to test whether
 * a reservation slot is open before asking the caller to confirm.
 *
 * Input (from Vapi tool-call parameters, forwarded by vapi_call_start):
 *   call_id          — active vapi_call_id (used to resolve location)
 *   arguments.date   — ISO date "YYYY-MM-DD" in the restaurant's local tz
 *   arguments.time   — 24-hour "HH:MM" in the restaurant's local tz
 *   arguments.party_size
 *   arguments.seating_preference?  — optional tag e.g. 'patio'
 *
 * Output:
 *   { available: true }
 *   { available: false, reason: "...", ... }
 *   { available: false, alternatives: ["HH:MM", ...] }
 *
 * The date+time strings arrive in the restaurant's local timezone per the
 * tool schema description. We convert to UTC using the restaurant's
 * stored timezone before calling the DB function. The DB function
 * returns alternative times in UTC "HH:MM"; we convert them back to
 * local before returning to the agent.
 */

import { z } from 'zod';

import { localToUtc, utcTimeToLocal } from '../_shared/tz.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD'),
    time: z.string().regex(/^\d{2}:\d{2}$/, 'Expected HH:MM'),
    party_size: z.number().int().min(1),
    seating_preference: z.string().optional(),
  }),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id, arguments: args } = parsed.data;
    const client = serviceClient();

    // Resolve location_id and restaurant timezone from the active call.
    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    const { data: location, error: locErr } = await client
      .from('locations')
      .select('id, restaurant_id')
      .eq('id', state.location_id)
      .maybeSingle();
    if (locErr) throw locErr;
    if (!location) return notFound(`Location not found for call ${call_id}`);

    const { data: restaurant, error: rErr } = await client
      .from('restaurants')
      .select('timezone')
      .eq('id', state.restaurant_id)
      .maybeSingle();
    if (rErr) throw rErr;
    if (!restaurant) return notFound(`Restaurant not found for call ${call_id}`);

    const tz = restaurant.timezone;
    const requestedForUtc = localToUtc(args.date, args.time, tz);
    // The DB function generates alternatives on the same UTC calendar day as
    // p_requested_for. Extract that UTC date so utcTimeToLocal uses the correct
    // date — args.date is the *local* date and can differ for late-evening
    // requests in negative-offset timezones.
    const utcDate = requestedForUtc.slice(0, 10); // "YYYY-MM-DD"

    const { data: result, error: fnErr } = await client.rpc(
      'check_reservation_availability',
      {
        p_location_id: state.location_id,
        p_requested_for: requestedForUtc,
        p_party_size: args.party_size,
        p_seating_preference: args.seating_preference ?? null,
      },
    );
    if (fnErr) throw fnErr;

    // Convert any UTC alternative times back to the restaurant's local tz.
    const raw = result as {
      available: boolean;
      reason?: string;
      max_party_size?: number;
      alternatives?: string[];
    };

    if (!raw.available && Array.isArray(raw.alternatives) && raw.alternatives.length > 0) {
      return jsonResponse({
        available: false,
        alternatives: raw.alternatives.map((t: string) => utcTimeToLocal(t, utcDate, tz)),
      });
    }

    return jsonResponse(raw);
  } catch (e) {
    return serverError('check_availability_failed', e);
  }
});
