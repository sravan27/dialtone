/**
 * SMS body templates for each `sms_purpose` the app supports.
 *
 * Kept short (well under the 160-char GSM-7 segment limit where
 * possible) so carriers don't split the message. Include a restaurant
 * name so recipients don't see an unidentified short code. Payment
 * links are passed verbatim — never spoken on the call per prompt
 * rules #4.
 */

import { centsToSpokenDollars } from '../voice/numbers.ts';

export interface PaymentLinkSmsInput {
  restaurant_name: string;
  payment_url: string;
}

/**
 * Compact SMS body for the payment link. The total is no longer included
 * in the body — the customer sees subtotal/tax/tip/total live on the
 * tip-selection page (issue #92), so duplicating it here adds noise and
 * pushes the message toward the 160-char single-segment boundary.
 *
 * Body is intentionally short to maximize single-segment delivery and
 * minimize carrier filtering on transactional messages.
 */
export function paymentLinkSms(input: PaymentLinkSmsInput): string {
  return `${input.restaurant_name}: tap to add a tip and pay → ${input.payment_url}`;
}

export interface OrderStatusSmsInput {
  restaurant_name: string;
  estimated_ready_minutes?: number;
}

export function orderPreparingSms(input: OrderStatusSmsInput): string {
  const eta = input.estimated_ready_minutes
    ? ` (~${input.estimated_ready_minutes} min)`
    : '';
  return `${input.restaurant_name} is preparing your order${eta}. We'll text when it's ready.`;
}

export function orderReadySms(input: { restaurant_name: string }): string {
  return `${input.restaurant_name}: your order is ready for pickup!`;
}

export interface OrderConfirmedSmsInput {
  restaurant_name: string;
  total_cents: number;
  /** Tip portion of total_cents. When > 0, the body annotates the
   *  total with "(incl. tip)" so the customer knows the displayed
   *  amount already includes the gratuity they selected on the page. */
  tip_cents?: number;
  /** True iff the order contains at least one alcohol item.
   *  Adds an ID-required clause to the SMS body so the customer isn't
   *  surprised at handoff. */
  has_alcohol?: boolean;
  /** Drives "AT PICKUP" / "AT DELIVERY" in the alcohol clause.
   *  Mirrors the kitchen-banner copy from #146 PR3 so the customer
   *  expects what the cook/driver is going to ask for. Narrowed to
   *  the actual DB enum (`fulfillment_type` is currently `pickup` |
   *  `delivery`); `dine_in` will be added here when #148's migration
   *  widens the enum. */
  fulfillment?: 'pickup' | 'delivery';
}

export function orderConfirmedSms(input: OrderConfirmedSmsInput): string {
  const total = formatUsdShort(input.total_cents);
  const tipNote = input.tip_cents && input.tip_cents > 0 ? ' (incl. tip)' : '';
  const alcoholNote = input.has_alcohol ? ` ${alcoholClause(input.fulfillment)}` : '';
  return `${input.restaurant_name}: ${total}${tipNote} received! We're working on your order and will text you when it's ready.${alcoholNote}`;
}

/**
 * Customer-facing copy for the alcohol-ID requirement. Matches the
 * kitchen banner's fulfillment-aware pattern (see PR3 of #146):
 * pickup -> cook checks at counter; delivery -> driver checks at
 * door. Unset / future fulfillment types fall back to the safe
 * generic. Hyphens (not em dashes) on purpose: U+2014 forces the
 * whole SMS into UCS-2 encoding, halving the single-segment limit
 * from 160 to 70 chars and splitting every alcohol order into 2-3
 * segments. The plain ASCII hyphen keeps the message GSM-7.
 */
function alcoholClause(fulfillment: OrderConfirmedSmsInput['fulfillment']): string {
  if (fulfillment === 'pickup') return 'Includes alcohol - please bring ID for pickup.';
  if (fulfillment === 'delivery') return 'Includes alcohol - driver will check ID at delivery.';
  return 'Includes alcohol - ID required at handoff.';
}

