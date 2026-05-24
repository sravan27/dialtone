/**
 * carrier_accept_quote — admin-callable Edge Function.
 *
 * Converts a DoorDash quote into a real delivery. After PR B's
 * `_shared/carrier.ts` extract, the actual accept logic + DB
 * transitions live in `acceptCarrierDelivery`; this function is the
 * admin-auth wrapper around it. The public `/p/<short_code>` payment
 * flow calls the same helper from `create_payment_session`.
 *
 * Side effects (via helper): INSERT or UPDATE one `carrier_deliveries`
 * row to status='accepted'. Idempotent on (order_id, provider).
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { acceptCarrierDelivery } from '../_shared/carrier.ts';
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
  external_delivery_id: z.string().min(1).max(192),
  tip_cents: z.number().int().nonnegative().optional(),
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
    const body = parsed.data;

    const service = serviceClient();

    const { data: order, error: orderErr } = await service
      .from('orders')
      .select('id, restaurant_id, restaurants!inner(carrier_markup_bps)')
      .eq('id', body.order_id)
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

    const outcome = await acceptCarrierDelivery(service, {
      order_id: body.order_id,
      external_delivery_id: body.external_delivery_id,
      tip_cents: body.tip_cents ?? 0,
      markup_bps: order.restaurants.carrier_markup_bps,
    });

    return jsonResponse({
      status: 'ok',
      mode: outcome.mode,
      delivery: outcome.delivery,
    });
  } catch (e) {
    return serverError('carrier_accept_quote_failed', e);
  }
});
