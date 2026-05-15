/**
 * Menu normalization — takes the flat query results from Supabase and
 * produces the nested structure the voice agent consumes via `get_menu`.
 *
 * Filtering rules (per PRD + Vapi prompt contract):
 *   - Categories: `is_active = true` only
 *   - Items: `is_available = true AND is_active = true` (86'd items hidden)
 *   - Items: `is_alcohol = true` items are hidden when the restaurant's
 *     `alcohol_enabled = false`. The agent literally doesn't see them in
 *     its tool catalog, so it can't be coaxed into pitching alcohol on a
 *     restaurant that isn't licensed.
 *   - Modifier groups: `is_active = true` only
 *   - Modifier options: `is_available = true AND is_active = true` only
 *
 * Sort rules: everything is emitted in `sort_order` ascending, matching
 * how the admin UI orders things.
 */

import type {
  Menu,
  MenuCategory,
  MenuItem,
  MenuModifierGroup,
  MenuModifierOption,
} from './types.ts';

interface RawCategory {
  id: string;
  name: string;
  description: string | null;
  sort_order: number;
  is_active: boolean;
}

interface RawItem {
  id: string;
  category_id: string;
  name: string;
  description: string | null;
  base_price_cents: number;
  sort_order: number;
  is_available: boolean;
  is_active: boolean;
  is_alcohol: boolean;
}

interface RawGroup {
  id: string;
  menu_item_id: string;
  name: string;
  description: string | null;
  is_required: boolean;
  min_selections: number;
  max_selections: number;
  sort_order: number;
  is_active: boolean;
}

interface RawOption {
  id: string;
  modifier_group_id: string;
  name: string;
  price_delta_cents: number;
  is_default: boolean;
  is_available: boolean;
  is_active: boolean;
  sort_order: number;
}

export interface RawMenuData {
  restaurant_id: string;
  /**
   * Master gate for alcohol items. When false, `normalizeMenu` filters
   * out `is_alcohol=true` items entirely — the agent's tool catalog
   * doesn't include them, so the LLM literally cannot offer alcohol on
   * a restaurant that isn't licensed.
   */
  alcohol_enabled: boolean;
  categories: readonly RawCategory[];
  items: readonly RawItem[];
  modifier_groups: readonly RawGroup[];
  modifier_options: readonly RawOption[];
}

function bySortOrder<T extends { sort_order: number }>(a: T, b: T): number {
  return a.sort_order - b.sort_order;
}

export function normalizeMenu(raw: RawMenuData): Menu {
  const optionsByGroup = new Map<string, MenuModifierOption[]>();
  for (const opt of raw.modifier_options) {
    if (!opt.is_available || !opt.is_active) continue;
    // #166 — drop "None" options before the agent ever sees them.
    // The voice prompt was reading them aloud ("your options are
    // none, eel sauce, or ponzu") which is awkward and confusing.
    // Filtering server-side is more reliable than a prompt rule
    // (LLM compliance varies and adjacent rules get diluted per
    // feedback_prompt_rule_dilution.md). The existing cart-readback
    // filter in cart.ts stays as belt-and-suspenders for any
    // historical orders that already have "None" persisted.
    //
    // Trade-off: an optional group that ONLY has "None" + one real
    // option becomes a single-option group post-filter. That's
    // fine — the customer either picks the real option or doesn't
    // pick anything (empty modifier array = same outcome as "None").
    if (opt.name.trim().toLowerCase() === 'none') continue;
    const list = optionsByGroup.get(opt.modifier_group_id) ?? [];
    list.push({
      id: opt.id,
      name: opt.name,
      price_delta_cents: opt.price_delta_cents,
      is_default: opt.is_default,
      is_available: opt.is_available,
      sort_order: opt.sort_order,
    });
    optionsByGroup.set(opt.modifier_group_id, list);
  }
  for (const list of optionsByGroup.values()) list.sort(bySortOrder);

  const groupsByItem = new Map<string, MenuModifierGroup[]>();
  for (const g of raw.modifier_groups) {
    if (!g.is_active) continue;
    const list = groupsByItem.get(g.menu_item_id) ?? [];
    list.push({
      id: g.id,
      name: g.name,
      description: g.description,
      is_required: g.is_required,
      min_selections: g.min_selections,
      max_selections: g.max_selections,
      sort_order: g.sort_order,
      options: optionsByGroup.get(g.id) ?? [],
    });
    groupsByItem.set(g.menu_item_id, list);
  }
  for (const list of groupsByItem.values()) list.sort(bySortOrder);

  const itemsByCategory = new Map<string, MenuItem[]>();
  for (const it of raw.items) {
    if (!it.is_available || !it.is_active) continue;
    if (it.is_alcohol && !raw.alcohol_enabled) continue;
    const list = itemsByCategory.get(it.category_id) ?? [];
    list.push({
      id: it.id,
      name: it.name,
      description: it.description,
      base_price_cents: it.base_price_cents,
      sort_order: it.sort_order,
      is_available: it.is_available,
      is_alcohol: it.is_alcohol,
      modifier_groups: groupsByItem.get(it.id) ?? [],
    });
    itemsByCategory.set(it.category_id, list);
  }
  for (const list of itemsByCategory.values()) list.sort(bySortOrder);

  const categories: MenuCategory[] = [];
  for (const c of raw.categories) {
    if (!c.is_active) continue;
    const items = itemsByCategory.get(c.id);
    if (!items || items.length === 0) continue;
    categories.push({
      id: c.id,
      name: c.name,
      description: c.description,
      sort_order: c.sort_order,
      items,
    });
  }
  categories.sort(bySortOrder);

  return { restaurant_id: raw.restaurant_id, categories };
}

export function menuSummary(menu: Menu): string {
  return menu.categories.map((c) => c.name).join(', ');
}

export function filterMenuByCategory(menu: Menu, categoryName: string | undefined): Menu {
  if (!categoryName) return menu;
  const normalized = categoryName.trim().toLowerCase();
  return {
    restaurant_id: menu.restaurant_id,
    categories: menu.categories.filter((c) => c.name.toLowerCase() === normalized),
  };
}