export function orderCompletedSms(input: { restaurant_name: string }): string {
  return `${input.restaurant_name}: thanks for ordering! See you next time.`;
}

// ---------------------------------------------------------------------
// Carrier delivery status updates (Phase 3 PR C).
// ---------------------------------------------------------------------
// Fired from the carrier_webhook Edge Function when DoorDash advances
// the delivery state. Kept compact + GSM-7 (hyphens not em dashes) so
// they stay single-segment.
//
// We intentionally don't fire on every webhook event:
//   - DASHER_CONFIRMED / DASHER_CONFIRMED_PICKUP_ARRIVAL → too noisy for
//     the customer; they care about pickup + delivery, not Dasher
//     dispatch internals.
//   - DASHER_PICKED_UP → "on the way" (this template).
//   - DASHER_DROPPED_OFF → "delivered" (this template).
//   - DELIVERY_CANCELLED → handled by the admin cancellation path
//     which already issues an SMS; no separate carrier message.

export interface CarrierStatusSmsInput {
  restaurant_name: string;
  /** Optional ETA for the "on the way" template (e.g. "20 min"). */
  eta_text?: string;
}

export function carrierPickedUpSms(input: CarrierStatusSmsInput): string {
  const eta = input.eta_text ? ` ETA ~${input.eta_text}.` : '';
  return `${input.restaurant_name}: your order is on the way!${eta}`;
}

export function carrierDeliveredSms(input: { restaurant_name: string }): string {
  return `${input.restaurant_name}: your order has been delivered. Enjoy!`;
}

export interface OrderCancelledSmsInput {
  restaurant_name: string;
  order_number: number;
  /** True when a Stripe refund was issued as part of the cancellation. */
  refund_issued: boolean;
  /**
   * Refund amount in cents. Included in the body when present alongside
   * refund_issued so the customer can verify the amount before the bank
   * confirmation lands (#153). Ignored when refund_issued is false.
   */
  refund_amount_cents?: number;
}

/**
 * Notify the customer that their order has been cancelled. The body
 * branches on whether a refund accompanies the cancellation — paid card
 * orders get the refund-pending phrasing (with the amount when known);
 * pending_payment orders get the simpler cancellation-only phrasing (no
 * money was captured, no refund is owed).
 */
export function orderCancelledSms(input: OrderCancelledSmsInput): string {
  const orderTag = `#${String(input.order_number).padStart(3, '0')}`;
  if (input.refund_issued) {
    const amountClause =
      input.refund_amount_cents != null
        ? ` of ${formatUsdShort(input.refund_amount_cents)}`
        : '';
    return `${input.restaurant_name}: order ${orderTag} cancelled. Your refund${amountClause} will appear in 5-10 business days.`;
  }
  return `${input.restaurant_name}: order ${orderTag} cancelled.`;
}

export interface ReservationConfirmationInput {
  restaurant_name: string;
  requested_for_display: string; // "Friday, April 25 at 8:00pm"
  party_size: number;
}

export function reservationConfirmationSms(input: ReservationConfirmationInput): string {
  const people = input.party_size === 1 ? 'person' : 'people';
  return `${input.restaurant_name}: reservation confirmed for ${input.requested_for_display}, ${input.party_size} ${people}. See you then!`;
}

export function reservationReminderSms(input: ReservationConfirmationInput): string {
  return `Reminder from ${input.restaurant_name}: reservation today at ${input.requested_for_display}, ${input.party_size} ${input.party_size === 1 ? 'person' : 'people'}.`;
}

/**
 * Short display form for SMS — "$22.80". Keeps the integer-cents rule
 * but renders with a dollar sign because SMS recipients read, they
 * don't hear. The voice readback still uses `centsToSpokenDollars`.
 */
function formatUsdShort(cents: number): string {
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const remainder = abs % 100;
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${dollars}.${String(remainder).padStart(2, '0')}`;
}

// Surface the voice readback helper from the same module so Edge
// Functions don't need two imports for adjacent concerns.
export { centsToSpokenDollars };
