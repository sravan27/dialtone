/**
 * admin_create_manual_reservation — admin-facing endpoint for staff to
 * book a reservation directly (walk-in requesting a future booking,
 * phone call that bypassed the voice agent, transfer from another
 * channel). Parallel to `admin_create_manual_order` for the orders
 * surface.
 *
 * Auth: caller must be an active staff member of the target restaurant.
 * We verify the JWT via the anon client, then switch to service_role
 * for the writes (keeps service_role off the browser per repo convention).
 *
 * Flow:
 *   1. Verify staff auth.
 *   2. Parse body (auth-first / schema-second — #136 pattern).
 *   3. Look up restaurant timezone + name for SMS formatting.
 *   4. Call `admin_create_reservation` RPC (locks reservation_rules,
 *      re-checks availability, upserts customer, inserts reservation).
 *   5. Dispatch confirmation SMS unless `skip_sms` was set.
 *   6. Return reservation_id + requested_for_display.
 *
 * Telnyx mock mode flows through automatically when TELNYX_API_KEY is
 * unset (see `_shared/telnyx.ts`).
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { reservationConfirmationSms } from '../../../packages/shared/src/payment/index.ts';
import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { describeSmsFailure, dispatchSms } from '../_shared/sms.ts';
import { serviceClient } from '../_shared/supabase.ts';

// Loose E.164 check — leading "+", 8-15 digits. Permissive on purpose;
// Telnyx will reject a truly malformed number when SMS goes out.
const E164 = /^\+\d{8,15}$/;

const RequestSchema = z.object({
  // `.min(1)` not `.uuid()` — the seed UUIDs used in dev / tests
  // (`11111111-...`) aren't strictly RFC 4122 compliant (wrong version
  // + variant nibbles) and Zod 4's `.uuid()` rejects them. Tenant
  // scope is enforced by the staff lookup below, not the UUID format.
  // Same pattern as admin_create_manual_order.
  restaurant_id: z.string().min(1),
  location_id: z.string().min(1),
  /**
   * ISO 8601 datetime with timezone offset (e.g. `2026-05-30T19:00:00-05:00`).
   * Caller (admin form) computes this from the local datetime picker
   * using the restaurant's timezone — same pattern as
   * `localDateTimeToRestaurantIso` for orders.
   */
  requested_for: z.string().datetime({ offset: true }),
  party_size: z.number().int().min(1).max(50),
  customer_name: z.string().trim().min(1).max(120).optional(),
  // #457 — customer_phone optional for walk-ups. null/undefined = no contact info.
  customer_phone: z.string().regex(E164).nullable().optional().or(z.literal(null)),
  seating_preference: z.string().trim().min(1).max(60).optional(),
  special_requests: z.string().trim().min(1).max(500).optional(),
  /**
   * When true, the confirmation SMS is suppressed. Use for walk-ins
   * confirmed in person or for record-keeping rows entered after the
   * fact. The reservation is still created normally; just no text.
   */
  skip_sms: z.boolean().optional().default(false),
});

/** Format a UTC timestamptz for SMS display in the restaurant's local tz.
 *  Same shape as the voice path's formatter so the customer sees identical
 *  copy regardless of how the booking was made. */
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
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    // Auth-first / schema-second (#136).
    const authHeader = req.headers.get('authorization');
    if (!authHeader) return jsonResponse({ status: 'unauthorized' }, 401);

    const authedClient = createClient<Database>(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_ANON_KEY'),
      {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      },
    );
    const { data: userRes, error: userErr } = await authedClient.auth.getUser();
    if (userErr || !userRes.user) return jsonResponse({ status: 'unauthorized' }, 401);

    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const body = parsed.data;

    const service = serviceClient();

    // Cross-tenant staff scope check (mirrors admin_create_manual_order).
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id, role')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', body.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    // Restaurant timezone + name for SMS formatting; location existence
    // check (and tenant scope on the location → restaurant relationship
    // — staff of restaurant A can't book a slot at restaurant B's
    // location even if the location_id is leaked).
    const [restaurantRes, locationRes] = await Promise.all([
      service
        .from('restaurants')
        .select('id, name, display_name, timezone')
        .eq('id', body.restaurant_id)
        .single(),
      service
        .from('locations')
        .select('id')
        .eq('id', body.location_id)
        .eq('restaurant_id', body.restaurant_id)
        .maybeSingle(),
    ]);
    if (restaurantRes.error) throw restaurantRes.error;
    if (locationRes.error) throw locationRes.error;
    if (!locationRes.data) {
      return jsonResponse(
        {
          status: 'not_found',
          error: 'location_not_found',
          message: 'Location not found for this restaurant.',
        },
        404,
      );
    }
    const restaurant = restaurantRes.data;

    // Transactional insert via the RPC (lock + availability re-check +
    // customer upsert + reservation insert). The operating staff_id is
    // logged below (not persisted on the reservation row — no column
    // today; see RPC's header comment for the rationale).
    const { data: reservationId, error: rpcErr } = await service.rpc(
      'admin_create_reservation',
      {
        p_restaurant_id: body.restaurant_id,
        p_location_id: body.location_id,
        p_requested_for: body.requested_for,
        p_party_size: body.party_size,
        p_customer_name: body.customer_name ?? null,
        p_customer_phone: body.customer_phone ?? null,
        p_seating_preference: body.seating_preference ?? null,
        p_special_requests: body.special_requests ?? null,
      },
    );
    if (rpcErr) {
      const msg = rpcErr.message ?? '';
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
      throw rpcErr;
    }

    // Audit log — the only persistent trail of who created what (until
    // a `reservations.created_by_staff_id` column exists; see RPC
    // header comment).
    console.log(
      `[admin_create_manual_reservation] staff=${staffRow.id} restaurant=${body.restaurant_id} reservation=${reservationId}`,
    );

    const requested_for_display = formatForSms(body.requested_for, restaurant.timezone);

    // Confirmation SMS — best-effort (failure does not roll back the
    // booking). Skipped when caller set skip_sms=true (walk-in already
    // confirmed in person, historical entry, etc.) OR when phone is null
    // (walk-up with no contact info).
    // The booking is already committed (non-fatal SMS). Report the dispatch
    // outcome so the admin can see the confirmation text failed and resend
    // rather than assuming the guest was notified (#388). `null` = no text
    // was attempted (skip_sms or no phone).
    let sms_outcome:
      | { delivered: true; mode: 'live' | 'mock' }
      | { delivered: false; code: string | null; reason: string }
      | null = null;
    if (!body.skip_sms && body.customer_phone) {
      try {
        const outcome = await dispatchSms(service, {
          restaurant_id: body.restaurant_id,
          to: body.customer_phone,
          body: reservationConfirmationSms({
            restaurant_name: restaurant.display_name ?? restaurant.name,
            requested_for_display,
            party_size: body.party_size,
          }),
          purpose: 'reservation_confirmation',
        });
        sms_outcome = { delivered: true, mode: outcome.mode };
      } catch (smsErr) {
        console.error(
          '[admin_create_manual_reservation] confirmation SMS failed (booking still created)',
          smsErr,
        );
        const { code, reason } = describeSmsFailure(smsErr);
        sms_outcome = { delivered: false, code, reason };
      }
    }

    return jsonResponse({
      status: 'ok',
      reservation_id: reservationId,
      requested_for_display,
      sms_dispatched: sms_outcome?.delivered === true,
      sms_outcome,
    });
  } catch (e) {
    return serverError('admin_create_manual_reservation_failed', e);
  }
});
