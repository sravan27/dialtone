/**
 * admin_retry_carrier_dispatch — admin-facing recovery endpoint for
 * paid delivery orders where the post-charge carrier accept never
 * succeeded (see #326 inversion).
 *
 * Stuck-state shape (after #326):
 *   - orders.status = 'paid'
 *   - orders.fulfillment = 'delivery'
 *   - carrier_deliveries: either null (page-load quote never ran) OR
 *     status='quote' (accept call failed in stripe_webhook handler)
 *
 * Admin clicks Retry → this function calls retryCarrierDispatch
 * (defined in _shared/carrier.ts), which builds a quote if needed
 * and accepts. The acceptCarrierDelivery helper still owns the
 * quote-expiry retry path (#319 + #321).
 *
 * Auth: caller must be active staff at the order's restaurant.
 *
 * Idempotent: if the carrier_deliveries row is already past 'quote'
 * (the previous accept succeeded after all, or a webhook reconciled
 * the state), returns mode='no_op' so the admin UI can hide the
 * Retry banner without surfacing an error.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { retryCarrierDispatch } from '../_shared/carrier.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';

const RequestSchema = z.object({
  order_id: z.string().uuid(),
});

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
    const { order_id } = parsed.data;

    const service = serviceClient();

    // Look up the order's restaurant for the cross-tenant staff check.
    const { data: order, error: orderErr } = await service
      .from('orders')
      .select('id, restaurant_id')
      .eq('id', order_id)
      .maybeSingle();
    if (orderErr) throw orderErr;
    if (!order) {
      return jsonResponse(
        { status: 'not_found', error: 'order_not_found', message: 'Order not found.' },
        404,
      );
    }

    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', order.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    const outcome = await retryCarrierDispatch(service, order_id);

    return jsonResponse({
      status: 'ok',
      mode: outcome.mode,
      delivery: outcome.delivery,
    });
  } catch (e) {
    return serverError('admin_retry_carrier_dispatch_failed', e);
  }
});
