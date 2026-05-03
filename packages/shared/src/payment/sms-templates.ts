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
  restaurant_tagline?: string | null;
  total_cents: number;
  payment_url: string;
}

export function paymentLinkSms(input: PaymentLinkSmsInput): string {
  const total = formatUsdShort(input.total_cents);
  const tagline = input.restaurant_tagline
    ? ` — ${input.restaurant_tagline}`
    : '';
  return `${input.restaurant_name}${tagline}: your order total is ${total}. Pay here: ${input.payment_url}`;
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

export function orderConfirmedSms(input: { restaurant_name: string }): string {
  return `${input.restaurant_name}: payment received! We're working on your order and will text you when it's ready.`;
}

export function orderCompletedSms(input: { restaurant_name: string }): string {
  return `${input.restaurant_name}: thanks for ordering! See you next time.`;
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
