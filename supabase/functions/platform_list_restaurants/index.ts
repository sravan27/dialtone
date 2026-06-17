/**
 * platform_list_restaurants — platform-admin view of restaurants, tiers,
 * operational toggles, and sparse entitlement overrides.
 *
 * Auth: caller must be listed in platform_admins. Uses service_role after
 * that check because platform admins are not tenant staff rows and do not
 * get a tenant RLS bypass in #455's foundation model.
 */

import {
  handlePreflight,
  jsonResponse,
  serverError,
} from '../_shared/http.ts';
import { requirePlatformAdmin } from '../_shared/platform-admin.ts';
import { serviceClient } from '../_shared/supabase.ts';

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    const auth = await requirePlatformAdmin(req);
    if (!auth.ok) return auth.response;

    const service = serviceClient();
    const { data: restaurants, error: restaurantsErr } = await service
      .from('restaurants')
      .select(`
        id,
        name,
        display_name,
        slug,
        tier,
        trial_ends_at,
        is_active,
        timezone,
        beverage_console_enabled,
        sms_status_updates,
        tap_to_pay_enabled,
        voice_discount_enabled,
        voice_agent_tone,
        voice_agent_name,
        voice_id,
        created_at,
        updated_at
      `)
      .order('name', { ascending: true });
    if (restaurantsErr) throw restaurantsErr;

    const { data: overrides, error: overridesErr } = await service
      .from('restaurant_entitlement_overrides')
      .select('restaurant_id, feature_key, enabled, updated_at, updated_by')
      .order('feature_key', { ascending: true });
    if (overridesErr) throw overridesErr;

    return jsonResponse({
      status: 'ok',
      restaurants: restaurants ?? [],
      overrides: overrides ?? [],
    });
  } catch (err) {
    return serverError('platform_list_restaurants_failed', err, {
      fn: 'platform_list_restaurants',
    });
  }
});
