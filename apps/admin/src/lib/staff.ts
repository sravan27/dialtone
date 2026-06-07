/**
 * Pure helpers for the staff management page (#263). Kept out of the
 * component so the role-label mapping, last-sign-in formatting, and the
 * client-side last-active-owner guard are unit-testable in isolation.
 *
 * The authoritative last-owner guard lives server-side in
 * `admin_update_staff` (409 LAST_OWNER); `isLastActiveOwner` here just lets
 * the UI pre-disable the control so the operator doesn't hit a needless error.
 */

import type { StaffRole } from './role';

export type StaffRosterRow = {
  staff_id: string;
  user_id: string;
  email: string;
  role: StaffRole;
  is_active: boolean;
  last_sign_in_at: string | null;
  created_at: string;
};

export const ROLE_LABELS: Record<StaffRole, string> = {
  owner: 'Owner',
  manager: 'Manager',
  staff: 'Staff',
};

/** Human label for a role value. */
export function roleLabel(role: StaffRole): string {
  return ROLE_LABELS[role];
}

/**
 * True when `staffId` is the restaurant's ONLY active owner — in which case
 * the UI should disable deactivate + demote (the server would reject either
 * with 409 LAST_OWNER). A restaurant must always keep one active owner.
 */
export function isLastActiveOwner(roster: readonly StaffRosterRow[], staffId: string): boolean {
  const target = roster.find((r) => r.staff_id === staffId);
  if (!target || target.role !== 'owner' || !target.is_active) return false;
  const activeOwners = roster.filter((r) => r.role === 'owner' && r.is_active);
  return activeOwners.length === 1;
}

/**
 * Formats `last_sign_in_at` for the roster. Null (an invited user who hasn't
 * accepted yet) renders as "Invited — not signed in". Otherwise a locale
 * date in the given timezone.
 */
export function formatLastSignIn(iso: string | null, timezone?: string): string {
  if (!iso) return 'Invited — not signed in';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-US', {
    timeZone: timezone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}
