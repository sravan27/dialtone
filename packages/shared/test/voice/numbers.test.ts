import { describe, expect, it } from 'vitest';

import {
  centsToSpokenDollars,
  formatPhoneForSpeech,
  formatPhoneForVerbatimSpeech,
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

describe('formatPhoneForVerbatimSpeech (#227 callback goodbye)', () => {
  // Live transcript regression: end_call's system-spoken goodbye
  // (no LLM in between) read "1143" as "eleven forty-three" when
  // handed "629, 250, 1143" by formatPhoneForSpeech. The verbatim
  // variant spells each digit so TTS reads them one-by-one.
  it('spells out a US E.164 number with country code', () => {
    expect(formatPhoneForVerbatimSpeech('+19015551234')).toBe(
      'nine zero one, five five five, one two three four',
    );
  });

  it('spells out a bare 10-digit US number', () => {
    expect(formatPhoneForVerbatimSpeech('9015551234')).toBe(
      'nine zero one, five five five, one two three four',
    );
  });

  it('eliminates the "eleven forty-three" TTS misread on the line-number group', () => {
    // The exact failure mode from the live transcript: +16292501143
    // read as "629 250 11 43" by TTS via the bare digit form. Verbatim
    // form forces digit-by-digit reading.
    const result = formatPhoneForVerbatimSpeech('+16292501143');
    expect(result).toBe('six two nine, two five zero, one one four three');
    // Negative-control: no 2-digit number words like "eleven" or
    // "forty-three" can slip through.
    expect(result).not.toContain('eleven');
    expect(result).not.toContain('forty');
  });

  it('returns "" for empty input', () => {
    expect(formatPhoneForVerbatimSpeech('')).toBe('');
  });

  it('falls back to digit-by-digit on non-10/11-digit input', () => {
    expect(formatPhoneForVerbatimSpeech('+447911123456')).toBe(
      'four four seven nine one one one two three four five six',
    );
  });
});
