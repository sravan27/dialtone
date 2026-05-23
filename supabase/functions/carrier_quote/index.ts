/**
 * carrier_quote — admin-callable Edge Function.
 *
 * Returns a DoorDash Drive quote for a customer delivery: fee, ETAs,
 * and a 5-minute window during which the quote can be accepted. Phase
 * 2 (#309) — read-only, no DB writes, no charges. Phase 3 (#310)
 * adds the corresponding `carrier_accept_quote` that converts a quote
 * into a live delivery.
 *
 * Auth: caller must be an active staff member of the target restaurant
 * (mirrors `admin_create_manual_order`). Pickup address + business
 * phone are resolved from the location/restaurant rows; the caller
 * only supplies dropoff details + order value.
 *
 * Mock mode: when `DOORDASH_DEVELOPER_ID` / `_KEY_ID` /
 * `_SIGNING_SECRET` are unset, the client returns a deterministic
 * mock quote (fee 599 cents) so admin + voice paths work end-to-end
 * without DoorDash sandbox credentials. Set `DOORDASH_MOCK_MODE=never`
 * to harden for production deployment.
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

const DropoffSchema = z.object({
  address: z.string().min(1),
  business_name: z.string().optional(),
  phone_number: z.string().min(1),
  instructions: z.string().max(500).optional(),
});

const RequestSchema = z.object({
  restaurant_id: z.string().min(1),
  location_id: z.string().min(1),
  external_delivery_id: z.string().min(1).max(192),
  dropoff: DropoffSchema,
  order_value_cents: z.number().int().nonnegative(),
  pickup_time: z.string().datetime({ offset: true }).optional(),
  tip_cents: z.number().int().nonnegative().optional(),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    // Auth-first / schema-second (#136 convention).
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

    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', body.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    // Use maybeSingle() on the location lookup so a (location_id,
    // restaurant_id) mismatch surfaces as a clean 404 instead of
    // cascading to a 500 via .single()'s PGRST116. Caller-side error
    // (wrong location_id or cross-tenant request) — they get a useful
    // status, not an opaque server_error.
    const [locationRes, restaurantRes] = await Promise.all([
      service
        .from('locations')
        .select('id, address_line1, address_line2, city, state, postal_code, delivery_enabled')
        .eq('id', body.location_id)
        .eq('restaurant_id', body.restaurant_id)
        .maybeSingle(),
      service
        .from('restaurants')
        .select('name, display_name, phone_number')
        .eq('id', body.restaurant_id)
        .single(),
    ]);
    if (locationRes.error) throw locationRes.error;
    if (restaurantRes.error) throw restaurantRes.error;
    if (!locationRes.data) {
      return jsonResponse(
        {
          status: 'not_found',
          error: 'location_not_found',
          message: 'Location not found for the supplied restaurant.',
        },
        404,
      );
    }
    const location = locationRes.data;
    const restaurant = restaurantRes.data;

    if (!location.delivery_enabled) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'delivery_disabled',
          message: 'This location does not offer delivery.',
        },
        422,
      );
    }
    if (!location.address_line1 || !location.city || !location.state || !location.postal_code) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'pickup_address_incomplete',
          message: 'Restaurant location is missing required address fields.',
        },
        422,
      );
    }
    if (!restaurant.phone_number) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'pickup_phone_missing',
          message: 'Restaurant has no phone number on file.',
        },
        422,
      );
    }

    const pickupAddress = formatAddress(
      location.address_line1,
      location.address_line2,
      location.city,
      location.state,
      location.postal_code,
    );

    const credentials = readDoorDashCredentials();
    const mockMode = (optionalEnv('DOORDASH_MOCK_MODE') ?? 'auto') as 'auto' | 'never';
    const carrier = createDoorDashClient({ credentials, mockMode });

    const outcome = await carrier.quote({
      external_delivery_id: body.external_delivery_id,
      pickup: {
        address: pickupAddress,
        business_name: restaurant.display_name ?? restaurant.name,
        phone_number: restaurant.phone_number,
      },
      dropoff: {
        address: body.dropoff.address,
        business_name: body.dropoff.business_name,
        phone_number: body.dropoff.phone_number,
        instructions: body.dropoff.instructions,
      },
      order_value_cents: body.order_value_cents,
      pickup_time: body.pickup_time,
      tip_cents: body.tip_cents,
    });

    return jsonResponse({
      status: 'ok',
      mode: outcome.mode,
      quote: outcome.quote,
    });
  } catch (e) {
    return serverError('carrier_quote_failed', e);
  }
});

function formatAddress(
  line1: string,
  line2: string | null,
  city: string,
  state: string,
  postal: string,
): string {
  const head = line2 ? `${line1}, ${line2}` : line1;
  return `${head}, ${city}, ${state} ${postal}`;
}

function readDoorDashCredentials(): DoorDashCredentials | undefined {
  const developer_id = optionalEnv('DOORDASH_DEVELOPER_ID');
  const key_id = optionalEnv('DOORDASH_KEY_ID');
  const signing_secret = optionalEnv('DOORDASH_SIGNING_SECRET');
  if (!developer_id || !key_id || !signing_secret) return undefined;
  return { developer_id, key_id, signing_secret };
}
