import type { ManualOrderModifierValues } from '../../lib/schemas';

/**
 * In-memory shape for a single line on the Manual Order page.
 *
 * `line_key` is a derived field used as the React list key AND the
 * dedup bucket: two adds collapse into one line iff they share a
 * line_key. The key is computed from `menu_item_id` + the sorted set
 * of `modifier_option_id` values + the trimmed `notes` string, so
 * "California Roll w/ brown rice, no wasabi" and "California Roll
 * w/ brown rice" become distinct kitchen tickets.
 */
export interface LineItem {
  line_key: string;
  menu_item_id: string;
  name: string;
  base_price_cents: number;
  quantity: number;
  line_total_cents: number;
  notes?: string;
  modifiers: ManualOrderModifierValues[];
  /**
   * Snapshot of `menu_items.is_alcohol` at add time. Carried on the
   * line so the Edge Function can pass it through to the finalize RPC,
   * which writes it to `order_items.is_alcohol` for the kitchen badge
   * and customer-SMS alcohol clause.
   */
  is_alcohol: boolean;
}

/**
 * Compute the stable dedup key for a line item from its menu_item_id,
 * the modifier_option_ids it carries (order-independent), and its
 * trimmed notes string. Used as the React list key and the bucket
 * for add-quantity merging.
 */
export function computeLineKey(
  menuItemId: string,
  modifierOptionIds: readonly string[],
  notes: string | undefined,
): string {
  const sortedOptionIds = [...modifierOptionIds].sort();
  const noteKey = (notes ?? '').trim();
  return [menuItemId, sortedOptionIds.join(','), noteKey].join('|');
}

/**
 * Sum of selected modifier deltas.
 */
function sumModifierDeltas(modifiers: readonly ManualOrderModifierValues[]): number {
  return modifiers.reduce((sum, m) => sum + m.price_delta_cents, 0);
}

/**
 * Add an item to the cart with the given modifier selections and
 * notes. If a line with the same dedup key already exists, bump its
 * quantity; otherwise append a new line.
 *
 * `line_total_cents` is always `quantity * (base + Σ modifier deltas)`.
 */
export function addOrMergeLine(
  previous: readonly LineItem[],
  config: {
    menu_item_id: string;
    name: string;
    base_price_cents: number;
    modifiers: ManualOrderModifierValues[];
    notes?: string;
    is_alcohol: boolean;
  },
): LineItem[] {
  const lineKey = computeLineKey(
    config.menu_item_id,
    config.modifiers.map((m) => m.modifier_option_id),
    config.notes,
  );

  const existing = previous.find((l) => l.line_key === lineKey);
  if (existing) {
    return previous.map((l) =>
      l.line_key === lineKey
        ? {
            ...l,
            quantity: l.quantity + 1,
            line_total_cents:
              (l.quantity + 1) *
              (l.base_price_cents + sumModifierDeltas(l.modifiers)),
          }
        : l,
    );
  }

  const perUnitCents = config.base_price_cents + sumModifierDeltas(config.modifiers);
  const trimmedNotes = config.notes?.trim() ? config.notes.trim() : undefined;
  return [
    ...previous,
    {
      line_key: lineKey,
      menu_item_id: config.menu_item_id,
      name: config.name,
      base_price_cents: config.base_price_cents,
      quantity: 1,
      line_total_cents: perUnitCents,
      ...(trimmedNotes !== undefined ? { notes: trimmedNotes } : {}),
      modifiers: config.modifiers,
      is_alcohol: config.is_alcohol,
    },
  ];
}

/**
 * Bump a specific line's quantity by +1. Recomputes line_total_cents
 * from base + modifier deltas to stay consistent.
 */
export function bumpQuantity(
  previous: readonly LineItem[],
  lineKey: string,
): LineItem[] {
  return previous.map((l) =>
    l.line_key === lineKey
      ? {
          ...l,
          quantity: l.quantity + 1,
          line_total_cents:
            (l.quantity + 1) *
            (l.base_price_cents + sumModifierDeltas(l.modifiers)),
        }
      : l,
  );
}

/**
 * Decrement a specific line's quantity by 1, or remove it entirely
 * when quantity would drop to 0.
 */
export function decrementOrRemove(
  previous: readonly LineItem[],
  lineKey: string,
): LineItem[] {
  const existing = previous.find((l) => l.line_key === lineKey);
  if (!existing) return [...previous];
  if (existing.quantity <= 1) {
    return previous.filter((l) => l.line_key !== lineKey);
  }
  return previous.map((l) =>
    l.line_key === lineKey
      ? {
          ...l,
          quantity: l.quantity - 1,
          line_total_cents:
            (l.quantity - 1) *
            (l.base_price_cents + sumModifierDeltas(l.modifiers)),
        }
      : l,
  );
}
