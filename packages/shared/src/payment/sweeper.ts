/**
 * Pure decision logic for the pending-payment sweeper
 * (dispatch_pending_payment_sweeper). Lives here in packages/shared so
 * it is unit-testable in Node while the Edge Function imports the same
 * source — the async reconcile (Stripe) + carrier-status lookup stay in
 * the function; the branching that decides each stale order's fate is
 * isolated and deterministic here.
 *
 * See issue #364 (reconcile-before-cancel) and #322 (don't strand a
 * committed carrier delivery).
 */

/**
 * Carrier-delivery statuses for which it is SAFE to cancel the order:
 *  - 'quote' is uncommitted (no Dasher; the DoorDash quote expires on
 *    its own after ~5 min)
 *  - the two terminal states are already done
 * Anything else means a Dasher is committed and the order must NOT be
 * auto-cancelled out from under it.
 */
export const CARRIER_CANCELLABLE_STATUSES: ReadonlySet<string> = new Set([
  'quote',
  'DASHER_DROPPED_OFF',
  'DELIVERY_CANCELLED',
]);

/**
 * True when a carrier delivery is committed (a Dasher is on the hook):
 * a non-empty status that is not in the cancellable set.
 */
export function isCarrierCommitted(status: string | null | undefined): boolean {
  if (status == null || status === '') return false;
  return !CARRIER_CANCELLABLE_STATUSES.has(status);
}

export type StaleOrderDecision = 'reconciled' | 'carrier_held' | 'cancel';

export interface StaleOrderClassification {
  /** Outcome of reconciling the order against Stripe. */
  reconcileOutcome: 'reconciled' | 'unpaid' | 'no_session';
  /** orders.fulfillment ('pickup' | 'delivery'). */
  fulfillment: string;
  /** carrier_deliveries.status for the order, or null if none. */
  carrierStatus: string | null;
}

/**
 * Decide what the sweeper should do with a single stale pending_payment
 * order, AFTER reconciliation has run:
 *  - 'reconciled' → Stripe says it's paid; it was flipped, never cancel
 *  - 'carrier_held' → a committed carrier delivery exists; hold + flag
 *  - 'cancel' → genuinely abandoned; safe to cancel
 */
export function classifyStaleOrder({
  reconcileOutcome,
  fulfillment,
  carrierStatus,
}: StaleOrderClassification): StaleOrderDecision {
  if (reconcileOutcome === 'reconciled') return 'reconciled';
  if (fulfillment === 'delivery' && isCarrierCommitted(carrierStatus)) {
    return 'carrier_held';
  }
  return 'cancel';
}
