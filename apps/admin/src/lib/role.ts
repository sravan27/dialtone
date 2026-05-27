import type { Database } from '@dialtone/shared';

/** Staff role enum values as defined in the database schema. */
export type StaffRole = Database['public']['Enums']['staff_role'];

/**
 * Returns true if the role may create, edit, or soft-delete menu categories,
 * items, modifier groups, and modifier options.
 *
 * @param role - The authenticated user's staff role.
 */
export function canManageMenu(role: StaffRole): boolean {
  return role === 'owner' || role === 'manager';
}

/**
 * Returns true if the role may edit restaurant operating hours.
 *
 * @param role - The authenticated user's staff role.
 */
export function canManageHours(role: StaffRole): boolean {
  return role === 'owner' || role === 'manager';
}

/**
 * Returns true if the role may create manual orders.
 * All roles can create orders; staff cannot manage menu or hours.
 *
 * @param role - The authenticated user's staff role.
 */
export function canCreateOrders(role: StaffRole): boolean {
  // All three roles can enter manual orders.
  return role === 'owner' || role === 'manager' || role === 'staff';
}

/**
 * Returns true if the role may create manual reservations (#344).
 * Mirrors canCreateOrders — any staff can book a walk-in or phone-
 * transfer reservation. Cancellation stays owner/manager-only.
 */
export function canCreateReservations(role: StaffRole): boolean {
  return role === 'owner' || role === 'manager' || role === 'staff';
}

/**
 * Returns true if the role may cancel an in-progress order.
 *
 * @param role - The authenticated user's staff role.
 */
export function canCancelOrder(role: StaffRole): boolean {
  return role === 'owner' || role === 'manager';
}
