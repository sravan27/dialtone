import { describe, expect, it } from 'vitest';
import {
  canManageMenu,
  canManageHours,
  canCreateOrders,
  canCancelOrder,
  isOwner,
} from '../src/lib/role';
import type { StaffRole } from '../src/lib/role';

const ROLES: StaffRole[] = ['owner', 'manager', 'staff'];

describe('canManageMenu', () => {
  it('returns true for owner', () => expect(canManageMenu('owner')).toBe(true));
  it('returns true for manager', () => expect(canManageMenu('manager')).toBe(true));
  it('returns false for staff', () => expect(canManageMenu('staff')).toBe(false));
});

describe('canManageHours', () => {
  it('returns true for owner', () => expect(canManageHours('owner')).toBe(true));
  it('returns true for manager', () => expect(canManageHours('manager')).toBe(true));
  it('returns false for staff', () => expect(canManageHours('staff')).toBe(false));
});

describe('canCreateOrders', () => {
  it('returns true for all roles', () => {
    for (const role of ROLES) {
      expect(canCreateOrders(role)).toBe(true);
    }
  });
});

describe('canCancelOrder', () => {
  it('returns true for owner', () => expect(canCancelOrder('owner')).toBe(true));
  it('returns true for manager', () => expect(canCancelOrder('manager')).toBe(true));
  it('returns false for staff', () => expect(canCancelOrder('staff')).toBe(false));
});

describe('isOwner', () => {
  it('returns true only for owner', () => expect(isOwner('owner')).toBe(true));
  it('returns false for manager', () => expect(isOwner('manager')).toBe(false));
  it('returns false for staff', () => expect(isOwner('staff')).toBe(false));
});
