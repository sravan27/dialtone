/**
 * admin_resend_payment_link — admin-facing endpoint that re-sends the
 * Stripe payment-link SMS to a customer for a pending_payment order.
 * Used when the customer never received the original SMS or asks for
 * another copy.
 *
 * Auth: caller must be active staff at the order's restaurant.
 *
 * No Stripe involvement: the SMS URL is `/p/<payment_short_code>` —
 * the tip-selection page (`create_payment_session`) allocates the
 * Stripe Embedded Checkout Session on demand when the customer
 * arrives. The short_code is stable for the life of the order, so a
 * resend just re-dispatches the same URL.
 *
 * Refusals:
 *   - status != 'pending_payment' → 409 (use admin_resend_sms instead)
 *   - 60s rate limit on the last payment_link SMS for this order → 429
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { paymentLinkSms } from '../../../packages/shared/src/payment/index.ts';
import { customerBaseUrlForSlug, requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { describeSmsFailure, dispatchSms } from '../_shared/sms.ts';

const RequestSchema = z.object({
  order_id: z.string().min(1),
});

const RATE_LIMIT_WINDOW_MS = 60_000;

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    // Auth runs before schema validation so an unauthenticated caller with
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

    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { order_id } = parsed.data;

    const service = serviceClient();

    const { data: order, error: orderErr } = await service
      .from('orders')
      .select('id, restaurant_id, customer_phone, status, payment_short_code')
      .eq('id', order_id)
      .maybeSingle();
    if (orderErr) throw orderErr;
    if (!order) return jsonResponse({ status: 'not_found' }, 404);

    // Cross-tenant guard
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', order.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    if (order.status !== 'pending_payment') {
      return jsonResponse(
        {
          status: 'invalid_state',
          code: order.status,
          message: `Cannot resend a payment link for a ${order.status} order. Use the resend-SMS action for receipts and status updates.`,
        },
        409,
      );
    }

    // Defensive: every pending_payment order is created by
    // create_pending_card_order, which allocates the short_code in the
    // same transaction. A missing short_code here is a server bug, not
    // a client mistake — surface as 500 rather than silently sending a
    // broken URL.
    if (!order.payment_short_code) {
      throw new Error(
        `order ${order.id} is pending_payment but has no payment_short_code`,
      );
    }

    // Rate-limit: most recent payment_link SMS for this order. Raise on
    // query error rather than silently treating it as "no recent SMS" —
    // a transient DB error there would bypass the guard and let a
    // duplicate SMS fire.
    const cutoff = new Date(Date.now() - RATE_LIMIT_WINDOW_MS).toISOString();
    const { data: recent, error: recentErr } = await service
      .from('sms_messages')
      .select('id, created_at')
      .eq('order_id', order_id)
      .eq('purpose', 'payment_link')
      .eq('direction', 'outbound')
      // A failed send delivered nothing, so it must NOT block a retry —
      // otherwise the resend that exists to recover from a failed send is
      // locked out for 60s by that very failure (#425). `null` status is a
      // still-in-flight/just-succeeded row, which we keep counting to avoid
      // a duplicate delivery.
      .or('twilio_status.is.null,twilio_status.neq.failed')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (recentErr) throw recentErr;
    if (recent) {
      const ageMs = Date.now() - new Date(recent.created_at).getTime();
      const retryAfter = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - ageMs) / 1000));
      return jsonResponse(
        {
          status: 'too_soon',
          retry_after_seconds: retryAfter,
          message: `Please wait ${retryAfter}s before resending.`,
        },
        429,
        { 'retry-after': String(retryAfter) },
      );
    }

    const { data: restaurant } = await service
      .from('restaurants')
      .select('name, display_name, slug')
      .eq('id', order.restaurant_id)
      .single();
    const restaurantName = restaurant?.display_name ?? restaurant?.name ?? 'Your order';

    const publicBaseUrl = customerBaseUrlForSlug(restaurant?.slug);
    const paymentUrl = `${publicBaseUrl}/p/${order.payment_short_code}`;

    let outcome;
    try {
      outcome = await dispatchSms(service, {
        restaurant_id: order.restaurant_id,
        to: order.customer_phone,
        body: paymentLinkSms({
          restaurant_name: restaurantName,
          payment_url: paymentUrl,
        }),
        purpose: 'payment_link',
        order_id,
      });
    } catch (e) {
      // Only a client-correctable failure (Telnyx 4xx — bad number /
      // carrier reject) gets a 422 with an actionable reason instead of an
      // opaque 500 (#425). Transient/server-side faults (Telnyx 5xx,
      // network, the no-DID guard) are rethrown so they keep flowing
      // through serverError → 5xx → Sentry for operational visibility
      // (#426 review). The failed sms_messages row is already persisted by
      // dispatchSms in either case.
      console.error('[admin_resend_payment_link_sms_failed]', e);
      const { code, reason, clientCorrectable } = describeSmsFailure(e);
      if (!clientCorrectable) throw e;
      return jsonResponse({ status: 'sms_failed', code, message: reason }, 422);
    }

    return jsonResponse({
      status: 'ok',
      sms_id: outcome.sms_id,
      mode: outcome.mode,
      payment_url: paymentUrl,
    });
  } catch (e) {
    return serverError('admin_resend_payment_link_failed', e);
  }
});
