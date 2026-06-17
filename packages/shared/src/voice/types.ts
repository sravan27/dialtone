/**
 * Types used across the voice pipeline — kept pure (no Deno/Node APIs) so
 * the same modules can be imported from Edge Functions (Deno) and unit
 * tests (Vitest/Node).
 */

export type Fulfillment = 'pickup' | 'dine_in' | 'delivery';

export type DiscountType = 'none' | 'senior' | 'veterans' | 'custom';

export type ToneName = 'warm_casual' | 'polished' | 'fast_efficient';

export interface MenuModifierOption {
  id: string;
  name: string;
  price_delta_cents: number;
  is_default: boolean;
  is_available: boolean;
  sort_order: number;
}

export interface MenuModifierGroup {
  id: string;
  name: string;
  description: string | null;
  is_required: boolean;
  min_selections: number;
  max_selections: number;
  sort_order: number;
  options: MenuModifierOption[];
}

export interface MenuItem {
  id: string;
  name: string;
  /**
   * #420 — optional phonetic respelling (or inline SSML) for how the agent
   * should SAY this item's name (e.g. "kah feh ssu-ah dah"). The agent speaks
   * this when present; `name` remains the canonical label recorded on orders,
   * kitchen tickets, and SMS. Null = read `name` as written.
   */
  spoken_name: string | null;
  description: string | null;
  /**
   * The price the agent quotes and the cart records — the discounted
   * price if `special_price_cents` is set on the underlying row,
   * otherwise the regular base price. `base_price_cents` ALWAYS
   * reflects effective (current) pricing so downstream cart math
   * stays uniform. The original base price is preserved on
   * `original_price_cents` only when it differs (i.e. item is on
   * special), so callers can render "regularly $X, on special for $Y".
   */
  base_price_cents: number;
  /**
   * #245 — original / regular price, present ONLY when the item is
   * currently on special (i.e. `special_price_cents` was set and the
   * resolver applied the discount). Null otherwise. The voice agent
   * uses this to surface marketing copy in the specials announcement;
   * absence means there's no "regular price" to mention.
   */
  original_price_cents: number | null;
  sort_order: number;
  is_available: boolean;
  is_alcohol: boolean;
  dine_in_eligible: boolean;
  pickup_eligible: boolean;
  delivery_eligible: boolean;
  modifier_groups: MenuModifierGroup[];
}

export interface MenuCategory {
  id: string;
  name: string;
  description: string | null;
  sort_order: number;
  items: MenuItem[];
}

export interface Menu {
  restaurant_id: string;
  categories: MenuCategory[];
}

export interface CartModifier {
  modifier_group_id: string;
  modifier_option_id: string;
  group_name: string;
  option_name: string;
  price_delta_cents: number;
}

export interface CartItem {
  menu_item_id: string;
  name: string;
  /**
   * #420 — spoken form snapshotted from `menu_items.spoken_name` at add time.
   * Used only for what the agent SAYS (item_summary + readback); `name` is
   * what finalize_voice_order persists to order_items. Null = speak `name`.
   */
  spoken_name: string | null;
  base_price_cents: number;
  quantity: number;
  modifiers: CartModifier[];
  notes: string | null;
  line_total_cents: number;
  item_summary: string;
  /**
   * Snapshot of `menu_items.is_alcohol`. Carried on the cart so the
   * finalize RPC can persist it to `order_items.is_alcohol` without
   * a second DB lookup. Read by the kitchen badge and customer SMS.
   */
  is_alcohol: boolean;
}

export interface Cart {
  items: CartItem[];
  discount_type?: DiscountType;
  discount_bps?: number;
  discount_note?: string | null;
}

export interface DeliveryAddress {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postal_code: string;
  instructions?: string;
}

