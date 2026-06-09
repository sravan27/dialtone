/**
 * Demo data hygiene (#428): a per-restaurant, non-destructive cutoff.
 * `restaurants.demo_orders_hidden_before` is an ISO timestamp; when set,
 * orders created strictly before it are hidden from the kitchen board (and
 * the admin orders list). This is a VIEW filter only — nothing is deleted.
 *
 * Mirrors `apps/admin/src/lib/demo-cutoff.ts`; the two apps keep separate
 * libs by convention.
 */

/**
 * True if an order created at `createdAtIso` should be visible given the
 * restaurant's `cutoffIso` (`demo_orders_hidden_before`). A null/empty
 * cutoff means "show everything". Orders created exactly at the cutoff are
 * shown (the cutoff is set to `now()` at click time).
 */
export function isVisibleUnderCutoff(
  createdAtIso: string,
  cutoffIso: string | null | undefined,
): boolean {
  if (!cutoffIso) return true;
  return new Date(createdAtIso).getTime() >= new Date(cutoffIso).getTime();
}
