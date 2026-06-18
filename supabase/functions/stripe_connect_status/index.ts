/**
 * stripe_connect_status — owner/manager read of Stripe Connect onboarding
 * state (#302). Retrieves the connected account from Stripe, syncs
 * `restaurants.stripe_onboarding_complete`, and reports capability state so
 * the admin Settings → Payments page can show "Connected" + Tap-to-Pay
 * readiness without waiting for the `account.updated` webhook.
 *
 * Auth: active `owner` or `manager` of the target restaurant. Read-only —
 * managers may view payment status even though only owners can start/continue
 * onboarding. Auth-first / schema-second.
 *
 * Input:  `{ restaurant_id: uuid }`
 * Output: `{ status: 'ok', connected: boolean, account_id?, charges_enabled?,
 *            payouts_enabled?, details_submitted?, onboarding_complete?,
 *            card_payments? }`
 *
 * NOTE: `card_payments` (not `card_present`) is the capability that gates
 * Terminal / Tap to Pay. `card_present` is a PaymentMethod *type*, not a Connect
 * capability — Stripe doesn't expose it as one — so reporting it always read
 * 'unrequested' and the readiness badge never lit. See TTP-021c.
 * Errors: 401 unauthorized · 403 forbidden · 500 Stripe/DB failure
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
import { StripeAccountMissingError, retrieveConnectAccount } from '../_shared/stripe.ts';
import { serviceClient } from '../_shared/supabase.ts';

const InputSchema = z.object({
  // .min(1), not .uuid(): tenant IDs in this system (seed + Al's Place) are
  // all-same-digit UUIDs that fail RFC-4122 variant checks. Matches the
  // restaurant_id convention in admin_invite_staff.
  restaurant_id: z.string().min(1),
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
    const { restaurant_id } = parsed.data;

    const service = serviceClient();

    // Owner or manager may view payment status.
    const { data: caller, error: callerErr } = await service
      .from('staff')
      .select('role')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (callerErr) throw callerErr;
    if (!caller || (caller.role !== 'owner' && caller.role !== 'manager')) {
      return jsonResponse({ status: 'forbidden' }, 403);
    }

    const { data: restaurant, error: restaurantErr } = await service
      .from('restaurants')
      .select('stripe_account_id, stripe_onboarding_complete')
      .eq('id', restaurant_id)
      .single();
    if (restaurantErr || !restaurant) return serverError('restaurant_not_found', restaurantErr);

    if (!restaurant.stripe_account_id) {
      return jsonResponse({ status: 'ok', connected: false });
    }

    const outcome = await retrieveConnectAccount(restaurant.stripe_account_id).catch(
      (e: unknown) => {
        if (e instanceof StripeAccountMissingError) return null;
        throw e;
      },
    );
    if (outcome === null) {
      // The connected account was deleted in Stripe (operator started over).
      // Self-heal: drop the stale reference so the page resets to a clean
      // "not connected" state and the next Connect mints a fresh account.
      const { error: clearErr } = await service
        .from('restaurants')
        .update({ stripe_account_id: null, stripe_onboarding_complete: false })
        .eq('id', restaurant_id);
      if (clearErr) throw clearErr;
      return jsonResponse({ status: 'ok', connected: false, reset: true });
    }
    const { account } = outcome;
    // Require payouts_enabled too — an account can have charges_enabled while
    // payouts are blocked (bank verification pending), and "Connected" must not
    // imply the restaurant can actually receive its money.
    const onboardingComplete =
      account.charges_enabled && account.payouts_enabled && account.details_submitted;

    // Keep the persisted flag in sync so other surfaces (and the webhook's
    // eventual delivery) agree without a second round-trip.
    if (onboardingComplete !== restaurant.stripe_onboarding_complete) {
      const { error: updErr } = await service
        .from('restaurants')
        .update({ stripe_onboarding_complete: onboardingComplete })
        .eq('id', restaurant_id);
      if (updErr) throw updErr;
    }

    return jsonResponse({
      status: 'ok',
      connected: true,
      account_id: account.id,
      charges_enabled: account.charges_enabled,
      payouts_enabled: account.payouts_enabled,
      details_submitted: account.details_submitted,
      onboarding_complete: onboardingComplete,
      card_payments: account.capabilities['card_payments'] ?? 'unrequested',
    });
  } catch (err) {
    console.error('[stripe_connect_status]', err);
    return serverError('stripe_connect_status_failed', err);
  }
});
