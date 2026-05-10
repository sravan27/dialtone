import { describe, expect, it } from 'vitest';

import {
  centsToSpokenDollars,
  formatPhoneForSpeech,
  joinSpoken,
  numberToWords,
} from '../../src/voice/numbers';

describe('numberToWords', () => {
  it.each([
    [0, 'zero'],
    [1, 'one'],
    [12, 'twelve'],
    [19, 'nineteen'],
    [20, 'twenty'],
    [21, 'twenty-one'],
    [47, 'forty-seven'],
    [99, 'ninety-nine'],
    [100, 'one hundred'],
    [101, 'one hundred one'],
    [250, 'two hundred fifty'],
    [999, 'nine hundred ninety-nine'],
  ])('%i → %s', (n, expected) => {
    expect(numberToWords(n)).toBe(expected);
  });

  it('rejects negative input', () => {
    expect(() => numberToWords(-1)).toThrow();
  });

  it('rejects numbers beyond 999', () => {
    expect(() => numberToWords(1000)).toThrow();
  });
});

describe('centsToSpokenDollars', () => {
  it.each([
    [0, 'zero dollars'],
    [1, 'one cent'],
    [99, 'ninety-nine cents'],
    [100, 'one dollar'],
    [150, 'one dollar and fifty cents'],
    [2280, 'twenty-two dollars and eighty cents'],
    [2000, 'twenty dollars'],
    [10001, 'one hundred dollars and one cent'],
  ])('%i¢ → %s', (cents, expected) => {
    expect(centsToSpokenDollars(cents)).toBe(expected);
  });

  it('rejects negative cents', () => {
    expect(() => centsToSpokenDollars(-50)).toThrow();
  });
});

describe('joinSpoken', () => {
  it('handles empty list', () => {
    expect(joinSpoken([])).toBe('');
  });
  it('handles single element', () => {
    expect(joinSpoken(['pepperoni'])).toBe('pepperoni');
  });
  it('handles two elements with "and"', () => {
    expect(joinSpoken(['pepperoni', 'olives'])).toBe('pepperoni and olives');
  });
  it('uses Oxford comma for 3+', () => {
    expect(joinSpoken(['a', 'b', 'c'])).toBe('a, b, and c');
    expect(joinSpoken(['a', 'b', 'c', 'd'])).toBe('a, b, c, and d');
  });
});

describe('formatPhoneForSpeech', () => {
  it('formats US E.164 as comma-separated digit groups (3-3-4)', () => {
    // Issue #119 — commas trigger ElevenLabs natural pauses
    // consistently; the earlier "(901) 555-1234" relied on TTS to
    // interpret parens/hyphens as pauses and that grouped
    // inconsistently across calls.
    expect(formatPhoneForSpeech('+19015551234')).toBe('901, 555, 1234');
  });
  it('formats bare 10-digit US the same way', () => {
    expect(formatPhoneForSpeech('9015551234')).toBe('901, 555, 1234');
  });
  it('keeps + and country code for international numbers', () => {
    expect(formatPhoneForSpeech('+447911123456')).toBe('+447911123456');
  });
  it('returns empty string for empty input', () => {
    expect(formatPhoneForSpeech('')).toBe('');
  });
  it('falls back to plain digits when input is non-standard', () => {
    expect(formatPhoneForSpeech('555-1212')).toBe('5551212');
  });
});
