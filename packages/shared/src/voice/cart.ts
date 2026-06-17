/**
 * Cart math + readback composition.
 *
 * `finalize_order` is the single source of truth for order totals
 * (core rule #3). All arithmetic lives here so unit tests can lock it
 * down without touching the database. Money stays in integer cents
 * throughout.
 */

import { computeOrderTotals, type DiscountInput } from '../payment/discounts.ts';
import type { Cart, CartItem, CartModifier, Fulfillment, MenuItem } from './types.ts';
import { centsToSpokenDollars, joinSpoken } from './numbers.ts';
import type { ValidatedSelection } from './modifiers.ts';

export function emptyCart(): Cart {
  return { items: [], discount_type: 'none', discount_bps: 0, discount_note: null };
}

export function computeLineTotalCents(
  basePriceCents: number,
  modifiers: readonly { price_delta_cents: number }[],
  quantity: number,
): number {
  const modifierDelta = modifiers.reduce((sum, m) => sum + m.price_delta_cents, 0);
  return (basePriceCents + modifierDelta) * quantity;
}

export function buildItemSummary(
  itemName: string,
  quantity: number,
  modifiers: readonly { option_name: string; group_name: string }[],
): string {
  const modifierNames = modifiers
    .filter((m) => m.option_name.toLowerCase() !== 'none')
    .map((m) => m.option_name.toLowerCase());
  const qtyPrefix = quantity > 1 ? `${quantity}x ` : '';
  if (modifierNames.length === 0) return `${qtyPrefix}${itemName}`;
  return `${qtyPrefix}${itemName} with ${joinSpoken(modifierNames)}`;
}

export function buildCartItem(
  item: MenuItem,
  selections: readonly ValidatedSelection[],
  quantity: number,
  notes: string | null,
): CartItem {
  const modifiers: CartModifier[] = selections.map((s) => ({
    modifier_group_id: s.modifier_group_id,
    modifier_option_id: s.modifier_option_id,
    group_name: s.group_name,
    option_name: s.option_name,
    price_delta_cents: s.price_delta_cents,
  }));
  const line_total_cents = computeLineTotalCents(item.base_price_cents, modifiers, quantity);
  return {
    menu_item_id: item.id,
    name: item.name,
    spoken_name: item.spoken_name ?? null,
    base_price_cents: item.base_price_cents,
    quantity,
    modifiers,
    notes,
    line_total_cents,
    // item_summary is spoken back to the caller as the add confirmation, so
    // it uses the spoken form when set. The canonical `name` above is what
    // finalize_voice_order persists to order_items / kitchen / SMS.
    item_summary: buildItemSummary(item.spoken_name ?? item.name, quantity, modifiers),
    is_alcohol: item.is_alcohol,
  };
}

export function appendItem(cart: Cart, item: CartItem): Cart {
  return { ...cart, items: [...cart.items, item] };
}

export function popLastItem(cart: Cart): { cart: Cart; removed: CartItem | null } {
  if (cart.items.length === 0) return { cart, removed: null };
  const removed = cart.items[cart.items.length - 1]!;
  return { cart: { ...cart, items: cart.items.slice(0, -1) }, removed };
}

export function subtotalCents(cart: Cart): number {
  return cart.items.reduce((sum, i) => sum + i.line_total_cents, 0);
}

/** Integer tax: bankers-free rounding via Math.round keeps arithmetic stable. */
export function taxCents(subtotal: number, taxRateBps: number): number {
  return Math.round((subtotal * taxRateBps) / 10000);
}

export interface TotalsBreakdown {
  subtotal_cents: number;
  discount_type: 'none' | 'senior' | 'veterans' | 'custom';
  discount_bps: number;
  discount_cents: number;
  discount_note: string | null;
  discounted_subtotal_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  total_cents: number;
}

