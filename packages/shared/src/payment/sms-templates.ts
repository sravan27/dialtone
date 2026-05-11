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
}

export function orderConfirmedSms(input: OrderConfirmedSmsInput): string {
  const total = formatUsdShort(input.total_cents);
  const tipNote = input.tip_cents && input.tip_cents > 0 ? ' (incl. tip)' : '';
  return `${input.restaurant_name}: ${total}${tipNote} received! We're working on your order and will text you when it's ready.`;
}

export function orderCompletedSms(input: { restaurant_name: string }): string {
  return `${input.restaurant_name}: thanks for ordering! See you next time.`;
}

export interface OrderCancelledSmsInput {
  restaurant_name: string;
  order_number: number;
  /** True when a Stripe refund was issued as part of the cancellation. */
  refund_issued: boolean;
}

/**
 * Notify the customer that their order has been cancelled. The body
 * branches on whether a refund accompanies the cancellation — paid card
 * orders get the refund-pending phrasing; pending_payment orders get
 * the simpler cancellation-only phrasing (no money was captured, no
 * refund is owed).
 */
export function orderCancelledSms(input: OrderCancelledSmsInput): string {
  const orderTag = `#${String(input.order_number).padStart(3, '0')}`;
  if (input.refund_issued) {
    return `${input.restaurant_name}: order ${orderTag} cancelled. Your refund will appear in 5-10 business days.`;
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
