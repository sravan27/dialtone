/**
 * stripe_connect_start — owner-gated Stripe Connect (Standard) onboarding (#302).
 *
 * Creates the restaurant's Standard connected account on first connect
 * (requesting card_payments + transfers; card_present is NOT a Connect
 * capability — see _shared/stripe.ts createConnectAccount, TTP-021c-v),
 * persists `restaurants.stripe_account_id`, then mints a
 * single-use hosted-onboarding Account Link and returns its URL. The admin
 * Settings → Payments page redirects the owner to that URL.
 *
 * Completion is NOT inferred from the return redirect (which fires even if the
 * owner bails mid-flow) — `stripe_onboarding_complete` is flipped by the
 * `account.updated` webhook + the `stripe_connect_status` retrieve.
 *
 * Auth: caller must be an active `owner` of the target restaurant — connecting
 * a bank account is a financial/legal action; managers cannot. Auth-first /
 * schema-second.
 *
 * Input:  `{ restaurant_id: uuid }`
 * Output: `{ status: 'ok', url: string, account_id: string }`
 * Errors: 401 unauthorized · 403 forbidden (not owner) · 500 Stripe/DB failure
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { optionalEnv, requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import {
  StripeAccountMissingError,
  createAccountLink,
  createConnectAccount,
  retrieveConnectAccount,
} from '../_shared/stripe.ts';
import { serviceClient } from '../_shared/supabase.ts';

const InputSchema = z.object({
  // .min(1), not .uuid(): tenant IDs in this system (seed + Al's Place) are
  // all-same-digit UUIDs that fail RFC-4122 variant checks. Matches the
  // restaurant_id convention in admin_invite_staff.
  restaurant_id: z.string().min(1),
});

function adminBaseUrl(): string {
  const base = optionalEnv('DIALTONE_ADMIN_BASE_URL') ?? 'https://admin.dialtone.menu';
  return base.replace(/\/$/, '');
}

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

    // Owner-only scope check.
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
      .select('stripe_account_id')
      .eq('id', restaurant_id)
      .single();
    if (restaurantErr || !restaurant) return serverError('restaurant_not_found', restaurantErr);

    // Create the Standard account on first connect; reuse thereafter so a
    // half-finished onboarding resumes instead of orphaning accounts.
    let accountId = restaurant.stripe_account_id;
    if (accountId) {
      // Self-heal: if the stored account was deleted in Stripe (operator
      // started over), drop the stale id and fall through to creating a
      // fresh one instead of failing on the Account Link.
      try {
        await retrieveConnectAccount(accountId);
      } catch (e) {
        if (e instanceof StripeAccountMissingError) {
          accountId = null;
          const { error: clearErr } = await service
            .from('restaurants')
            .update({ stripe_account_id: null, stripe_onboarding_complete: false })
            .eq('id', restaurant_id);
          if (clearErr) throw clearErr;
        } else {
          throw e;
        }
      }
    }
    if (!accountId) {
      const created = await createConnectAccount({
        restaurantId: restaurant_id,
        email: userRes.user.email ?? undefined,
      });
      accountId = created.account.id;
      const { error: updErr } = await service
        .from('restaurants')
        .update({ stripe_account_id: accountId })
        .eq('id', restaurant_id);
      if (updErr) throw updErr;
    }

    const base = adminBaseUrl();
    const link = await createAccountLink({
      accountId,
      refreshUrl: `${base}/settings/payments?connect=refresh`,
      returnUrl: `${base}/settings/payments?connect=return`,
    });

    return jsonResponse({ status: 'ok', url: link.url, account_id: accountId });
  } catch (err) {
    console.error('[stripe_connect_start]', err);
    return serverError('stripe_connect_start_failed', err);
  }
});