export interface PromptContext {
  restaurant_name: string;
  location_summary: string;
  hours_today: string;
  is_currently_open: boolean;
  delivery_enabled: boolean;
  delivery_radius: string;
  delivery_minimum: string;
  menu_summary: string;
  tone: ToneName;
  reservations_enabled: boolean;
  max_party_size: number;
  min_lead_time_minutes: number;
  max_lead_time_days: number;
  caller_phone: string;
  /**
   * Caller phone formatted for natural TTS readback ("+19015551234" →
   * "(901) 555-1234"). Use this in any prompt slot the LLM will speak;
   * use raw `caller_phone` only for tool arguments / DB writes where
   * E.164 is required.
   */
  caller_phone_spoken: string;
  known_customer_name: string;
  returning_customer: boolean;
  current_date: string;
  knowledge_base_enabled: boolean;
  knowledge_categories: string;
  voice_discount_enabled: boolean;
  voice_discount_senior_bps: number | null;
  voice_discount_veterans_bps: number | null;
  /**
   * Optional name the agent introduces itself as. When set, the prompt
   * tells the LLM to use this name verbatim if the caller asks. The
   * column stores what should be *spoken* — operators handle pronunciation
   * by phonetic respelling (e.g. "My-tay" instead of "Maite") or by
   * embedding inline SSML phoneme tags. Null = LLM picks its own name.
   */
  agent_name: string | null;
  /**
   * #183 — spoken-friendly label for when the restaurant will reopen
   * (e.g. "tomorrow at 11am", "Wednesday at 11am"). Computed from the
   * full week of operating_hours rows. Null when every day is closed
   * (rare — permanently closed restaurant). Only consumed by the
   * closed-state firstMessage; the open-state prompt ignores it.
   */
  next_opening_label: string | null;
  /**
   * #183 — operator override for the closed-state firstMessage.
   * Mirrors `voice_agent_greeting` (open-state override). Null = use
   * the tone-driven default.
   */
  voice_agent_closed_greeting: string | null;
  /**
   * #184 — spoken summary of items in the conventional "Today's
   * Special" menu category (case-insensitive match). Null when no
   * such category exists for this restaurant OR the category has no
   * available items right now. When set, the open-state greeting
   * mentions specials before asking "what can I get started for you?".
   * Capped at 3 items spoken with a "and a few more" overflow phrase.
   */
  specials_summary: string | null;
  /**
   * #137 — operator-controlled toggle for whether the opening
   * greeting includes the specials line on the with-reservations
   * path. Default false preserves the historical behavior (specials
   * only appear on the order-only greeting). When true, the
   * with_reservations_and_specials greeting variant fires when
   * specials_summary is non-null AND reservations are enabled.
   * Set via Settings → Specials in opening greeting.
   */
  announce_specials_in_greeting: boolean;
  /**
   * #214 — schedule awareness for menus that have per-category serving
   * windows (#211). When set, the prompt instructs the agent to use
   * these labels when answering transition questions ("do you serve
   * brunch?" at 8 PM → agent quotes the brunch window).
   *
   * Null when no category on the restaurant has a serving window
   * configured (the always-available default). When set, contains
   * three pre-formatted spoken-friendly lists:
   *
   *   currently_serving: "Brunch (8 AM – 1 PM)"   — what's available now
   *   upcoming_today:    "Dinner (5 PM – close)"  — opens later today
   *   tomorrow:          "Brunch (8 AM – 1 PM)"   — first windows tomorrow
   *
   * Always-available categories are intentionally omitted — they have
   * no schedule and the agent doesn't need to "transition" to them.
   */
  menu_schedule: MenuSchedule | null;
}

/**
 * #214 — pre-rendered category schedule data the prompt template
 * reads to answer transition questions. All three fields are spoken-
 * friendly comma-separated lists (e.g. "Brunch (8 AM – 1 PM), Dinner
 * (5 PM – close)"); empty string means no entries in that bucket
 * (e.g. nothing currently serving, or no upcoming windows today).
 */
export interface MenuSchedule {
  currently_serving: string;
  upcoming_today: string;
  tomorrow: string;
}
