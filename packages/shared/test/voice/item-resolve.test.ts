import { describe, expect, it } from 'vitest';

import { normalizeItemName, resolveMenuItemId } from '../../src/voice/menu';

const ITEMS = [
  { id: 'a', name: 'California Roll' },
  { id: 'b', name: 'Spicy Tuna Roll' },
  { id: 'c', name: 'Miso Soup' },
];

describe('normalizeItemName', () => {
  it('lowercases, drops a leading "the", and collapses punctuation', () => {
    expect(normalizeItemName('The California Roll!')).toBe('california roll');
    expect(normalizeItemName('  Spicy   Tuna  Roll ')).toBe('spicy tuna roll');
    expect(normalizeItemName('Miso Soup')).toBe('miso soup');
  });
});

describe('resolveMenuItemId', () => {
  it('resolves a unique normalized-exact match', () => {
    expect(resolveMenuItemId(ITEMS, 'California Roll')).toBe('a');
    expect(resolveMenuItemId(ITEMS, 'the california roll')).toBe('a');
    expect(resolveMenuItemId(ITEMS, 'CALIFORNIA ROLL')).toBe('a');
    expect(resolveMenuItemId(ITEMS, 'Miso Soup')).toBe('c');
  });

  it('returns null for null / empty / whitespace queries', () => {
    expect(resolveMenuItemId(ITEMS, null)).toBeNull();
    expect(resolveMenuItemId(ITEMS, undefined)).toBeNull();
    expect(resolveMenuItemId(ITEMS, '')).toBeNull();
    expect(resolveMenuItemId(ITEMS, '   ')).toBeNull();
    expect(resolveMenuItemId(ITEMS, '!!!')).toBeNull();
  });

  it('returns null when nothing matches (caller falls back to un-scoped)', () => {
    expect(resolveMenuItemId(ITEMS, 'Dragon Roll')).toBeNull();
    // Partial / fuzzy is intentionally NOT matched — conservative only.
    expect(resolveMenuItemId(ITEMS, 'roll')).toBeNull();
    expect(resolveMenuItemId(ITEMS, 'california')).toBeNull();
  });

  it('returns null on ambiguous multi-match rather than guessing', () => {
    const dupes = [
      { id: 'x', name: 'House Roll' },
      { id: 'y', name: 'house roll' },
    ];
    expect(resolveMenuItemId(dupes, 'House Roll')).toBeNull();
  });
});
