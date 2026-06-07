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

import { wallClockIn } from './hours.ts';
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
  /**
   * Optional serving-hours window in restaurant-local time. Both null
   * or both set (enforced by `menu_categories_serving_hours_chk`).
   * When set, `normalizeMenu` drops the category if `now` falls
   * outside the window — see `isCategoryServingNow` below.
   */
  serving_start_time?: string | null;
  serving_end_time?: string | null;
}

interface RawItem {
  id: string;
  category_id: string;
  name: string;
  description: string | null;
  /** #420 — optional phonetic respelling for TTS; null = read name as written. */
  spoken_name?: string | null;
  base_price_cents: number;
  sort_order: number;
  is_available: boolean;
  is_active: boolean;
  is_alcohol: boolean;
  /**
   * #245 — optional discounted price for daily specials. When set
   * (and < base_price_cents per the DB check constraint), the
   * `effective_price` resolved by normalizeMenu is the discounted
   * price; `base_price_cents` on the output preserves the regular
   * price so callers can render "regularly $X, on special for $Y".
   * The cart snapshots the effective price at add_item_to_order time.
   */
  special_price_cents?: number | null;
  /** #148 — per-item fulfillment eligibility. Default true on existing rows. */
  dine_in_eligible?: boolean;
  pickup_eligible?: boolean;
  delivery_eligible?: boolean;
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

/**
 * Per-category serving-hours gate (#211). A category with both
 * `serving_start_time` and `serving_end_time` set is available only
 * while `now` (in restaurant-local time) falls inside the window.
 * Null on either column = always-available (current behavior).
 *
 * Handles a cross-midnight window (e.g. late-night menu 22:00 → 02:00)
 * via the same start/end comparison `isOpenNow` uses for operating
 * hours: if `endM <= startM` the window wraps past midnight.
 *
 * When `now` or `timeZone` is undefined (callers from contexts without
 * a tz, e.g. some unit tests), returns true so the category isn't
 * accidentally dropped — the gate is opt-in.
 */
export function isCategoryServingNow(
  category: Pick<RawCategory, 'serving_start_time' | 'serving_end_time'>,
  now: Date | undefined,
  timeZone: string | undefined,
): boolean {
  if (!category.serving_start_time || !category.serving_end_time) return true;
  if (!now || !timeZone) return true;
  const wall = wallClockIn(now, timeZone);
  const minutesNow = wall.hour * 60 + wall.minute;
  const [sh, sm] = category.serving_start_time.split(':').map((n) => Number.parseInt(n, 10));
  const [eh, em] = category.serving_end_time.split(':').map((n) => Number.parseInt(n, 10));
  const startM = (sh ?? 0) * 60 + (sm ?? 0);
  const endM = (eh ?? 0) * 60 + (em ?? 0);
  if (endM === startM) return false; // identical bounds — treat as zero-length, never serving
  if (endM < startM) {
    return minutesNow >= startM || minutesNow < endM;
  }
  return minutesNow >= startM && minutesNow < endM;
}

export interface NormalizeMenuOptions {
  /** Current instant; required to apply the per-category serving-hours gate. */
  now?: Date;
  /** Restaurant IANA timezone; required to apply the per-category serving-hours gate. */
  timeZone?: string;
  /**
   * #148 — when set, items with `<fulfillment>_eligible = false` are
   * excluded from the output. The agent literally can't see or add them.
   * Omitting this option disables the filter (no items hidden by eligibility).
   */
  fulfillment?: import('./types.ts').Fulfillment;
}

export function normalizeMenu(raw: RawMenuData, options: NormalizeMenuOptions = {}): Menu {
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
    // #148 — per-item fulfillment eligibility filter. When a fulfillment is
    // known, drop items that can't be ordered on that path. Default true on
    // existing rows so the migration is safe (nothing disappears unless an
    // operator explicitly unchecks an eligibility box).
    if (options.fulfillment === 'pickup' && it.pickup_eligible === false) continue;
    if (options.fulfillment === 'dine_in' && it.dine_in_eligible === false) continue;
    if (options.fulfillment === 'delivery' && it.delivery_eligible === false) continue;
    // #245 — per-item pricing override. When special_price_cents is
    // set (DB check constraint guarantees it's < base_price_cents),
    // the effective price is the discount; original_price_cents
    // carries the regular price so the agent can surface "regularly
    // $X, on special for $Y". When unset, effective = base, original
    // = null (no marketing copy to add).
    const hasSpecial =
      typeof it.special_price_cents === 'number' && it.special_price_cents !== null;
    const effectivePrice = hasSpecial ? it.special_price_cents! : it.base_price_cents;
    const originalPrice = hasSpecial ? it.base_price_cents : null;
    const list = itemsByCategory.get(it.category_id) ?? [];
    list.push({
      id: it.id,
      name: it.name,
      spoken_name: it.spoken_name ?? null,
      description: it.description,
      base_price_cents: effectivePrice,
      original_price_cents: originalPrice,
      sort_order: it.sort_order,
      is_available: it.is_available,
      is_alcohol: it.is_alcohol,
      dine_in_eligible: it.dine_in_eligible ?? true,
      pickup_eligible: it.pickup_eligible ?? true,
      delivery_eligible: it.delivery_eligible ?? true,
      modifier_groups: groupsByItem.get(it.id) ?? [],
    });
    itemsByCategory.set(it.category_id, list);
  }
  for (const list of itemsByCategory.values()) list.sort(bySortOrder);

