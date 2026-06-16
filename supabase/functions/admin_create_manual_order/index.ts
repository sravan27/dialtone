/**
 * admin_create_manual_order — admin-facing endpoint for the manual
 * order flow. Handles both `payment_method: 'cash'` (counter pay) and
 * `'card'` (SMS payment link via Stripe).
 *
 * Auth: caller must be an active staff member of the target restaurant.
 * We verify the JWT via the anon client, then switch to service_role
 * for the writes (keeps service_role off the browser and out of the
 * admin bundle per repo convention).
 *
 * Cash path:
 *   1. Verify staff auth.
 *   2. Call `finalize_cash_order` RPC (status='paid',
 *      payment_method='cash', paid_at=now(), writes
 *      payment_events(kind='cash_at_counter')).
 *   3. Return order_id.
 *
 * Card path:
 *   1. Verify staff auth.
 *   2. Call `create_pending_card_order` RPC (status='pending_payment',
 *      payment_method='card').
 *   3. Create Stripe Checkout Session, persist session_id + URL on
 *      the order.
 *   4. Dispatch payment-link SMS via dispatchSms.
 *   5. Return order_id + payment_url.
 *
 * Stripe/Telnyx mock modes flow through automatically when the
 * respective env keys are unset (see `_shared/stripe.ts` and
 * `_shared/telnyx.ts`).
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { computeOrderTotals, paymentLinkSms } from '../../../packages/shared/src/payment/index.ts';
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
import {
  validateTargetServeTime,
  type OperatingHoursRow,
} from '../_shared/serve-window.ts';
import { localDayOfWeek } from '../../../packages/shared/src/voice/hours.ts';

const ItemSchema = z.object({
  menu_item_id: z.string().min(1),
  name: z.string().min(1),
  base_price_cents: z.number().int().nonnegative(),
  quantity: z.number().int().min(1),
  line_total_cents: z.number().int().nonnegative(),
  notes: z.string().optional(),
  // Snapshot from `menu_items.is_alcohol` at add time. Optional with
  // false default so any pre-PR5 caller still parses; UI passes it.
  // Read by `finalize_cash_order` / `create_pending_card_order`
  // (migration 0025) into `order_items.is_alcohol` for kitchen badge
  // and customer-SMS clause.
  is_alcohol: z.boolean().optional().default(false),
  modifiers: z
    .array(
      z.object({
        modifier_option_id: z.string().min(1),
        modifier_group_id: z.string().min(1),
        group_name: z.string().min(1),
        option_name: z.string().min(1),
        price_delta_cents: z.number().int(),
      }),
    )
    .optional()
    .default([]),
});

const DeliveryAddressSchema = z.object({
  line1: z.string().min(1),
  line2: z.string().optional(),
  city: z.string().min(1),
  state: z.string().min(1),
  postal_code: z.string().min(1),
  instructions: z.string().optional(),
});

// Loose E.164 check — leading "+", 8-15 digits. Permissive on purpose;
// Telnyx will reject a truly malformed number when SMS goes out.
const E164 = /^\+\d{8,15}$/;
const DiscountTypeSchema = z.enum(['none', 'senior', 'veterans', 'custom']);

const RequestSchema = z.object({
  restaurant_id: z.string().min(1),
  location_id: z.string().min(1),
  payment_method: z.enum(['cash', 'card']),
  fulfillment: z.enum(['pickup', 'delivery']),
  // #458 — phone is optional for cash walk-ups. Empty string or null
  // coerces to null for walk-ups (no SMS dispatch).
  customer_phone: z.string().regex(E164).nullable().optional().or(z.literal(null)),
  customer_name: z.string().optional(),
  items: z.array(ItemSchema).min(1),
  delivery_address: DeliveryAddressSchema.optional(),
  notes: z.string().optional(),
  // #149 dine-in / pre-order metadata. `{ offset: true }` matches
  // what the admin Manual Order form posts (see comment on
  // ManualOrderSchema in apps/admin/src/lib/schemas.ts) and what
  // vapi_finalize_order accepts — same shape across order paths.
  // Server-side bounds (prep buffer, today's close cutoff,
  // 14-day ceiling, cross-day pass-through) live in the shared
  // `_shared/serve-window.ts` validator.
  target_serve_time: z.string().datetime({ offset: true }).optional(),
  table_number: z.string().min(1).max(40).optional(),
  discount_type: DiscountTypeSchema.optional().default('none'),
  discount_bps: z.number().int().min(0).max(10000).optional().default(0),
  discount_note: z.string().max(500).nullable().optional(),
});

type RequestBody = z.infer<typeof RequestSchema>;

/**
 * Write the optional dine-in metadata (`target_serve_time`,
 * `table_number`) onto the order after the finalize / pending-card
 * RPC has created it. Done as a follow-up UPDATE rather than
 * widening the SQL function signatures — these are non-financial
 * metadata and a brief gap before they land has no correctness
 * impact (kitchen + receipt code default to ASAP / no-table when
 * the columns are null). Failure here is non-fatal; logged so
 * recurring failures show up.
 */
