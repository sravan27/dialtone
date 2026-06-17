import { describe, expect, it } from 'vitest';

import { anonClient, RIVAL_RAMEN_ID, SUIS_SUSHI_ID, serviceClient, signInAs } from './helpers';

const FUNCTIONS_BASE = process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';

async function accessTokenFor(email: string): Promise<string> {
  const { data, error } = await anonClient.auth.signInWithPassword({
    email,
    password: 'DevPassword1!',
  });
  if (error ?? !data.session) {
    throw new Error(`accessTokenFor(${email}) failed: ${error?.message ?? 'no session'}`);
  }
  return data.session.access_token;
}

async function callPlatformFn<T>(
  name: string,
  token: string,
  body: Record<string, unknown> = {},
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

describe('entitlements foundation (#455)', () => {
  it('backfills seeded restaurants to a behavior-preserving tier', async () => {
    const { data, error } = await serviceClient
      .from('restaurants')
      .select('id, tier, trial_ends_at')
      .in('id', [SUIS_SUSHI_ID, RIVAL_RAMEN_ID]);

    expect(error).toBeNull();
    expect(data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: SUIS_SUSHI_ID, tier: 'pro', trial_ends_at: null }),
        expect.objectContaining({ id: RIVAL_RAMEN_ID, tier: 'pro', trial_ends_at: null }),
      ]),
    );
  });

  it('lets tenant staff read only their own entitlement overrides', async () => {
    await serviceClient.from('restaurant_entitlement_overrides').upsert([
      { restaurant_id: SUIS_SUSHI_ID, feature_key: 'knowledge_base', enabled: true },
      { restaurant_id: RIVAL_RAMEN_ID, feature_key: 'knowledge_base', enabled: true },
    ]);

    try {
      const suiOwner = await signInAs('owner@suissushi.test');
      const { data, error } = await suiOwner
        .from('restaurant_entitlement_overrides')
        .select('restaurant_id, feature_key, enabled')
        .eq('feature_key', 'knowledge_base')
        .order('restaurant_id');

      expect(error).toBeNull();
      expect(data).toEqual([
        { restaurant_id: SUIS_SUSHI_ID, feature_key: 'knowledge_base', enabled: true },
      ]);

      const { error: insertError } = await suiOwner
        .from('restaurant_entitlement_overrides')
        .insert({ restaurant_id: SUIS_SUSHI_ID, feature_key: 'beverage_console', enabled: true });
      expect(insertError).not.toBeNull();
    } finally {
      await serviceClient
        .from('restaurant_entitlement_overrides')
        .delete()
        .in('restaurant_id', [SUIS_SUSHI_ID, RIVAL_RAMEN_ID])
        .eq('feature_key', 'knowledge_base');
      await serviceClient
        .from('restaurant_entitlement_overrides')
        .delete()
        .eq('restaurant_id', SUIS_SUSHI_ID)
        .eq('feature_key', 'beverage_console');
    }
  });

  it('exposes platform-admin membership only through the helper', async () => {
    const { data: userId, error: lookupError } = await serviceClient
      .rpc('lookup_auth_user_by_email', { p_email: 'owner@suissushi.test' });
    expect(lookupError).toBeNull();
    expect(userId).toEqual(expect.any(String));

    await serviceClient.from('platform_admins').insert({ user_id: userId as string });

    try {
      const platformAdmin = await signInAs('owner@suissushi.test');
      const nonAdmin = await signInAs('owner@rivalramen.test');

      const { data: isAdmin, error: adminError } = await platformAdmin.rpc('is_platform_admin');
      expect(adminError).toBeNull();
      expect(isAdmin).toBe(true);

      const { data: isNonAdmin, error: nonAdminError } = await nonAdmin.rpc('is_platform_admin');
      expect(nonAdminError).toBeNull();
      expect(isNonAdmin).toBe(false);

      const { data: directRead, error: directReadError } = await platformAdmin
        .from('platform_admins')
        .select('user_id');
      expect(directRead).toBeNull();
      expect(directReadError).not.toBeNull();
      expect(directReadError?.code).toBe('42501');
    } finally {
      await serviceClient.from('platform_admins').delete().eq('user_id', userId as string);
    }
  });

  it('lets a platform-admin-only user list restaurants and manage tier/overrides', async () => {
    const platformToken = await accessTokenFor('platform@dialtone.test');
    const nonAdminToken = await accessTokenFor('owner@rivalramen.test');

    const denied = await callPlatformFn<{ status: string }>('platform_list_restaurants', nonAdminToken);
    expect(denied.status).toBe(403);
    expect(denied.json.status).toBe('forbidden');

    const list = await callPlatformFn<{
      status: string;
      restaurants: Array<{ id: string; tier: string; trial_ends_at: string | null }>;
      overrides: Array<{ restaurant_id: string; feature_key: string; enabled: boolean }>;
    }>('platform_list_restaurants', platformToken);
    expect(list.status).toBe(200);
    expect(list.json.restaurants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: SUIS_SUSHI_ID }),
        expect.objectContaining({ id: RIVAL_RAMEN_ID }),
      ]),
    );

    const original = list.json.restaurants.find((row) => row.id === RIVAL_RAMEN_ID);
    expect(original).toBeTruthy();

    try {
      const tierUpdate = await callPlatformFn<{
        status: string;
        restaurant: { id: string; tier: string; trial_ends_at: string | null };
      }>('platform_set_tier', platformToken, {
        restaurant_id: RIVAL_RAMEN_ID,
        tier: 'starter',
        trial_ends_at: '2026-07-01T00:00:00.000Z',
      });
      expect(tierUpdate.status).toBe(200);
      expect(tierUpdate.json.restaurant).toMatchObject({
        id: RIVAL_RAMEN_ID,
        tier: 'starter',
      });
      expect(new Date(tierUpdate.json.restaurant.trial_ends_at!).toISOString()).toBe(
        '2026-07-01T00:00:00.000Z',
      );

      const override = await callPlatformFn<{
        status: string;
        override: { restaurant_id: string; feature_key: string; enabled: boolean; updated_by: string };
      }>('platform_set_override', platformToken, {
        restaurant_id: RIVAL_RAMEN_ID,
        feature_key: 'beverage_console',
        enabled: true,
      });
      expect(override.status).toBe(200);
      expect(override.json.override).toMatchObject({
        restaurant_id: RIVAL_RAMEN_ID,
        feature_key: 'beverage_console',
        enabled: true,
      });

      const reset = await callPlatformFn<{ status: string; override: null }>(
        'platform_set_override',
        platformToken,
        {
          restaurant_id: RIVAL_RAMEN_ID,
          feature_key: 'beverage_console',
          enabled: null,
        },
      );
      expect(reset.status).toBe(200);
      expect(reset.json.override).toBeNull();

      const { data: overrideRows } = await serviceClient
        .from('restaurant_entitlement_overrides')
        .select('feature_key')
        .eq('restaurant_id', RIVAL_RAMEN_ID)
        .eq('feature_key', 'beverage_console');
      expect(overrideRows).toEqual([]);
    } finally {
      await serviceClient
        .from('restaurants')
        .update({
          tier: original!.tier as 'pilot' | 'starter' | 'pro' | 'enterprise',
          trial_ends_at: original!.trial_ends_at,
        })
        .eq('id', RIVAL_RAMEN_ID);
      await serviceClient
        .from('restaurant_entitlement_overrides')
        .delete()
        .eq('restaurant_id', RIVAL_RAMEN_ID)
        .eq('feature_key', 'beverage_console');
    }
  });
});
