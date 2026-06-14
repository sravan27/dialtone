/**
 * dispatch_reservation_reminders — service-role-only Edge Function that
 * sends reminder SMS for upcoming confirmed reservations and flips their
 * status to `reminded`.
 *
 * Invocation:
 *   - Production: pg_cron schedule (`* * * * *`) calls
 *     POST /functions/v1/dispatch_reservation_reminders with the
 *     service-role JWT. See migration 0011_m9_reminder_loop.sql.
 *   - Tests / manual: same POST with the local service-role bearer.
 *
 * Auth: rejects requests without a service-role bearer. The function is
 * not browser-callable (no CORS preflight needed) and must NOT be
 * exposed to anon — anon could enumerate the reminder set or trigger
 * SMS storms.
 *
 * Idempotency: each row's UPDATE is scoped to `status='confirmed' AND
 * reminded_at IS NULL`, so a second invocation in the same minute is a
 * no-op for already-reminded rows. A reservation cancelled between the
 * SELECT and the UPDATE matches zero rows and never receives a reminder.
 *
 * SMS dispatch failure is non-fatal — the row is left at `confirmed` so
 * the next cron tick retries. We count successes vs failures in the
 * response so cron logs can surface persistent issues.
 */

import { reservationReminderSms } from '../../../packages/shared/src/payment/sms-templates.ts';
import { requireEnv } from '../_shared/env.ts';
import { jsonResponse, serverError } from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { dispatchSms } from '../_shared/sms.ts';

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
  if (req.method !== 'POST') {
    return jsonResponse({ status: 'method_not_allowed' }, 405);
  }

  // Service-role bearer required.
  const auth = req.headers.get('authorization') ?? '';
  const expected = `Bearer ${requireEnv('SUPABASE_SERVICE_ROLE_KEY')}`;
  if (auth !== expected) {
    return jsonResponse({ status: 'unauthorized' }, 401);
  }

  try {
    const client = serviceClient();
    const { data: due, error: dueErr } = await client.rpc('find_reservations_due_for_reminder');
    if (dueErr) throw dueErr;

    let reminded = 0;
    let failed = 0;
    const restaurantCache = new Map<string, { name: string; timezone: string }>();

    for (const row of due ?? []) {
      try {
        // #457 — skip reservations with no phone (walk-up walk-ins).
        if (!row.customer_phone) {
          console.log(
            '[dispatch_reservation_reminders] skipping walk-up (no phone)',
            row.id,
          );
          continue;
        }

        let restaurant = restaurantCache.get(row.restaurant_id);
        if (!restaurant) {
          const { data, error } = await client
            .from('restaurants')
            .select('name, display_name, timezone')
            .eq('id', row.restaurant_id)
            .maybeSingle();
          if (error) throw error;
          if (!data) {
            console.error('[dispatch_reservation_reminders] missing restaurant', row.restaurant_id);
            failed += 1;
            continue;
          }
          restaurant = data;
          restaurantCache.set(row.restaurant_id, restaurant);
        }

        // Optimistic-concurrency guard: only flip to 'reminded' if the
        // row is still `confirmed` AND not already reminded. A manual
        // cancel in the same minute matches zero rows and we skip the SMS.
        const { data: claimed, error: claimErr } = await client
          .from('reservations')
          .update({ status: 'reminded', reminded_at: new Date().toISOString() })
          .eq('id', row.id)
          .eq('status', 'confirmed')
          .is('reminded_at', null)
          .select('id')
          .maybeSingle();
        if (claimErr) throw claimErr;
        if (!claimed) continue; // another worker beat us, or row was cancelled.

        try {
          await dispatchSms(client, {
            restaurant_id: row.restaurant_id,
            customer_id: row.customer_id ?? undefined,
            to: row.customer_phone,
            body: reservationReminderSms({
              restaurant_name: restaurant.display_name ?? restaurant.name,
              requested_for_display: formatForSms(row.requested_for, restaurant.timezone),
              party_size: row.party_size,
            }),
            purpose: 'reservation_reminder',
          });
          reminded += 1;
        } catch (smsErr) {
          // SMS failed — roll the status back so the next tick retries.
          // If THIS rollback fails (rare), the row stays `reminded` and
          // we miss this reservation; logged loudly so it can be caught.
          console.error('[dispatch_reservation_reminders] sms failed for', row.id, smsErr);
          const { error: rollbackErr } = await client
            .from('reservations')
            .update({ status: 'confirmed', reminded_at: null })
            .eq('id', row.id)
            .eq('status', 'reminded');
          if (rollbackErr) {
            console.error('[dispatch_reservation_reminders] rollback failed for', row.id, rollbackErr);
          }
          failed += 1;
        }
      } catch (rowErr) {
        console.error('[dispatch_reservation_reminders] row failed', row.id, rowErr);
        failed += 1;
      }
    }

    return jsonResponse({ status: 'ok', reminded, failed });
  } catch (e) {
    return serverError('dispatch_reservation_reminders_failed', e);
  }
});
