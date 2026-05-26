import { describe, expect, it } from 'vitest';
import { applyPhoneMask, extractDigits, formatPhoneDisplay } from '../src/lib/phone';

describe('applyPhoneMask', () => {
  it('returns empty for empty input', () => {
    expect(applyPhoneMask('')).toBe('');
  });

  it('masks progressively as digits are typed', () => {
    expect(applyPhoneMask('9')).toBe('(9');
    expect(applyPhoneMask('90')).toBe('(90');
    expect(applyPhoneMask('901')).toBe('(901');
    expect(applyPhoneMask('9014')).toBe('(901) 4');
    expect(applyPhoneMask('90146')).toBe('(901) 46');
    expect(applyPhoneMask('901468')).toBe('(901) 468');
    expect(applyPhoneMask('9014689')).toBe('(901) 468-9');
    expect(applyPhoneMask('9014689344')).toBe('(901) 468-9344');
  });

  it('strips already-formatted input back to digits before re-masking', () => {
    expect(applyPhoneMask('(901) 468-9344')).toBe('(901) 468-9344');
    expect(applyPhoneMask('901-468-9344')).toBe('(901) 468-9344');
    expect(applyPhoneMask('901.468.9344')).toBe('(901) 468-9344');
    expect(applyPhoneMask('901 468 9344')).toBe('(901) 468-9344');
  });

  it('strips a leading "1" country code when pasting 11-digit input', () => {
    expect(applyPhoneMask('19014689344')).toBe('(901) 468-9344');
    expect(applyPhoneMask('+19014689344')).toBe('(901) 468-9344');
    expect(applyPhoneMask('1 (901) 468-9344')).toBe('(901) 468-9344');
    expect(applyPhoneMask('1-901-468-9344')).toBe('(901) 468-9344');
  });

  it('caps at 10 digits — extra typing is ignored', () => {
    expect(applyPhoneMask('9014689344999')).toBe('(901) 468-9344');
  });

  it('discards alphabetic characters', () => {
    expect(applyPhoneMask('abc901def468')).toBe('(901) 468');
  });
});

describe('extractDigits', () => {
  it('extracts pure digits from a masked display', () => {
    expect(extractDigits('(901) 468-9344')).toBe('9014689344');
  });

  it('extracts digits from raw E.164 with leading "+"', () => {
    expect(extractDigits('+19014689344')).toBe('9014689344');
  });

  it('drops leading "1" only when total length is exactly 11', () => {
    expect(extractDigits('19014689344')).toBe('9014689344');
    // 10 digits starting with "1" is a valid US number (NPA 175...),
    // not a country-code prefix — must not be stripped.
    expect(extractDigits('1234567890')).toBe('1234567890');
  });

  it('returns empty for empty input', () => {
    expect(extractDigits('')).toBe('');
  });

  it('returns partial digits for incomplete input (caller validates length)', () => {
    expect(extractDigits('(901) 46')).toBe('90146');
    expect(extractDigits('901')).toBe('901');
  });
});

describe('formatPhoneDisplay', () => {
  it('formats a complete 10-digit string for display', () => {
    expect(formatPhoneDisplay('9014689344')).toBe('(901) 468-9344');
  });

  it('returns empty string for invalid input lengths', () => {
    expect(formatPhoneDisplay('')).toBe('');
    expect(formatPhoneDisplay('901')).toBe('');
    expect(formatPhoneDisplay('90146893441234')).toBe('');
  });

  it('returns empty string for non-digit characters', () => {
    expect(formatPhoneDisplay('(901) 468-9344')).toBe('');
    expect(formatPhoneDisplay('+19014689344')).toBe('');
  });
});
