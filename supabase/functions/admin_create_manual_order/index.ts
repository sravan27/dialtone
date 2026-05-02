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
import { paymentLinkSms } from '../../../packages/shared/src/payment/index.ts';
import { optionalEnv, requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { createCheckoutSession } from '../_shared/stripe.ts';
import { dispatchSms } from '../_shared/sms.ts';

const ItemSchema = z.object({
  menu_item_id: z.string().min(1),
  name: z.string().min(1),
  base_price_cents: z.number().int().nonnegative(),
  quantity: z.number().int().min(1),
  line_total_cents: z.number().int().nonnegative(),
  notes: z.string().optional(),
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

const RequestSchema = z.object({
  restaurant_id: z.string().min(1),
  location_id: z.string().min(1),
  payment_method: z.enum(['cash', 'card']),
  fulfillment: z.enum(['pickup', 'delivery']),
  customer_phone: z.string().min(1),
  customer_name: z.string().optional(),
  items: z.array(ItemSchema).min(1),
  delivery_address: DeliveryAddressSchema.optional(),
  notes: z.string().optional(),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const body = parsed.data;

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

    const { data: location, error: locErr } = await service
      .from('locations')
      .select('id, tax_rate_bps, delivery_fee_cents, delivery_enabled')
      .eq('id', body.location_id)
      .eq('restaurant_id', body.restaurant_id)
      .single();
    if (locErr) throw locErr;

    if (body.fulfillment === 'delivery' && !location.delivery_enabled) {
      return jsonResponse({
        status: 'validation_error',
        error: 'delivery_disabled',
        message: 'This location does not offer delivery.',
      });
    }

    const subtotal = body.items.reduce((acc, i) => acc + i.line_total_cents, 0);
    const tax = Math.round((subtotal * location.tax_rate_bps) / 10000);
    const deliveryFee = body.fulfillment === 'delivery' ? location.delivery_fee_cents : 0;
    const total = subtotal + tax + deliveryFee;

    const rpcArgs = {
      p_restaurant_id: body.restaurant_id,
      p_location_id: body.location_id,
      p_created_by_staff_id: staffRow.id,
      p_customer_phone: body.customer_phone,
      p_customer_name: body.customer_name ?? '',
      p_fulfillment: body.fulfillment,
      p_subtotal_cents: subtotal,
      p_tax_cents: tax,
      p_delivery_fee_cents: deliveryFee,
      p_total_cents: total,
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

      return jsonResponse({
        status: 'ok',
        payment_method: 'cash',
        order_id: orderId,
        totals: {
          subtotal_cents: subtotal,
          tax_cents: tax,
          delivery_fee_cents: deliveryFee,
          total_cents: total,
        },
      });
    }

    // ---- Card path ---------------------------------------------------
    const { data: orderId, error: rpcErr } = await service.rpc(
      'create_pending_card_order',
      rpcArgs,
    );
    if (rpcErr) throw rpcErr;
    if (!orderId) throw new Error('create_pending_card_order returned no order_id');

    const { data: restaurant } = await service
      .from('restaurants')
      .select('name')
      .eq('id', body.restaurant_id)
      .single();

    // The post-payment landing pages (`/orders/:id/paid` + `/cancel`)
    // live in the admin app, served from admin.dialtone.menu — they
    // need to be public so customers without an admin session can land
    // on them after Stripe Checkout, but the routes belong to the
    // admin Vite bundle (NOT the marketing site at dialtone.menu,
    // which has no /orders/... routes). Default reflects that. Set
    // DIALTONE_PUBLIC_BASE_URL to override (e.g. for staging).
    const publicBaseUrl =
      optionalEnv('DIALTONE_PUBLIC_BASE_URL') ?? 'https://admin.dialtone.menu';

    const checkout = await createCheckoutSession({
      restaurant_id: body.restaurant_id,
      restaurant_name: restaurant?.name ?? 'your order',
      order_id: orderId as string,
      customer_phone: body.customer_phone,
      items: body.items.map((i) => ({
        name: formatLineName(i.name, i.modifiers),
        quantity: i.quantity,
        // line_total = unit * quantity in our math, so the division is
        // mathematically integer. Math.round guards against IEEE-754
        // drift — Stripe rejects fractional cents with a 400.
        unit_amount_cents: Math.round(i.line_total_cents / i.quantity),
      })),
      tax_cents: tax,
      delivery_fee_cents: deliveryFee,
      success_url: `${publicBaseUrl}/orders/${orderId}/paid`,
      cancel_url: `${publicBaseUrl}/orders/${orderId}/cancel`,
    });

    const { error: patchErr } = await service
      .from('orders')
      .update({
        stripe_checkout_session_id: checkout.session.id,
        stripe_payment_url: checkout.session.url,
      })
      .eq('id', orderId as string);
    if (patchErr) throw patchErr;

    let sms_outcome: { mode: 'live' | 'mock' } | null = null;
    try {
      const smsBody = paymentLinkSms({
        restaurant_name: restaurant?.name ?? 'Your order',
        total_cents: total,
        payment_url: checkout.session.url,
      });
      const outcome = await dispatchSms(service, {
        restaurant_id: body.restaurant_id,
        to: body.customer_phone,
        body: smsBody,
        purpose: 'payment_link',
        order_id: orderId as string,
      });
      sms_outcome = { mode: outcome.mode };
    } catch (e) {
      console.error('[admin_create_manual_order_sms_failed]', e);
    }

    return jsonResponse({
      status: 'ok',
      payment_method: 'card',
      order_id: orderId,
      payment_url: checkout.session.url,
      stripe_mode: checkout.mode,
      sms_outcome,
      totals: {
        subtotal_cents: subtotal,
        tax_cents: tax,
        delivery_fee_cents: deliveryFee,
        total_cents: total,
      },
    });
  } catch (e) {
    return serverError('admin_create_manual_order_failed', e);
  }
});

function formatLineName(
  name: string,
  modifiers: ReadonlyArray<{ option_name: string }>,
): string {
  const mods = modifiers
    .map((m) => m.option_name)
    .filter((n) => n.toLowerCase() !== 'none');
  if (mods.length === 0) return name;
  return `${name} (${mods.join(', ')})`;
}