async function persistDineInMetadata(
  service: ReturnType<typeof serviceClient>,
  orderId: string,
  body: RequestBody,
): Promise<void> {
  if (!body.target_serve_time && !body.table_number) return;
  const update: { target_serve_time?: string; table_number?: string } = {};
  if (body.target_serve_time) update.target_serve_time = body.target_serve_time;
  if (body.table_number) update.table_number = body.table_number;
  const { error } = await service.from('orders').update(update).eq('id', orderId);
  if (error) {
    console.error('[admin_create_manual_order] dine-in metadata update failed (non-fatal)', error);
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
    const body = parsed.data;

    const service = serviceClient();
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id, role')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', body.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    if (body.fulfillment === 'delivery' && !body.delivery_address) {
      return jsonResponse({
        status: 'validation_error',
        error: 'delivery_address_required',
        message: 'Delivery orders require an address.',
      });
    }

    // Load location + (optional) restaurant tz + today's hours.
    // Restaurant tz + hours are only needed when target_serve_time
    // is set, but parallelizing the queries keeps the per-create
    // latency flat — staff hit Save and the total wait is the
    // slowest of the three, not the sum.
    const needsServeTimeContext = Boolean(body.target_serve_time);
    const [locationRes, restaurantRes, hoursRes] = await Promise.all([
      service
        .from('locations')
        .select('id, tax_rate_bps, delivery_fee_cents, delivery_enabled')
        .eq('id', body.location_id)
        .eq('restaurant_id', body.restaurant_id)
        .single(),
      needsServeTimeContext
        ? service
            .from('restaurants')
            .select('timezone')
            .eq('id', body.restaurant_id)
            .single()
        : Promise.resolve({ data: null, error: null }),
      needsServeTimeContext
        ? service
            .from('operating_hours')
            .select('day_of_week, close_time, is_closed')
            .eq('location_id', body.location_id)
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (locationRes.error) throw locationRes.error;
    if (restaurantRes.error) throw restaurantRes.error;
    if (hoursRes.error) throw hoursRes.error;
    const location = locationRes.data;

    if (body.fulfillment === 'delivery' && !location.delivery_enabled) {
      return jsonResponse({
        status: 'validation_error',
        error: 'delivery_disabled',
        message: 'This location does not offer delivery.',
      });
    }

    // Validate target_serve_time using the shared serve-window
    // helper — same bounds + error codes + speakable copy as the
    // voice path, so the operator-facing UX matches what a customer
    // would hear from the agent.
    if (body.target_serve_time && restaurantRes.data && hoursRes.data) {
      const restaurantTz = restaurantRes.data.timezone;
      const nowDate = new Date();
      const todayDow = localDayOfWeek(nowDate, restaurantTz);
      const hoursToday: OperatingHoursRow | null =
        hoursRes.data.find((row) => row.day_of_week === todayDow) ?? null;
      const v = validateTargetServeTime(
        body.target_serve_time,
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
    }

    const subtotal = body.items.reduce((acc, i) => acc + i.line_total_cents, 0);
    const deliveryFee = body.fulfillment === 'delivery' ? location.delivery_fee_cents : 0;
    let totals;
    try {
      totals = computeOrderTotals({
        subtotal_cents: subtotal,
        tax_rate_bps: location.tax_rate_bps,
        delivery_fee_cents: deliveryFee,
        discount: {
          discount_type: body.discount_type,
          discount_bps: body.discount_bps,
          discount_note: body.discount_note,
        },
      });
    } catch (e) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'invalid_discount',
          message: e instanceof Error ? e.message : 'Invalid discount.',
        },
        422,
      );
    }

    const rpcArgs = {
      p_restaurant_id: body.restaurant_id,
      p_location_id: body.location_id,
      p_created_by_staff_id: staffRow.id,
      p_customer_phone: body.customer_phone,
      p_customer_name: body.customer_name ?? '',
      p_fulfillment: body.fulfillment,
      p_subtotal_cents: totals.subtotal_cents,
      p_tax_cents: totals.tax_cents,
      p_delivery_fee_cents: totals.delivery_fee_cents,
      p_total_cents: totals.total_cents,
      p_discount_type: totals.discount_type,
      p_discount_bps: totals.discount_bps,
      p_discount_cents: totals.discount_cents,
      p_discount_note: totals.discount_note,
      p_delivery_address: body.delivery_address ?? {},
      p_items: body.items.map((i, idx) => ({
        menu_item_id: i.menu_item_id,
        name: i.name,
        base_price_cents: i.base_price_cents,
        quantity: i.quantity,
        line_total_cents: i.line_total_cents,
        notes: i.notes ?? '',
        sort_order: idx,
        modifiers: i.modifiers,
        is_alcohol: i.is_alcohol,
      })),
      p_notes: body.notes ?? '',
    };

    // ---- Cash path ---------------------------------------------------
    if (body.payment_method === 'cash') {
      const { data: orderId, error: rpcErr } = await service.rpc(
        'finalize_cash_order',
        rpcArgs,
      );
      if (rpcErr) throw rpcErr;
      if (!orderId) throw new Error('finalize_cash_order returned no order_id');

      await persistDineInMetadata(service, orderId as string, body);

      return jsonResponse({
        status: 'ok',
        payment_method: 'cash',
        order_id: orderId,
        totals: {
          subtotal_cents: totals.subtotal_cents,
          discount_type: totals.discount_type,
          discount_bps: totals.discount_bps,
          discount_cents: totals.discount_cents,
          discount_note: totals.discount_note,
          discounted_subtotal_cents: totals.discounted_subtotal_cents,
          tax_cents: totals.tax_cents,
          delivery_fee_cents: totals.delivery_fee_cents,
          total_cents: totals.total_cents,
        },
      });
    }

    // ---- Card path ---------------------------------------------------
    //
    // Stripe Checkout Session creation is deferred to the tip-selection
    // page (`create_payment_session`, issue #91). We persist the order
    // and let the customer pick a tip on /p/<short_code>; the page
    // creates the Stripe session at that point and writes the session
    // id back. Until #91 lands, /p/<short_code> 404s — the SMS is
    // delivered with a working route only once both #90 and #91 ship.
    const { data: orderId, error: rpcErr } = await service.rpc(
      'create_pending_card_order',
      rpcArgs,
    );
    if (rpcErr) throw rpcErr;
    if (!orderId) throw new Error('create_pending_card_order returned no order_id');

    await persistDineInMetadata(service, orderId as string, body);

    const { data: orderRow, error: orderErr } = await service
      .from('orders')
      .select('payment_short_code')
      .eq('id', orderId as string)
      .single();
    if (orderErr) throw orderErr;
    if (!orderRow?.payment_short_code) {
      throw new Error('create_pending_card_order did not allocate a payment_short_code');
    }

    const { data: restaurant } = await service
      .from('restaurants')
      .select('name, display_name, slug')
      .eq('id', body.restaurant_id)
      .single();

    // The post-payment landing pages (`/orders/:id/paid` + `/cancel`)
    // and the tip-selection page (`/p/<short_code>`) are public admin-app
    // routes the customer hits without a session. They now serve on the
    // branded per-restaurant host <slug>.pay.dialtone.menu (#395) so the
    // SMS link visibly belongs to the restaurant; the apex/admin host
    // (customerBaseUrlForSlug fallback) still serves them for back-compat.
    const publicBaseUrl = customerBaseUrlForSlug(restaurant?.slug);
    const paymentUrl = `${publicBaseUrl}/p/${orderRow.payment_short_code}`;

    // The payment-link SMS can fail (provider outage) without failing
    // order creation — the order still exists at pending_payment with a
    // valid /p/<code> link. We report the outcome explicitly so the admin
    // UI can tell the operator the text didn't send (and to resend / share
    // the link manually) rather than silently appearing to succeed.
    // `delivered: false` is the signal the frontend gates on.
    //
    // #458 — skip SMS dispatch entirely for walk-ups (no phone provided).
    let sms_outcome:
      | { delivered: true; mode: 'live' | 'mock' }
      | { delivered: false; code: string | null; reason: string }
      | null = null;
    if (!body.customer_phone) {
      // Walk-up card order with no phone — no SMS link dispatch.
      console.log('[admin_create_manual_order] skipping SMS for walk-up (no phone)', orderId);
    } else {
      try {
        const smsBody = paymentLinkSms({
          restaurant_name: restaurant?.display_name ?? restaurant?.name ?? 'Your order',
          payment_url: paymentUrl,
        });
        const outcome = await dispatchSms(service, {
          restaurant_id: body.restaurant_id,
          to: body.customer_phone,
          body: smsBody,
          purpose: 'payment_link',
          order_id: orderId as string,
        });
        sms_outcome = { delivered: true, mode: outcome.mode };
      } catch (e) {
        // Order creation already succeeded (graceful degradation, #362) —
        // surface *why* the text didn't send so the operator can fix the
        // number / retry rather than guessing (#425).
        console.error('[admin_create_manual_order_sms_failed]', e);
        const { code, reason } = describeSmsFailure(e);
        sms_outcome = { delivered: false, code, reason };
      }
    }

    return jsonResponse({
      status: 'ok',
      payment_method: 'card',
      order_id: orderId,
      payment_url: paymentUrl,
      payment_short_code: orderRow.payment_short_code,
      sms_outcome,
      totals: {
        subtotal_cents: totals.subtotal_cents,
        discount_type: totals.discount_type,
        discount_bps: totals.discount_bps,
        discount_cents: totals.discount_cents,
        discount_note: totals.discount_note,
        discounted_subtotal_cents: totals.discounted_subtotal_cents,
        tax_cents: totals.tax_cents,
        delivery_fee_cents: totals.delivery_fee_cents,
        total_cents: totals.total_cents,
      },
    });
  } catch (e) {
    return serverError('admin_create_manual_order_failed', e);
  }
});
