/**
 * State-law gate for alcohol_enabled (admin Settings toggle).
 *
 * Reads the snapshot deny list at
 * `packages/shared/src/policy/alcohol-state-deny-list.json` — states
 * where alcohol-via-pickup/delivery is not currently permitted. The
 * settings toggle uses this to refuse enabling `alcohol_enabled` for
 * a restaurant whose primary location is in a deny-list state.
 *
 * Trust model: this is a **client-side UX gate**, not a security
 * boundary. An operator with direct DB access can flip the column
 * regardless. The trust statement is: the operator carries licensing
 * responsibility, and the app prevents them from accidentally enabling
 * a path that's clearly illegal in their state. Server-side enforcement
 * (trigger / CHECK constraint) is deferred until there's a reason to
 * tighten beyond accidental-misuse prevention.
 */

import denyListData from './alcohol-state-deny-list.json' with { type: 'json' };

interface DenyListShape {
  deny_list: string[];
}

const DENY_LIST: ReadonlySet<string> = new Set(
  (denyListData as DenyListShape).deny_list,
);

/**
 * True iff alcohol-via-pickup/delivery is permitted in `stateCode`.
 * `stateCode` is the 2-letter USPS code as stored in `locations.state`
 * (case-insensitive match for resilience against operator-entered
 * lowercase). Returns true for unknown / empty input — fail-open
 * because the deny list is the negative case; an unknown state is
 * not on the deny list by definition.
 */
export function isAlcoholAllowedInState(stateCode: string | null | undefined): boolean {
  if (!stateCode) return true;
  return !DENY_LIST.has(stateCode.trim().toUpperCase());
}

/**
 * Snapshot of the deny list as a frozen array — useful for surfacing
 * the full list in admin UI tooltips ("Alcohol service is not currently
 * permitted in: AK, ME, MA, …") without re-importing the JSON.
 */
export function alcoholDenyListedStates(): readonly string[] {
  return Object.freeze([...DENY_LIST]);
}
