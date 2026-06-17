export const RESTAURANT_TIERS = ['pilot', 'starter', 'pro', 'enterprise'] as const;

export type RestaurantTier = (typeof RESTAURANT_TIERS)[number];

export const FEATURE_KEYS = [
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
] as const;

export type FeatureKey = (typeof FEATURE_KEYS)[number];

const BASE_FEATURES: readonly FeatureKey[] = [
  'voice_ordering',
  'menu_hours_dashboard',
  'kitchen_display',
  'sms_payment_links',
  'manual_order_entry',
];

const STARTER_FEATURES: readonly FeatureKey[] = [
  ...BASE_FEATURES,
  'hours_per_category',
  'order_history_exports',
];

const PRO_FEATURES: readonly FeatureKey[] = [
  ...STARTER_FEATURES,
  'returning_caller_recognition',
  'specials_sale_pricing',
  'modifiers_addons',
  'doordash_delivery',
  'reservations',
  'reservation_timeline',
  'custom_voice_personality',
  'knowledge_base',
  'beverage_console',
];

export const TIER_FEATURES: Record<RestaurantTier, ReadonlySet<FeatureKey>> = {
  pilot: new Set(BASE_FEATURES),
  starter: new Set(STARTER_FEATURES),
  pro: new Set(PRO_FEATURES),
  enterprise: new Set([...PRO_FEATURES, 'multi_location', 'sso_rbac']),
};

export type EntitlementRestaurant = {
  tier?: RestaurantTier | null;
};

export type EntitlementOverrideRow = {
  feature_key: string;
  enabled: boolean;
};

export type EntitlementOverrideMap = Partial<Record<FeatureKey, boolean>>;

export function isRestaurantTier(value: unknown): value is RestaurantTier {
  return typeof value === 'string' && RESTAURANT_TIERS.includes(value as RestaurantTier);
}

export function isFeatureKey(value: unknown): value is FeatureKey {
  return typeof value === 'string' && FEATURE_KEYS.includes(value as FeatureKey);
}

export function normalizeTier(tier: RestaurantTier | null | undefined): RestaurantTier {
  return isRestaurantTier(tier) ? tier : 'pilot';
}

export function entitlementOverridesFromRows(
  rows: readonly EntitlementOverrideRow[] | null | undefined,
): EntitlementOverrideMap {
  const overrides: EntitlementOverrideMap = {};
  for (const row of rows ?? []) {
    if (!isFeatureKey(row.feature_key)) continue;
    overrides[row.feature_key] = row.enabled;
  }
  return overrides;
}

function isOverrideRows(
  overrides: EntitlementOverrideMap | readonly EntitlementOverrideRow[] | null | undefined,
): overrides is readonly EntitlementOverrideRow[] {
  return Array.isArray(overrides);
}

export function isEntitled(
  restaurant: EntitlementRestaurant,
  featureKey: FeatureKey,
  overrides?: EntitlementOverrideMap | readonly EntitlementOverrideRow[] | null,
): boolean {
  const overrideMap = isOverrideRows(overrides)
    ? entitlementOverridesFromRows(overrides)
    : overrides;
  const override = overrideMap?.[featureKey];
  if (override !== undefined) return override;
  return TIER_FEATURES[normalizeTier(restaurant.tier)].has(featureKey);
}

export function isFeatureActive(
  restaurant: EntitlementRestaurant,
  featureKey: FeatureKey,
  options: {
    overrides?: EntitlementOverrideMap | readonly EntitlementOverrideRow[] | null;
    operatorEnabled?: boolean | null;
  } = {},
): boolean {
  return isEntitled(restaurant, featureKey, options.overrides) && (options.operatorEnabled ?? true);
}
