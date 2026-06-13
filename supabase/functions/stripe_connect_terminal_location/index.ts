/**
 * stripe_connect_terminal_location — owner-gated Terminal Location setup (#302, TTP-021d).
 *
 * Creates a Stripe Terminal Location on the restaurant's connected account and
 * writes its id to `locations.stripe_terminal_location_id`. A Terminal Location
 * is the last per-account gate before Tap to Pay can mint reader tokens —
 * `pos_connection_token` 404s `not_configured` until this id is set.
 *
 * The Location is created on the CONNECTED account (Stripe-Account header,
 * Direct-charge model — the restaurant owns its readers). Idempotent: if the
 * location already has a `stripe_terminal_location_id`, returns it untouched.
 *
 * Auth: caller must be an active `owner` of the target restaurant — this is
 * account-setup, same bar as `stripe_connect_start`. Auth-first / schema-second.
 *
 * Input:  `{ restaurant_id: string, location_id?: uuid }`
 *   - location_id omitted → the restaurant's primary active location (or first).
 * Output: `{ status: 'ok', terminal_location_id, location_id, already_configured }`
 * Errors: 401 unauthorized · 403 forbidden (not owner) · 409 not_connected
 *         (no stripe_account_id yet) · 404 location not found · 422
 *         address_incomplete · 500 Stripe/DB failure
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
import { createTerminalLocation } from '../_shared/stripe.ts';
import { serviceClient } from '../_shared/supabase.ts';

const InputSchema = z.object({
  // .min(1), not .uuid(): tenant IDs in this system are all-same-digit UUIDs
  // that fail RFC-4122 variant checks. Matches stripe_connect_start.
  restaurant_id: z.string().min(1),
  // Real per-row location ids come from gen_random_uuid(), so .uuid() is fine here.
  location_id: z.string().uuid().optional(),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    // Auth-first.
    const authHeader = req.headers.get('authorization');
    if (!authHeader) return jsonResponse({ status: 'unauthorized' }, 401);
    const authed = createClient<Database>(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_ANON_KEY'),
      { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } },
    );
    const { data: userRes, error: userErr } = await authed.auth.getUser();
    if (userErr || !userRes.user) return jsonResponse({ status: 'unauthorized' }, 401);

    const parsed = InputSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { restaurant_id, location_id } = parsed.data;

    const service = serviceClient();

    // Owner-only scope check (account setup, same bar as stripe_connect_start).
    const { data: caller, error: callerErr } = await service
      .from('staff')
      .select('role')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (callerErr) throw callerErr;
    if (!caller || caller.role !== 'owner') return jsonResponse({ status: 'forbidden' }, 403);

    const { data: restaurant, error: restaurantErr } = await service
      .from('restaurants')
      .select('name, stripe_account_id')
      .eq('id', restaurant_id)
      .single();
    if (restaurantErr || !restaurant) return serverError('restaurant_not_found', restaurantErr);
    if (!restaurant.stripe_account_id) {
      // Must connect (create the account) before a Location can hang off it.
      return jsonResponse(
        { status: 'not_connected', message: 'Connect Stripe before setting up a reader location.' },
        409,
      );
    }

    // Resolve the location: explicit id, else the primary active one (then first).
    let locationQuery = service
      .from('locations')
      .select('id, name, address_line1, address_line2, city, state, postal_code, country, stripe_terminal_location_id')
      .eq('restaurant_id', restaurant_id);
    locationQuery = location_id
      ? locationQuery.eq('id', location_id)
      : locationQuery.eq('is_active', true).order('is_primary', { ascending: false }).order('id');
    const { data: locations, error: locErr } = await locationQuery.limit(1);
    if (locErr) throw locErr;
    const location = locations?.[0];
    if (!location) return jsonResponse({ status: 'not_found', message: 'Location not found.' }, 404);

    // Idempotent: a Location already exists for this row — return it, don't
    // create a second (Stripe locations aren't idempotent by external key).
    if (location.stripe_terminal_location_id) {
      return jsonResponse({
        status: 'ok',
        terminal_location_id: location.stripe_terminal_location_id,
        location_id: location.id,
        already_configured: true,
      });
    }

    // Stripe Terminal requires a postal address. Surface exactly what's missing
    // so the operator can fix it on the Locations form rather than hit a 500.
    const missing: string[] = [];
    if (!location.address_line1) missing.push('address_line1');
    if (!location.city) missing.push('city');
    if (!location.state) missing.push('state');
    if (!location.postal_code) missing.push('postal_code');
    if (missing.length > 0) {
      return jsonResponse(
        { status: 'address_incomplete', message: `Location address is missing: ${missing.join(', ')}.`, missing },
        422,
      );
    }

    const created = await createTerminalLocation({
      displayName: `${restaurant.name} — ${location.name}`,
      address: {
        line1: location.address_line1 as string,
        line2: location.address_line2 ?? undefined,
        city: location.city as string,
        state: location.state as string,
        postalCode: location.postal_code as string,
        country: location.country ?? 'US',
      },
      connectedAccountId: restaurant.stripe_account_id,
    });

    const { error: updErr } = await service
      .from('locations')
      .update({ stripe_terminal_location_id: created.id })
      .eq('id', location.id);
    if (updErr) throw updErr;

    return jsonResponse({
      status: 'ok',
      terminal_location_id: created.id,
      location_id: location.id,
      already_configured: false,
    });
  } catch (err) {
    console.error('[stripe_connect_terminal_location]', err);
    return serverError('stripe_connect_terminal_location_failed', err);
  }
});
