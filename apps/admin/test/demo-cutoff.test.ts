import { describe, expect, it } from 'vitest';

import { isVisibleUnderCutoff } from '../src/lib/demo-cutoff';

describe('isVisibleUnderCutoff', () => {
  const cutoff = '2026-06-08T15:00:00.000Z';

  it('shows everything when the cutoff is null/undefined/empty', () => {
    expect(isVisibleUnderCutoff('2020-01-01T00:00:00.000Z', null)).toBe(true);
    expect(isVisibleUnderCutoff('2020-01-01T00:00:00.000Z', undefined)).toBe(true);
    expect(isVisibleUnderCutoff('2020-01-01T00:00:00.000Z', '')).toBe(true);
  });

  it('hides orders created strictly before the cutoff', () => {
    expect(isVisibleUnderCutoff('2026-06-08T14:59:59.999Z', cutoff)).toBe(false);
    expect(isVisibleUnderCutoff('2026-06-08T00:00:00.000Z', cutoff)).toBe(false);
  });

  it('shows orders created at or after the cutoff', () => {
    expect(isVisibleUnderCutoff(cutoff, cutoff)).toBe(true); // exactly at cutoff
    expect(isVisibleUnderCutoff('2026-06-08T15:00:00.001Z', cutoff)).toBe(true);
    expect(isVisibleUnderCutoff('2026-06-09T09:00:00.000Z', cutoff)).toBe(true);
  });
});
