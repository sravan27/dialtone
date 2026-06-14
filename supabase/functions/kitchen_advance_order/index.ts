/**
 * kitchen_advance_order — authenticated kitchen endpoint to advance an
 * order's status and dispatch the corresponding customer SMS.
 *
 * Status progression:
 *   paid -> preparing  -> dispatchSms(order_preparing)
 *   preparing -> ready -> dispatchSms(order_ready)
 *   ready -> completed -> dispatchSms(order_completed)  [optional, see below]
 *
 * Auth: caller must be an active staff member of the same restaurant
 * as the target order. We verify the JWT via the anon client then
 * switch to service_role for writes.
 *
 * Optimistic-concurrency guard: the update is scoped to the expected
 * `current_status` passed by the caller. If the order has already
 * advanced (e.g. a race between two tablets), the UPDATE matches zero
 * rows — we return 409 so the client can re-read and reconcile.
 *
 * SMS dispatch failure is non-fatal: the status flip is already
 * persisted. We log the error and return success so the kitchen board
 * is never stuck on a transient SMS outage.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import {
  orderCompletedSms,
  orderPreparingSms,
  orderReadySms,
} from '../../../packages/shared/src/payment/index.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { describeSmsFailure, dispatchSms } from '../_shared/sms.ts';

type OrderStatus = Database['public']['Enums']['order_status'];
type SmsPurpose = Database['public']['Enums']['sms_purpose'];

const ORDER_STATUS_SMS_SEQUENCE: SmsPurpose[] = [
  'order_preparing',
  'order_ready',
  'order_completed',
];

const VALID_TRANSITIONS: Record<string, { next: OrderStatus; smsPurpose: SmsPurpose }> = {
  paid: { next: 'preparing', smsPurpose: 'order_preparing' },
  preparing: { next: 'ready', smsPurpose: 'order_ready' },
  ready: { next: 'completed', smsPurpose: 'order_completed' },
};

const RequestSchema = z.object({
  order_id: z.string().uuid(),
  current_status: z.enum(['paid', 'preparing', 'ready']),
});

function statusSmsBody(purpose: SmsPurpose, restaurantName: string): string {
  if (purpose === 'order_preparing') {
    return orderPreparingSms({ restaurant_name: restaurantName });
  }
  if (purpose === 'order_ready') {
    return orderReadySms({ restaurant_name: restaurantName });
  }
  return orderCompletedSms({ restaurant_name: restaurantName });
}

async function hasDeliveredStatusSms(
  service: ReturnType<typeof serviceClient>,
  orderId: string,
  purpose: SmsPurpose,
): Promise<boolean> {
  const { data, error } = await service
    .from('sms_messages')
    .select('id')
    .eq('order_id', orderId)
    .eq('direction', 'outbound')
    .eq('purpose', purpose)
    .or('twilio_status.is.null,twilio_status.neq.failed')
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data?.id);
}

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    // Auth-first / schema-second (#136): an unauthenticated caller with
    // a malformed body gets 401, not a 400 that leaks the expected schema
    // shape via Zod's flattened error.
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

    // Now (and only now) parse the body — schema details only flow to
    // authenticated principals.
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const body = parsed.data;

    const service = serviceClient();

    // Look up the order first to verify restaurant ownership.
    const { data: order, error: orderErr } = await service
      .from('orders')
      .select('id, status, restaurant_id, customer_phone, restaurants(name, display_name, sms_status_updates)')
      .eq('id', body.order_id)
      .single();
    if (orderErr) throw orderErr;
    if (!order) return jsonResponse({ status: 'not_found', message: 'order_not_found' }, 404);

    // Verify the caller is active staff for this order's restaurant.
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', order.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    const transition = VALID_TRANSITIONS[body.current_status];
    if (!transition) {
      return badRequest('invalid_transition', { current_status: body.current_status });
    }

    const now = new Date().toISOString();
    const timestampField =
      transition.next === 'preparing' ? 'preparing_at'
      : transition.next === 'ready' ? 'ready_at'
      : 'completed_at';

    const { data: updated, error: updateErr } = await service
      .from('orders')
      .update({ status: transition.next, [timestampField]: now })
      .eq('id', body.order_id)
      .eq('status', body.current_status)   // optimistic-concurrency guard
      .select('id, status')
      .maybeSingle();

    if (updateErr) throw updateErr;

    if (!updated) {
      // Zero rows matched — order already advanced or wrong current_status.
      return jsonResponse(
        { status: 'conflict', message: 'order_already_advanced' },
        409,
      );
    }

    // Dispatch SMS — non-fatal on failure.
    const r = order.restaurants as
      | { name: string; display_name: string | null; sms_status_updates: boolean }
      | null;
    const restaurantName = r?.display_name ?? r?.name ?? 'Your restaurant';
    // Operator opt-out (#262): when sms_status_updates is false the
    // restaurant has turned off customer order-status texts (counter
    // service, high-volume pickup). The status flip above still persists
    // and the kitchen board advances normally — we just don't text the
    // customer. Default true, so existing restaurants are unaffected.
    // Do NOT remove this gate "to simplify" — it's an intentional setting.
    const statusSmsEnabled = r?.sms_status_updates ?? true;
    // The status flip is already persisted (non-fatal SMS). We still report
    // the dispatch outcome so the kitchen board can show "text didn't send"
    // and offer a resend, rather than silently losing the notification
    // (#387/#389). `null` = no text was expected (no phone, or opt-out).
    let sms_outcome:
      | { delivered: true; mode: 'live' | 'mock' }
      | { delivered: false; code: string | null; reason: string }
      | null = null;
    try {
      if (order.customer_phone && statusSmsEnabled) {
        const targetIndex = ORDER_STATUS_SMS_SEQUENCE.indexOf(transition.smsPurpose);
        const purposesToSend: SmsPurpose[] = [];
        for (let i = 0; i <= targetIndex; i += 1) {
          const purpose = ORDER_STATUS_SMS_SEQUENCE[i]!;
          const alreadyDelivered = await hasDeliveredStatusSms(service, order.id, purpose);
          if (!alreadyDelivered) {
            purposesToSend.push(purpose);
          }
        }

        let deliveredMode: 'live' | 'mock' | null = null;
        let firstFailure: { code: string | null; reason: string } | null = null;
        for (const purpose of purposesToSend) {
          try {
            const outcome = await dispatchSms(service, {
              restaurant_id: order.restaurant_id,
              to: order.customer_phone,
              body: statusSmsBody(purpose, restaurantName),
              purpose,
              order_id: order.id,
            });
            deliveredMode = outcome.mode;
          } catch (smsErr) {
            console.error('[kitchen_advance_order] SMS dispatch failed (non-fatal)', {
              purpose,
              error: smsErr,
            });
            if (!firstFailure) {
              const { code, reason } = describeSmsFailure(smsErr);
              firstFailure = { code, reason };
            }
          }
        }

        if (firstFailure) {
          sms_outcome = { delivered: false, ...firstFailure };
        } else if (purposesToSend.length > 0) {
          sms_outcome = { delivered: true, mode: deliveredMode ?? 'mock' };
        }
      }
    } catch (smsErr) {
      console.error('[kitchen_advance_order] SMS dispatch failed (non-fatal)', smsErr);
      const { code, reason } = describeSmsFailure(smsErr);
      sms_outcome = { delivered: false, code, reason };
    }

    return jsonResponse({
      status: 'ok',
      order_id: updated.id,
      new_status: updated.status,
      sms_outcome,
    });
  } catch (e) {
    return serverError('kitchen_advance_order_failed', e);
  }
});
