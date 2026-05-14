import { describe, expect, it } from 'vitest';
import {
  alcoholDenyListedStates,
  isAlcoholAllowedInState,
} from '../../src/policy/alcohol-policy';

describe('isAlcoholAllowedInState', () => {
  it('returns false for known deny-list states', () => {
    expect(isAlcoholAllowedInState('TX')).toBe(false);
    expect(isAlcoholAllowedInState('PA')).toBe(false);
    expect(isAlcoholAllowedInState('UT')).toBe(false);
  });

  it('returns true for known allow-list states', () => {
    expect(isAlcoholAllowedInState('IL')).toBe(true); // Sui's Sushi seed home
    expect(isAlcoholAllowedInState('CA')).toBe(true);
    expect(isAlcoholAllowedInState('NY')).toBe(true);
  });

  it('matches case-insensitively', () => {
    expect(isAlcoholAllowedInState('tx')).toBe(false);
    expect(isAlcoholAllowedInState(' Tx ')).toBe(false);
    expect(isAlcoholAllowedInState('il')).toBe(true);
  });

  it('returns true (fail-open) for null / undefined / empty input', () => {
    // Unknown state isn't on the deny list by definition. The toggle
    // gate is the negative case — fail-open keeps the gate from
    // becoming a fail-closed footgun for restaurants without a
    // location.state set yet.
    expect(isAlcoholAllowedInState(null)).toBe(true);
    expect(isAlcoholAllowedInState(undefined)).toBe(true);
    expect(isAlcoholAllowedInState('')).toBe(true);
  });

  it('returns true for state codes not on the list (e.g. typos, non-US)', () => {
    expect(isAlcoholAllowedInState('XX')).toBe(true);
    expect(isAlcoholAllowedInState('ZZ')).toBe(true);
  });
});

describe('alcoholDenyListedStates', () => {
  it('returns the canonical 17-state deny list (per CSV snapshot 2026-05-13)', () => {
    const list = alcoholDenyListedStates();
    expect(list.length).toBe(17);
    // A few representative entries the admin Settings page surfaces
    // verbatim — locking these prevents an accidental JSON edit from
    // shipping with the wrong list.
    expect(list).toContain('TX');
    expect(list).toContain('PA');
    expect(list).toContain('NJ');
    expect(list).toContain('NV');
  });

  it('returns a frozen array (no accidental mutation by callers)', () => {
    const list = alcoholDenyListedStates();
    expect(Object.isFrozen(list)).toBe(true);
  });
});
