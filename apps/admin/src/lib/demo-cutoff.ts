/**
 * Demo data hygiene (#428): a per-restaurant, non-destructive cutoff.
 * `restaurants.demo_orders_hidden_before` is an ISO timestamp; when set,
 * orders created strictly before it are hidden from the admin orders list
 * and the kitchen board. This is a VIEW filter only — nothing is deleted.
 *
 * `isVisibleUnderCutoff` is the single predicate both the initial query
 * filter and the realtime-subscription handler use, so a freshly-arrived
 * order and a backfilled one are judged identically.
 */

/**
 * True if an order created at `createdAtIso` should be visible given the
 * restaurant's `cutoffIso` (`demo_orders_hidden_before`). A null/empty
 * cutoff means "show everything". Orders created exactly at the cutoff are
 * shown (the cutoff is set to `now()` at click time, so anything from that
 * instant onward is post-reset and should appear).
 */
export function isVisibleUnderCutoff(
  createdAtIso: string,
  cutoffIso: string | null | undefined,
): boolean {
  if (!cutoffIso) return true;
  return new Date(createdAtIso).getTime() >= new Date(cutoffIso).getTime();
}
