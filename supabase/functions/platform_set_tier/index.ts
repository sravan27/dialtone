/**
 * platform_set_tier — platform-admin tier + trial date update.
 *
 * Auth: caller must be listed in platform_admins. This endpoint is the
 * service-role write boundary for platform-owned entitlement tier state.
 */

import { z } from 'zod';

import { RESTAURANT_TIERS } from '../../../packages/shared/src/entitlements.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { requirePlatformAdmin } from '../_shared/platform-admin.ts';
import { serviceClient } from '../_shared/supabase.ts';

const RequestSchema = z.object({
  restaurant_id: z.string().min(1),
  tier: z.enum(RESTAURANT_TIERS),
  trial_ends_at: z.string().datetime({ offset: true }).nullable().optional(),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    const auth = await requirePlatformAdmin(req);
    if (!auth.ok) return auth.response;

    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { restaurant_id, tier, trial_ends_at } = parsed.data;
    const service = serviceClient();
    const update = trial_ends_at === undefined ? { tier } : { tier, trial_ends_at };
    const { data, error } = await service
      .from('restaurants')
      .update(update)
      .eq('id', restaurant_id)
      .select('id, name, display_name, slug, tier, trial_ends_at, updated_at')
      .single();
    if (error) throw error;

    return jsonResponse({ status: 'ok', restaurant: data });
  } catch (err) {
    return serverError('platform_set_tier_failed', err, { fn: 'platform_set_tier' });
  }
});