  const categories: MenuCategory[] = [];
  for (const c of raw.categories) {
    if (!c.is_active) continue;
    if (!isCategoryServingNow(c, options.now, options.timeZone)) continue;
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

/**
 * Normalize a menu-item name for comparison: lowercase, drop a leading
 * "the ", collapse any non-alphanumeric runs to single spaces, trim.
 * "The California Roll!" -> "california roll".
 */
export function normalizeItemName(name: string): string {
  return name
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Resolve a spoken item name (e.g. what the agent passes to
 * lookup_knowledge) to a menu_item id, for #294 item-scoped retrieval.
 *
 * Deliberately CONSERVATIVE: returns an id only on a UNIQUE
 * normalized-exact match. Zero matches, or an ambiguous multi-match,
 * returns null — the caller then falls back to un-scoped retrieval
 * (today's behavior) rather than risk scoping to the wrong item, which
 * would wrongly exclude the correct general/other-item sources.
 */
export function resolveMenuItemId(
  items: ReadonlyArray<{ id: string; name: string }>,
  query: string | null | undefined,
): string | null {
  if (!query) return null;
  const q = normalizeItemName(query);
  if (q === '') return null;
  const matches = items.filter((i) => normalizeItemName(i.name) === q);
  return matches.length === 1 ? matches[0].id : null;
}

/**
 * #184 / #245 — convention name for the daily-specials category.
 * KEPT FOR BACKWARDS-COMPATIBILITY ONLY. As of #245, the specials
 * announcement is driven by per-item `special_price_cents` overrides,
 * not by a convention-named category. Operators who still organize
 * their menu around a "Today's Specials" category can keep it — the
 * agent treats it like any other category. The name doesn't affect
 * which items get announced.
 *
 * @deprecated since #245 — specials detection is now per-item.
 *   Will be removed once no test/seed references remain.
 */
export const SPECIALS_CATEGORY_NAME = "Today's Specials";

const MAX_SPOKEN_SPECIALS = 3;

/**
 * Build the spoken summary the voice agent reads in the opening turn
 * (#184, rewritten for #245). Scans every item in every category for
 * ones currently on special — i.e. items whose `original_price_cents`
 * is non-null (set by `normalizeMenu` when the underlying row has
 * `special_price_cents` configured). The category an item lives in
 * is irrelevant; one item per row, one source of truth.
 *
 * Returns null when no items are on special, so the caller falls
 * through to the no-specials greeting unchanged. Cap at 3 items
 * spoken; overflow appends "plus a few more — ask me about specials."
 * Reading 8 items aloud feels stilted and tanks the prompt-cost
 * benefit of the announcement.
 *
 * "Plus" not "and" because the Oxford-comma list already ends with
 * "...and the C for 3 dollars" — chaining "and a few more" produces
 * back-to-back "and"s that TTS doesn't separate cleanly even with
 * the em-dash pause hint.
 *
 * Item-side filtering (is_available, is_active, alcohol gate, serving
 * hours) is already done by `normalizeMenu`, so we trust the menu
 * shape here and just collect items with the special-marker set.
 */
export function formatSpecialsSummary(menu: Menu): string | null {
  const specials: MenuItem[] = [];
  for (const category of menu.categories) {
    for (const item of category.items) {
      if (item.original_price_cents !== null) {
        specials.push(item);
      }
    }
  }
  if (specials.length === 0) return null;

  // Stable ordering: by name. Specials can come from any category in
  // any order; without a deterministic sort, two calls with the same
  // menu would announce items in different order between renders.
  specials.sort((a, b) => a.name.localeCompare(b.name));

  const head = specials.slice(0, MAX_SPOKEN_SPECIALS).map(specialAsSpokenLine);
  const summary = joinNaturalList(head);
  if (specials.length > MAX_SPOKEN_SPECIALS) {
    return `${summary} — plus a few more, ask me about specials`;
  }
  return summary;
}

function specialAsSpokenLine(item: Menu['categories'][number]['items'][number]): string {
  const price = centsToSpokenPrice(item.base_price_cents);
  return price ? `the ${item.name} for ${price}` : `the ${item.name}`;
}

function centsToSpokenPrice(cents: number): string | null {
  if (cents <= 0) return null; // free / promotional → no price clause
  const dollars = Math.floor(cents / 100);
  const remainder = cents % 100;
  if (remainder === 0) {
    return `${dollars} dollar${dollars === 1 ? '' : 's'}`;
  }
  if (dollars === 0) {
    // sub-dollar price (e.g. 50¢) — skip "0 dollars and"; "50 cents"
    // alone is the natural spoken form. Without this branch the agent
    // says "0 dollars and 50 cents" which sounds like a TTS bug.
    return `${remainder} cent${remainder === 1 ? '' : 's'}`;
  }
  // "twelve dollars and fifty cents" — go with the explicit form for
  // clarity over brevity ("twelve fifty" works for cashiers but not
  // for menu-readback context).
  return `${dollars} dollar${dollars === 1 ? '' : 's'} and ${remainder} cent${remainder === 1 ? '' : 's'}`;
}

function joinNaturalList(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

// ---------------------------------------------------------------------------
// #214 — menu_schedule for serving-hours transitions
// ---------------------------------------------------------------------------

/**
 * Minimal shape of a category row needed for schedule rendering. Lets
 * the helper accept rows coming straight from a PostgREST select
 * (snake_case strings) without any pre-normalization.
 */
interface ScheduleCategoryRow {
  name: string;
  serving_start_time: string | null;
  serving_end_time: string | null;
}

interface MenuScheduleBuckets {
  currently_serving: string;
  upcoming_today: string;
  tomorrow: string;
}

function timeToTwelveHour(t: string): string {
  // 'HH:MM' or 'HH:MM:SS' → '8 AM' / '8:30 AM' / '1 PM'
  const [hStr, mStr] = t.split(':');
  const h = Number.parseInt(hStr ?? '0', 10);
  const m = Number.parseInt(mStr ?? '0', 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return t;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${twelve} ${suffix}` : `${twelve}:${String(m).padStart(2, '0')} ${suffix}`;
}

function formatCategoryWindow(c: ScheduleCategoryRow): string {
  // Cross-midnight ("22:00 → 02:00") still renders the same way; the
  // agent reads "10 PM – 2 AM" and the caller infers correctly.
  const start = timeToTwelveHour(c.serving_start_time!);
  const end = timeToTwelveHour(c.serving_end_time!);
  return `${c.name} (${start} – ${end})`;
}

/**
 * Render the three-bucket schedule view for the prompt context (#214).
 * - currently_serving: windows whose start ≤ now < end
 * - upcoming_today:    start > now in restaurant-local minutes
 * - tomorrow:          all configured windows (next-day preview)
 *
 * Returns null when no category has a configured window — there's
 * nothing schedule-aware to teach the agent, and the prompt should
 * not surface a schedule block.
 *
 * Notes: cross-midnight windows (end < start) are treated as
 * "currently serving" if now is past start, and as upcoming_today
 * only if now is before start AND before the wrap-around end. The
 * 'tomorrow' bucket lists every windowed category once, since on a
 * new calendar day all windows are upcoming.
 */
export function buildMenuSchedule(
  categories: readonly ScheduleCategoryRow[],
  now: Date | undefined,
  timeZone: string | undefined,
): MenuScheduleBuckets | null {
  const windowed = categories.filter(
    (c) => c.serving_start_time !== null && c.serving_end_time !== null,
  );
  if (windowed.length === 0) return null;
  if (!now || !timeZone) {
    // Fail-open: list everything in 'tomorrow' so the agent has at
    // least the schedule labels available, without a misleading
    // "currently serving" answer.
    return {
      currently_serving: '',
      upcoming_today: '',
      tomorrow: windowed.map(formatCategoryWindow).join(', '),
    };
  }

  const wall = wallClockIn(now, timeZone);
  const minutesNow = wall.hour * 60 + wall.minute;

  const serving: string[] = [];
  const upcoming: string[] = [];
  for (const c of windowed) {
    if (isCategoryServingNow(c, now, timeZone)) {
      serving.push(formatCategoryWindow(c));
    } else {
      // Currently NOT serving. Distinguish "upcoming today" (start
      // later today) from "already passed today" (start in the past).
      const [shRaw, smRaw] = c.serving_start_time!.split(':');
      const startMinutes =
        (Number.parseInt(shRaw ?? '0', 10) || 0) * 60 +
        (Number.parseInt(smRaw ?? '0', 10) || 0);
      if (startMinutes > minutesNow) {
        upcoming.push(formatCategoryWindow(c));
      }
      // Already passed today → only appears under 'tomorrow' below.
    }
  }

  return {
    currently_serving: serving.join(', '),
    upcoming_today: upcoming.join(', '),
    tomorrow: windowed.map(formatCategoryWindow).join(', '),
  };
}
