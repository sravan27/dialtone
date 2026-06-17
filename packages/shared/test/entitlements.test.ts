import { describe, expect, it } from 'vitest';

import {
  FEATURE_KEYS,
  TIER_FEATURES,
  entitlementOverridesFromRows,
  isEntitled,
  isFeatureActive,
  isFeatureKey,
  isRestaurantTier,
  normalizeTier,
  type FeatureKey,
  type RestaurantTier,
} from '../src/entitlements';

const matrix: Record<RestaurantTier, FeatureKey[]> = {
  pilot: [
    'voice_ordering',
    'menu_hours_dashboard',
    'kitchen_display',
    'sms_payment_links',
    'manual_order_entry',
  ],
  starter: [
    'voice_ordering',
    'menu_hours_dashboard',
    'kitchen_display',
    'sms_payment_links',
    'manual_order_entry',
    'hours_per_category',
    'order_history_exports',
  ],
  pro: [
    'voice_ordering',
    'menu_hours_dashboard',
    'kitchen_display',
    'sms_payment_links',
    'manual_order_entry',
    'hours_per_category',
    'order_history_exports',
    'returning_caller_recognition',
    'specials_sale_pricing',
    'modifiers_addons',
    'doordash_delivery',
    'reservations',
    'reservation_timeline',
    'custom_voice_personality',
    'knowledge_base',
    'beverage_console',
  ],
  enterprise: [
    'voice_ordering',
    'menu_hours_dashboard',
    'kitchen_display',
    'sms_payment_links',
    'manual_order_entry',
    'hours_per_category',
    'order_history_exports',
    'returning_caller_recognition',
    'specials_sale_pricing',
    'modifiers_addons',
    'doordash_delivery',
    'reservations',
    'reservation_timeline',
    'custom_voice_personality',
    'knowledge_base',
    'beverage_console',
    'multi_location',
    'sso_rbac',
  ],
};

describe('entitlements', () => {
  it('matches the #455 tier matrix exactly', () => {
    for (const [tier, features] of Object.entries(matrix) as Array<[RestaurantTier, FeatureKey[]]>) {
      expect([...TIER_FEATURES[tier]].sort()).toEqual([...features].sort());
    }
  });

  it('keeps FEATURE_KEYS aligned with the matrix', () => {
    const featuresInMatrix = new Set(Object.values(matrix).flat());
    expect([...featuresInMatrix].sort()).toEqual([...FEATURE_KEYS].sort());
  });

  it('normalizes missing or unknown tiers to pilot', () => {
    expect(normalizeTier(null)).toBe('pilot');
    expect(normalizeTier(undefined)).toBe('pilot');
    expect(isRestaurantTier('pro')).toBe(true);
    expect(isRestaurantTier('standard')).toBe(false);
  });

  it('checks default tier entitlements', () => {
    expect(isEntitled({ tier: 'pilot' }, 'voice_ordering')).toBe(true);
    expect(isEntitled({ tier: 'pilot' }, 'knowledge_base')).toBe(false);
    expect(isEntitled({ tier: 'starter' }, 'order_history_exports')).toBe(true);
    expect(isEntitled({ tier: 'starter' }, 'reservations')).toBe(false);
    expect(isEntitled({ tier: 'pro' }, 'beverage_console')).toBe(true);
    expect(isEntitled({ tier: 'enterprise' }, 'multi_location')).toBe(true);
  });

  it('applies sparse overrides before tier defaults', () => {
    expect(isEntitled({ tier: 'starter' }, 'knowledge_base', { knowledge_base: true })).toBe(true);
    expect(isEntitled({ tier: 'pro' }, 'beverage_console', { beverage_console: false })).toBe(false);
  });

  it('normalizes override rows and ignores unknown feature keys', () => {
    const overrides = entitlementOverridesFromRows([
      { feature_key: 'knowledge_base', enabled: true },
      { feature_key: 'typo_feature', enabled: true },
    ]);
    expect(overrides).toEqual({ knowledge_base: true });
    expect(isFeatureKey('knowledge_base')).toBe(true);
    expect(isFeatureKey('typo_feature')).toBe(false);
  });

  it('requires entitlement and operator toggle to be true for active features', () => {
    expect(isFeatureActive({ tier: 'pro' }, 'reservations', { operatorEnabled: true })).toBe(true);
    expect(isFeatureActive({ tier: 'pro' }, 'reservations', { operatorEnabled: false })).toBe(false);
    expect(isFeatureActive({ tier: 'starter' }, 'reservations', { operatorEnabled: true })).toBe(false);
    expect(
      isFeatureActive(
        { tier: 'starter' },
        'reservations',
        { operatorEnabled: true, overrides: { reservations: true } },
      ),
    ).toBe(true);
  });
});
