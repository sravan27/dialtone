import { describe, expect, it } from 'vitest';

import {
  KNOWLEDGE_THRESHOLD_CONFIGS,
  parseThresholdInput,
  thresholdInputValue,
  thresholdPlaceholder,
} from '../src/lib/knowledge-thresholds';

const dietary = KNOWLEDGE_THRESHOLD_CONFIGS.find((config) => config.category === 'dietary')!;
const faq = KNOWLEDGE_THRESHOLD_CONFIGS.find((config) => config.category === 'faq')!;

describe('knowledge threshold settings helpers', () => {
  it('formats defaults and current values for numeric inputs', () => {
    expect(thresholdPlaceholder(dietary)).toBe('0.55');
    expect(thresholdInputValue(0.65)).toBe('0.65');
    expect(thresholdInputValue(null)).toBe('');
  });

  it('parses a blank input as reset-to-default null', () => {
    expect(parseThresholdInput('   ', faq)).toEqual({ value: null, error: null });
  });

  it('rounds valid inputs to two decimals', () => {
    expect(parseThresholdInput('0.456', faq)).toEqual({ value: 0.46, error: null });
  });

  it('allows non-dietary thresholds between 0 and 1', () => {
    expect(parseThresholdInput('0', faq)).toEqual({ value: 0, error: null });
    expect(parseThresholdInput('1', faq)).toEqual({ value: 1, error: null });
  });

  it('enforces the dietary safety floor', () => {
    const parsed = parseThresholdInput('0.45', dietary);
    expect(parsed.value).toBeNull();
    expect(parsed.error).toContain('between 0.50 and 1.00');
  });

  it('rejects non-numeric values', () => {
    const parsed = parseThresholdInput('not-a-number', faq);
    expect(parsed.value).toBeNull();
    expect(parsed.error).toBe('FAQ must be a number.');
  });
});
