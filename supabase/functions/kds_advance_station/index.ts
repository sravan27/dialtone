/**
 * kds_advance_station — beverage KDS (#441): advance ONE station's portion of
 * an order (new → preparing → ready → completed) and let the DB derive the
 * order's overall status. Each station advances AND completes its own lines
 * independently — the bar clears its finished drinks without waiting on the
 * kitchen — and the ORDER is completed only once every line is completed.
 *
 * The heavy lifting is the `advance_station_lines` RPC (migration 0053), which
 * advances the station's lines, recomputes order status, and returns the
 * order-level transition ('preparing' | 'ready' | 'completed' | null) that THIS
 * call caused — so the customer SMS fires exactly once, even under concurrent
 * station bumps.
 *
 * Auth: caller must be active staff at the order's restaurant.
 *
 * No duplicate customer SMS in dual-station operation (#449): each order-level
 * transition is signalled to exactly ONE caller — the `SELECT … FOR UPDATE` on
 * the order row serialises concurrent station bumps and the conditional UPDATE
 * means only the bump that actually flips the status gets a non-null
 * `order_transition`. So whichever station finishes the triggering step (kitchen
 * OR beverage) sends that transition's text exactly once; the other station's
 * bumps return `order_transition = null` and stay silent. No cross-station
 * duplication, and no transition is ever dropped.
 *
 * Single-station parity: for an all-'kitchen' order this derives exactly the
 * paid → preparing → ready → completed transitions + SMS the whole-order tap did.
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

type SmsPurpose = Database['public']['Enums']['sms_purpose'];

const RequestSchema = z.object({
  order_id: z.string().uuid(),
  station: z.enum(['kitchen', 'beverage']),
  current_status: z.enum(['new', 'preparing', 'ready']),
});

// Order-level transition → the customer SMS to fire (once).
const TRANSITION_SMS: Record<string, SmsPurpose> = {
  preparing: 'order_preparing',
  ready: 'order_ready',
  completed: 'order_completed',
};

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
      { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } },
    );
    const { data: userRes, error: userErr } = await authedClient.auth.getUser();
    if (userErr || !userRes.user) return jsonResponse({ status: 'unauthorized' }, 401);

    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const body = parsed.data;

    const service = serviceClient();

    const { data: order, error: orderErr } = await service
      .from('orders')
      .select(
        'id, restaurant_id, customer_phone, restaurants(name, display_name, sms_status_updates)',
      )
      .eq('id', body.order_id)
      .single();
    if (orderErr) throw orderErr;
    if (!order) return jsonResponse({ status: 'not_found', message: 'order_not_found' }, 404);

    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', order.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    // Advance the station's lines + derive order status atomically.
    const { data: rpcRows, error: rpcErr } = await service.rpc('advance_station_lines', {
      p_order_id: body.order_id,
      p_station: body.station,
      p_current_status: body.current_status,
    });
    if (rpcErr) throw rpcErr;
    const result = (rpcRows as { line_advanced: boolean; order_transition: string | null }[])[0];

    if (!result?.line_advanced) {
      // Guard didn't match — another device already advanced this station.
      return jsonResponse({ status: 'conflict', message: 'station_already_advanced' }, 409);
    }

    // Fire the customer SMS only on a real order-level transition (exactly
    // once — the RPC reports the transition only to the caller that caused
    // it). Non-fatal; surface the outcome like kitchen_advance_order (#387/#389).
    const r = order.restaurants as
      | { name: string; display_name: string | null; sms_status_updates: boolean }
      | null;
    const restaurantName = r?.display_name ?? r?.name ?? 'Your restaurant';
    const statusSmsEnabled = r?.sms_status_updates ?? true;
    const smsPurpose = result.order_transition ? TRANSITION_SMS[result.order_transition] : undefined;

    let sms_outcome:
      | { delivered: true; mode: 'live' | 'mock' }
      | { delivered: false; code: string | null; reason: string }
      | null = null;
    if (smsPurpose) {
      try {
        if (order.customer_phone && statusSmsEnabled) {
          const body_text =
            smsPurpose === 'order_preparing'
              ? orderPreparingSms({ restaurant_name: restaurantName })
              : smsPurpose === 'order_completed'
                ? orderCompletedSms({ restaurant_name: restaurantName })
                : orderReadySms({ restaurant_name: restaurantName });
          const outcome = await dispatchSms(service, {
            restaurant_id: order.restaurant_id,
            to: order.customer_phone,
            body: body_text,
            purpose: smsPurpose,
            order_id: order.id,
          });
          sms_outcome = { delivered: true, mode: outcome.mode };
        }
      } catch (smsErr) {
        console.error('[kds_advance_station] SMS dispatch failed (non-fatal)', smsErr);
        const { code, reason } = describeSmsFailure(smsErr);
        sms_outcome = { delivered: false, code, reason };
      }
    }

    return jsonResponse({
      status: 'ok',
      station: body.station,
      order_transition: result.order_transition,
      sms_outcome,
    });
  } catch (e) {
    return serverError('kds_advance_station_failed', e);
  }
});