export function computeTotals(
  cart: Cart,
  fulfillment: Fulfillment,
  taxRateBps: number,
  deliveryFeeCents: number,
  discount: DiscountInput | null = cart,
): TotalsBreakdown {
  const subtotal = subtotalCents(cart);
  const delivery = fulfillment === 'delivery' ? deliveryFeeCents : 0;
  const totals = computeOrderTotals({
    subtotal_cents: subtotal,
    delivery_fee_cents: delivery,
    tax_rate_bps: taxRateBps,
    discount,
  });
  return {
    subtotal_cents: totals.subtotal_cents,
    discount_type: totals.discount_type,
    discount_bps: totals.discount_bps,
    discount_cents: totals.discount_cents,
    discount_note: totals.discount_note,
    discounted_subtotal_cents: totals.discounted_subtotal_cents,
    tax_cents: totals.tax_cents,
    delivery_fee_cents: totals.delivery_fee_cents,
    total_cents: totals.total_cents,
  };
}

/**
 * Readback text spoken by the agent verbatim after `finalize_order`. The
 * spoken total is the authoritative one; the agent never derives it.
 *
 * When `pickupAtSpoken` is provided (a scheduled order — caller said
 * "have it ready by 8 PM"), the readback includes "at 8 PM" so the
 * caller hears the time was captured during cart confirmation, not
 * 30 seconds later after they've consented to the SMS link. Without
 * this, the caller has no audible feedback that target_serve_time
 * registered — bit live during #175 staging smoke ("agent isn't
 * acknowledging the pickup time").
 */
export function readbackText(
  cart: Cart,
  fulfillment: Fulfillment,
  totals: TotalsBreakdown,
  pickupAtSpoken?: string,
): string {
  const itemsSpoken = joinSpoken(cart.items.map(spokenCartItem));
  const spokenTotal = centsToSpokenDollars(totals.total_cents);
  const discountClause =
    totals.discount_cents > 0
      ? ` with the ${discountPercentLabel(totals.discount_bps)} ${discountKindLabel(totals.discount_type)} discount`
      : '';
  const fulfillmentClause = pickupAtSpoken
    ? `for ${fulfillment} at ${pickupAtSpoken}`
    : `for ${fulfillment}`;
  return `Alright, ${itemsSpoken} ${fulfillmentClause}${discountClause}, total comes to ${spokenTotal}. Sound good?`;
}

function discountKindLabel(type: TotalsBreakdown['discount_type']): string {
  if (type === 'senior') return 'senior';
  if (type === 'veterans') return 'veterans';
  return 'discount';
}

function discountPercentLabel(bps: number): string {
  const percent = bps / 100;
  if (Number.isInteger(percent)) return `${percent}%`;
  return `${percent.toFixed(2)}%`;
}

/**
 * Render one cart line as the agent should SPEAK it — quantity +
 * name + modifiers + per-item note. Per-item notes (#249) ride
 * alongside modifiers ("with brown rice, sauce on the side"); without
 * speaking them, the caller has no audible confirmation that an
 * instruction registered, and the agent can prompt them to repeat
 * themselves on the next turn. Lowercased modifier names match the
 * pre-existing convention; note text stays verbatim because the
 * caller-supplied phrasing is what they recognize.
 */
function spokenCartItem(i: Cart['items'][number]): string {
  const realMods = i.modifiers.filter((m) => m.option_name.toLowerCase() !== 'none');
  // Speak the phonetic form when the operator set one (#420); `i.name` stays
  // the canonical label that finalize persisted to the order.
  const base = spokenQuantity(i.quantity, i.spoken_name ?? i.name);
  const withMods =
    realMods.length === 0
      ? base
      : `${base} with ${joinSpoken(realMods.map((m) => m.option_name.toLowerCase()))}`;
  const note = i.notes?.trim();
  return note ? `${withMods}, ${note}` : withMods;
}

function spokenQuantity(quantity: number, name: string): string {
  if (quantity <= 1) {
    const article = /^[aeiou]/i.test(name) ? 'an' : 'a';
    return `${article} ${name}`;
  }
  return `${quantityWord(quantity)} ${pluralize(name)}`;
}

const SMALL_COUNTS: Record<number, string> = {
  2: 'two',
  3: 'three',
  4: 'four',
  5: 'five',
  6: 'six',
  7: 'seven',
  8: 'eight',
  9: 'nine',
  10: 'ten',
};

function quantityWord(n: number): string {
  return SMALL_COUNTS[n] ?? `${n}`;
}

function pluralize(name: string): string {
  if (/s$/i.test(name)) return name;
  return `${name}s`;
}
