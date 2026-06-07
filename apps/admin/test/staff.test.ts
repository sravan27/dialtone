import { describe, expect, it } from 'vitest';

import {
  formatLastSignIn,
  isLastActiveOwner,
  roleLabel,
  type StaffRosterRow,
} from '../src/lib/staff';

function row(overrides: Partial<StaffRosterRow>): StaffRosterRow {
  return {
    staff_id: 's1',
    user_id: 'u1',
    email: 'a@x.test',
    role: 'staff',
    is_active: true,
    last_sign_in_at: null,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('roleLabel', () => {
  it('maps each role to a human label', () => {
    expect(roleLabel('owner')).toBe('Owner');
    expect(roleLabel('manager')).toBe('Manager');
    expect(roleLabel('staff')).toBe('Staff');
  });
});

describe('isLastActiveOwner', () => {
  it('true when the target is the only active owner', () => {
    const roster = [
      row({ staff_id: 'o1', role: 'owner', is_active: true }),
      row({ staff_id: 'm1', role: 'manager', is_active: true }),
    ];
    expect(isLastActiveOwner(roster, 'o1')).toBe(true);
  });

  it('false when another active owner exists', () => {
    const roster = [
      row({ staff_id: 'o1', role: 'owner', is_active: true }),
      row({ staff_id: 'o2', role: 'owner', is_active: true }),
    ];
    expect(isLastActiveOwner(roster, 'o1')).toBe(false);
  });

  it('false when a second owner exists but is inactive — wait, that IS the last active owner', () => {
    const roster = [
      row({ staff_id: 'o1', role: 'owner', is_active: true }),
      row({ staff_id: 'o2', role: 'owner', is_active: false }),
    ];
    expect(isLastActiveOwner(roster, 'o1')).toBe(true);
  });

  it('false for a non-owner or inactive target', () => {
    const roster = [
      row({ staff_id: 'o1', role: 'owner', is_active: true }),
      row({ staff_id: 'm1', role: 'manager', is_active: true }),
      row({ staff_id: 'o2', role: 'owner', is_active: false }),
    ];
    expect(isLastActiveOwner(roster, 'm1')).toBe(false);
    expect(isLastActiveOwner(roster, 'o2')).toBe(false);
  });

  it('false for an unknown staff id', () => {
    expect(isLastActiveOwner([row({ staff_id: 'o1', role: 'owner' })], 'nope')).toBe(false);
  });
});

describe('formatLastSignIn', () => {
  it('renders an invited-but-not-signed-in label for null', () => {
    expect(formatLastSignIn(null)).toBe('Invited — not signed in');
  });

  it('formats a real timestamp', () => {
    expect(formatLastSignIn('2026-06-07T15:00:00Z', 'UTC')).toBe('Jun 7, 2026');
  });

  it('renders a dash for an unparseable value', () => {
    expect(formatLastSignIn('not-a-date')).toBe('—');
  });
});
