/**
 * platform_set_override — platform-admin sparse entitlement override write.
 *
 * `enabled: true|false` upserts an override. `enabled: null` deletes the row,
 * returning the restaurant to the tier default for that feature.
 */

import { z } from 'zod';

import { FEATURE_KEYS } from '../../../packages/shared/src/entitlements.ts';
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
  feature_key: z.enum(FEATURE_KEYS),
  enabled: z.boolean().nullable(),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    const auth = await requirePlatformAdmin(req);
    if (!auth.ok) return auth.response;

    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { restaurant_id, feature_key, enabled } = parsed.data;
    const service = serviceClient();

    if (enabled === null) {
      const { error } = await service
        .from('restaurant_entitlement_overrides')
        .delete()
        .eq('restaurant_id', restaurant_id)
        .eq('feature_key', feature_key);
      if (error) throw error;
      return jsonResponse({ status: 'ok', override: null });
    }

    const { data, error } = await service
      .from('restaurant_entitlement_overrides')
      .upsert(
        {
          restaurant_id,
          feature_key,
          enabled,
          updated_by: auth.userId,
        },
        { onConflict: 'restaurant_id,feature_key' },
      )
      .select('restaurant_id, feature_key, enabled, updated_at, updated_by')
      .single();
    if (error) throw error;

    return jsonResponse({ status: 'ok', override: data });
  } catch (err) {
    return serverError('platform_set_override_failed', err, { fn: 'platform_set_override' });
  }
});
