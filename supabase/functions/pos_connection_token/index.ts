/**
 * pos_connection_token — Stripe Terminal connection token for POS app
 *
 * JWT-gated (staff role). Mints a Terminal connection token scoped to the
 * restaurant's Stripe Terminal location on their connected account. The
 * POS app uses this token to initialize the Terminal SDK and connect to
 * the device NFC reader (Tap to Pay on iPhone / Android).
 *
 * Flow:
 *   1. Staff calls pos_connection_token in the POS app (JWT authenticated).
 *   2. We verify staff membership + Tap to Pay feature enabled.
 *   3. We fetch the location's stripe_terminal_location_id from the DB.
 *   4. We call Stripe Terminal API to mint a connection token on the
 *      connected account (Stripe-Account header).
 *   5. Return `{ secret: "cpt_..." }` to the app.
 *
 * Auth: JWT-gated (staff role, any staff at the restaurant).
 *
 * Input: `{ location_id?: uuid }`
 *   - If omitted, uses the primary location (or the first one if ambiguous).
 *   - If provided, must belong to the restaurant + have tap_to_pay_enabled=true.
 *
 * Output: `{ secret: string }`
 *   - The Stripe Terminal connection token.
 *
 * Errors:
 *   - 401: Missing or invalid JWT
 *   - 403: Feature not enabled (tap_to_pay_enabled=false)
 *   - 404: Location not found or not connected (no stripe_account_id)
 *   - 500: Stripe API failure
 *
 * See: https://stripe.com/docs/terminal/references/api#create-connection-token
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { createTerminalConnectionToken } from '../_shared/stripe.ts';
import { serviceClient } from '../_shared/supabase.ts';

const InputSchema = z.object({
  location_id: z.string().uuid().optional(),
});

interface ConnectionTokenResponse {
  secret: string;
}

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    // Auth-first: verify JWT before parsing body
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

    // Parse body
    const parsed = InputSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { location_id } = parsed.data;

    const service = serviceClient();

    // Verify staff membership (no role check yet; any active staff OK)
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('restaurant_id')
      .eq('user_id', userRes.user.id)
      .eq('is_active', true)
      .single();
    if (staffErr || !staffRow) return jsonResponse({ status: 'unauthorized' }, 401);

    const restaurantId = staffRow.restaurant_id;

    // Check Tap to Pay enabled
    const { data: restaurantRow, error: restaurantErr } = await service
      .from('restaurants')
      .select('tap_to_pay_enabled, stripe_account_id')
      .eq('id', restaurantId)
      .single();
    if (restaurantErr || !restaurantRow) {
      return serverError('Restaurant not found');
    }
    if (!restaurantRow.tap_to_pay_enabled) {
      return jsonResponse(
        { status: 'feature_disabled', error: 'Tap to Pay is not enabled for this restaurant' },
        403,
      );
    }
    if (!restaurantRow.stripe_account_id) {
      return jsonResponse(
        {
          status: 'not_connected',
          error: 'Restaurant has not completed Stripe Connect onboarding',
        },
        403,
      );
    }

    // Resolve location
    let resolvedLocationId = location_id;
    if (!resolvedLocationId) {
      // Use primary location (order by id, take first)
      const { data: locations, error: locErr } = await service
        .from('locations')
        .select('id')
        .eq('restaurant_id', restaurantId)
        .order('id')
        .limit(1);
      if (locErr || !locations || locations.length === 0) {
        return jsonResponse({ status: 'not_found', error: 'No locations found' }, 404);
      }
      resolvedLocationId = locations[0].id;
    }

    // Verify location belongs to restaurant + has Terminal location set up
    const { data: locationRow, error: locationErr } = await service
      .from('locations')
      .select('stripe_terminal_location_id')
      .eq('id', resolvedLocationId)
      .eq('restaurant_id', restaurantId)
      .single();
    if (locationErr || !locationRow) {
      return jsonResponse({ status: 'not_found', error: 'Location not found' }, 404);
    }
    if (!locationRow.stripe_terminal_location_id) {
      return jsonResponse(
        {
          status: 'not_configured',
          error: 'Location does not have a Stripe Terminal location configured',
        },
        404,
      );
    }

    const token = await createTerminalConnectionToken(
      { locationId: locationRow.stripe_terminal_location_id },
      { connectedAccountId: restaurantRow.stripe_account_id },
    );

    return jsonResponse({ secret: token.token.secret });
  } catch (err) {
    console.error('[pos_connection_token]', err);
    return serverError('pos_connection_token_failed', err);
  }
});
