import { describe, expect, it } from 'vitest';

import { RIVAL_RAMEN_ID, SUIS_SUSHI_ID, serviceClient, signInAs } from './helpers';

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
});
