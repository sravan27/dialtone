/**
 * carrier_accept_quote — admin-callable Edge Function (PR A, Phase 3).
 *
 * Converts a DoorDash quote (returned by `carrier_quote`) into a real
 * delivery. DoorDash locks the driver tip at this step per their
 * documented contract — there's no "update tip later" endpoint. The
 * caller supplies the tip in cents alongside `external_delivery_id`
 * and the target order.
 *
 * Auth: caller must be an active staff member of the order's
 * restaurant. Service-role internal callers (e.g. stripe_webhook in PR
 * B post-charge) go through this same function with a service_role
 * JWT — only the auth-check shape differs.
 *
 * Side effects: inserts one `carrier_deliveries` row at status
 * 'accepted' (or whatever DoorDash returns). Idempotent on
 * (order_id, provider) — repeat calls return the existing row without
 * re-calling DoorDash.
 *
 * Mock mode: when DoorDash credentials are unset, returns a
 * deterministic mock acceptance (fee=599c). Markup math still runs.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import {
  createDoorDashClient,
  type DoorDashCredentials,
} from '../../../packages/shared/src/carrier/doordash/client.ts';
import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { optionalEnv, requireEnv } from '../_shared/env.ts';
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

    // Look up the order so we have the restaurant_id for the staff check
    // and the markup_bps for the fee math.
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

    // Active staff of the order's restaurant?
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', order.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    // Idempotency: if a carrier_delivery already exists for this
    // (order, provider), return it instead of re-calling DoorDash.
    // Caller retries on network blips and admin double-clicks become
    // safe — DoorDash never sees the duplicate accept.
    const { data: existing, error: existingErr } = await service
      .from('carrier_deliveries')
      .select('*')
      .eq('order_id', body.order_id)
      .eq('provider', 'doordash')
      .maybeSingle();
    if (existingErr) throw existingErr;
    if (existing) {
      return jsonResponse({
        status: 'ok',
        mode: 'replay',
        delivery: existing,
      });
    }

    const credentials = readDoorDashCredentials();
    const mockMode = (optionalEnv('DOORDASH_MOCK_MODE') ?? 'auto') as 'auto' | 'never';
    const carrier = createDoorDashClient({ credentials, mockMode });

    const outcome = await carrier.acceptQuote({
      external_delivery_id: body.external_delivery_id,
      tip_cents: body.tip_cents,
    });

    const markup_bps = order.restaurants.carrier_markup_bps;
    const actual_fee_cents = outcome.delivery.fee_cents;
    const marked_up_fee_cents = markupCents(actual_fee_cents, markup_bps);

    const { data: inserted, error: insertErr } = await service
      .from('carrier_deliveries')
      .insert({
        order_id: body.order_id,
        provider: 'doordash',
        external_delivery_id: outcome.delivery.external_delivery_id,
        status: outcome.delivery.delivery_status,
        actual_fee_cents,
        marked_up_fee_cents,
        tip_cents: body.tip_cents ?? 0,
        // Currency is already lowercased by parseAcceptResponse for
        // consistent storage casing.
        currency: outcome.delivery.currency,
        dasher_name: outcome.delivery.dasher_name,
        dasher_phone: outcome.delivery.dasher_phone,
        tracking_url: outcome.delivery.tracking_url,
        pickup_eta: outcome.delivery.pickup_time_estimated,
        dropoff_eta: outcome.delivery.dropoff_time_estimated,
        raw_payload: outcome.delivery as unknown as Record<string, unknown>,
      })
      .select('*')
      .single();

    // TOCTOU: between the SELECT-existing check above and this INSERT,
    // a concurrent request could win the race. The UNIQUE (provider,
    // external_delivery_id) constraint catches it (Postgres 23505).
    // We then re-SELECT and return the winning row so the loser sees
    // mode='replay' instead of a 500. The DoorDash call we already
    // made is wasted but DoorDash's own idempotency on external_delivery_id
    // means no duplicate delivery was created on their side.
    if (insertErr) {
      const code = (insertErr as { code?: string }).code;
      if (code === '23505') {
        const { data: raced } = await service
          .from('carrier_deliveries')
          .select('*')
          .eq('provider', 'doordash')
          .eq('external_delivery_id', outcome.delivery.external_delivery_id)
          .maybeSingle();
        if (raced) {
          return jsonResponse({ status: 'ok', mode: 'replay', delivery: raced });
        }
      }
      throw insertErr;
    }

    return jsonResponse({
      status: 'ok',
      mode: outcome.mode,
      delivery: inserted,
    });
  } catch (e) {
    return serverError('carrier_accept_quote_failed', e);
  }
});

/**
 * Customer-facing fee = round(actual_fee_cents * (10000 + markup_bps) / 10000).
 * `Math.round` matches the cart-math convention so IEEE-754 drift doesn't
 * leak a fractional cent into the order total (would 400 from Stripe).
 */
function markupCents(actualCents: number, markupBps: number): number {
  return Math.round((actualCents * (10000 + markupBps)) / 10000);
}

function readDoorDashCredentials(): DoorDashCredentials | undefined {
  const developer_id = optionalEnv('DOORDASH_DEVELOPER_ID');
  const key_id = optionalEnv('DOORDASH_KEY_ID');
  const signing_secret = optionalEnv('DOORDASH_SIGNING_SECRET');
  if (!developer_id || !key_id || !signing_secret) return undefined;
  return { developer_id, key_id, signing_secret };
}
