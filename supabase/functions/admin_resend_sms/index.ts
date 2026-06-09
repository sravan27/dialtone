/**
 * admin_resend_sms — admin-facing endpoint that resends the SMS
 * appropriate for an order's current status. Use when a customer says
 * "I never got the text."
 *
 * Auth: caller must be active staff at the order's restaurant.
 *
 * Template selection (single message per status, matching what the
 * customer should have already received at each lifecycle step):
 *   - paid       → orderConfirmedSms     (purpose=order_confirmed)
 *   - preparing  → orderPreparingSms     (purpose=order_preparing)
 *   - ready      → orderReadySms         (purpose=order_ready)
 *   - completed  → orderCompletedSms     (purpose=order_completed)
 *
 * Refusals:
 *   - pending_payment → 409, hint at admin_resend_payment_link (#87)
 *   - cancelled / failed → 409
 *
 * Rate limit: 60s soft guard against the latest matching-purpose
 * outbound SMS for this order. Returns 429 with retry_after_seconds.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import {
  orderCompletedSms,
  orderConfirmedSms,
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
type OrderStatus = Database['public']['Enums']['order_status'];

const RequestSchema = z.object({
  order_id: z.string().min(1),
});

const RATE_LIMIT_WINDOW_MS = 60_000;

interface TemplateChoice {
  body: string;
  purpose: SmsPurpose;
}

function buildTemplate(
  status: OrderStatus,
  ctx: {
    restaurant_name: string;
    total_cents: number;
    tip_cents: number | null;
    has_alcohol: boolean;
    // Narrowed to the actual DB enum (`fulfillment_type` is currently
    // `pickup` | `delivery`); widen here when #148 adds `dine_in`.
    fulfillment: 'pickup' | 'delivery';
  },
): TemplateChoice | null {
  switch (status) {
    case 'paid':
      return {
        body: orderConfirmedSms({
          restaurant_name: ctx.restaurant_name,
          total_cents: ctx.total_cents,
          tip_cents: ctx.tip_cents ?? undefined,
          has_alcohol: ctx.has_alcohol,
          fulfillment: ctx.fulfillment,
        }),
        purpose: 'order_confirmed',
      };
    case 'preparing':
      return {
        body: orderPreparingSms({ restaurant_name: ctx.restaurant_name }),
        purpose: 'order_preparing',
      };
    case 'ready':
      return {
        body: orderReadySms({ restaurant_name: ctx.restaurant_name }),
        purpose: 'order_ready',
      };
    case 'completed':
      return {
        body: orderCompletedSms({ restaurant_name: ctx.restaurant_name }),
        purpose: 'order_completed',
      };
    default:
      return null;
  }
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
    const { order_id } = parsed.data;

    const service = serviceClient();

    const { data: order, error: orderErr } = await service
      .from('orders')
      .select(
        'id, restaurant_id, customer_phone, status, total_cents, tip_cents, fulfillment, order_items(is_alcohol)',
      )
      .eq('id', order_id)
      .maybeSingle();
    if (orderErr) throw orderErr;
    if (!order) return jsonResponse({ status: 'not_found' }, 404);
    const orderItems = (order.order_items as { is_alcohol: boolean }[] | null) ?? [];
    const hasAlcohol = orderItems.some((i) => i.is_alcohol === true);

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

    // Status routing
    if (order.status === 'pending_payment') {
      return jsonResponse(
        {
          status: 'invalid_state',
          code: 'pending_payment',
          message:
            'This order has not been paid. Use the resend-payment-link action instead.',
        },
        409,
      );
    }
    if (order.status === 'cancelled' || order.status === 'failed') {
      return jsonResponse(
        {
          status: 'invalid_state',
          code: order.status,
          message: `Cannot resend SMS for a ${order.status} order.`,
        },
        409,
      );
    }

    const { data: restaurant } = await service
      .from('restaurants')
      .select('name, display_name')
      .eq('id', order.restaurant_id)
      .single();
    const restaurantName = restaurant?.display_name ?? restaurant?.name ?? 'Your order';

    const template = buildTemplate(order.status, {
      restaurant_name: restaurantName,
      total_cents: order.total_cents,
      tip_cents: order.tip_cents,
      has_alcohol: hasAlcohol,
      fulfillment: order.fulfillment,
    });
    if (!template) {
      return jsonResponse(
        {
          status: 'invalid_state',
          code: order.status,
          message: `Unsupported status for resend: ${order.status}.`,
        },
        409,
      );
    }

    // Rate-limit: most recent matching-purpose outbound SMS for this order.
    // `recentErr` is surfaced as a clean 500 — if the sms_messages table is
    // transiently unavailable, we must NOT silently skip the guard and
    // re-send the SMS. Same pattern landed in #138 for the sibling
    // admin_resend_payment_link function.
    const cutoff = new Date(Date.now() - RATE_LIMIT_WINDOW_MS).toISOString();
    const { data: recent, error: recentErr } = await service
      .from('sms_messages')
      .select('id, created_at')
      .eq('order_id', order_id)
      .eq('purpose', template.purpose)
      .eq('direction', 'outbound')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (recentErr) throw recentErr;
    if (recent) {
      const ageMs = Date.now() - new Date(recent.created_at).getTime();
      const retryAfter = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - ageMs) / 1000));
      // RFC 6585 §4 Retry-After header so HTTP clients / proxies that
      // honour it for automatic back-off pick up the value without
      // parsing the JSON body.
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

    let outcome;
    try {
      outcome = await dispatchSms(service, {
        restaurant_id: order.restaurant_id,
        to: order.customer_phone,
        body: template.body,
        purpose: template.purpose,
        order_id,
      });
    } catch (e) {
      // A client-correctable failure (bad/non-mobile number) returns 422
      // with an actionable reason instead of an opaque 500; transient /
      // provider-outage faults rethrow to serverError → 5xx → Sentry
      // (same classification as admin_resend_payment_link, #425).
      console.error('[admin_resend_sms_failed_dispatch]', e);
      const { code, reason, clientCorrectable } = describeSmsFailure(e);
      if (!clientCorrectable) throw e;
      return jsonResponse({ status: 'sms_failed', code, message: reason }, 422);
    }

    return jsonResponse({
      status: 'ok',
      sms_id: outcome.sms_id,
      purpose: template.purpose,
      mode: outcome.mode,
    });
  } catch (e) {
    return serverError('admin_resend_sms_failed', e);
  }
});
