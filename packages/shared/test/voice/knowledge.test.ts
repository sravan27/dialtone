import { describe, expect, it } from 'vitest';

import {
  DEFAULT_THRESHOLD,
  applyThresholds,
  pickLogCandidate,
  roundTo,
  selectThreshold,
  thresholdFor,
  toThresholdOverrides,
} from '../../src/voice/knowledge';

describe('thresholdFor (live mode, default)', () => {
  it('returns the dietary threshold for "dietary"', () => {
    expect(thresholdFor('dietary')).toBe(0.55);
  });

  it('returns 0.45 for parking, location, catering', () => {
    expect(thresholdFor('parking')).toBe(0.45);
    expect(thresholdFor('location')).toBe(0.45);
    expect(thresholdFor('catering')).toBe(0.45);
  });

  it('returns the default 0.40 for faq, menu_detail, about, other', () => {
    expect(thresholdFor('faq')).toBe(0.40);
    expect(thresholdFor('menu_detail')).toBe(0.40);
    expect(thresholdFor('about')).toBe(0.40);
    expect(thresholdFor('other')).toBe(0.40);
  });

  it('falls back to the default for unknown / null categories', () => {
    expect(thresholdFor('made_up_category')).toBe(DEFAULT_THRESHOLD);
    expect(thresholdFor(null)).toBe(DEFAULT_THRESHOLD);
    expect(thresholdFor(undefined)).toBe(DEFAULT_THRESHOLD);
  });

  it('locks the dietary > parking > faq invariant (load-bearing safety property)', () => {
    expect(thresholdFor('dietary')).toBeGreaterThan(thresholdFor('parking'));
    expect(thresholdFor('parking')).toBeGreaterThan(thresholdFor('faq'));
  });

  it('uses per-restaurant overrides when present', () => {
    expect(thresholdFor('dietary', 'live', { dietary: 0.65 })).toBe(0.65);
    expect(thresholdFor('parking', 'live', { dietary: 0.65 })).toBe(0.45);
  });

  it('treats null overrides as defaults', () => {
    expect(thresholdFor('dietary', 'live', { dietary: null })).toBe(0.55);
  });
});

describe('thresholdFor (mock mode)', () => {
  it('returns scaled-down thresholds for mock embeddings', () => {
    expect(thresholdFor('dietary', 'mock')).toBeLessThan(thresholdFor('dietary', 'live'));
    expect(thresholdFor('faq', 'mock')).toBeLessThan(thresholdFor('faq', 'live'));
  });

  it('preserves the dietary > faq ordering in mock mode', () => {
    expect(thresholdFor('dietary', 'mock')).toBeGreaterThan(thresholdFor('faq', 'mock'));
  });
});

describe('selectThreshold (compat helper)', () => {
  it('uses the category_hint when provided, regardless of top candidate', () => {
    const r = selectThreshold('faq', 'dietary');
    expect(r.threshold).toBe(0.55);
    expect(r.categoryUsed).toBe('dietary');
  });

  it('falls back to the top candidate category when no hint is given', () => {
    const r = selectThreshold('parking', null);
    expect(r.threshold).toBe(0.45);
    expect(r.categoryUsed).toBe('parking');
  });

  it('falls back to default when neither hint nor candidate are present', () => {
    const r = selectThreshold(null, null);
    expect(r.threshold).toBe(DEFAULT_THRESHOLD);
  });

  it('switches to mock-mode thresholds when mode=mock', () => {
    const live = selectThreshold('dietary', null, 'live');
    const mock = selectThreshold('dietary', null, 'mock');
    expect(mock.categoryUsed).toBe('dietary');
    expect(mock.threshold).toBeLessThan(live.threshold);
  });

  it('reports overridden thresholds', () => {
    const r = selectThreshold('faq', null, 'live', { faq: 0.62 });
    expect(r.threshold).toBe(0.62);
    expect(r.categoryUsed).toBe('faq');
  });
});

describe('applyThresholds', () => {
  it('returns candidates that clear their own category threshold', () => {
    const candidates = [
      { source_category: 'dietary', similarity: 0.50 }, // below dietary 0.55, drop
      { source_category: 'faq', similarity: 0.45 },     // above faq 0.40, keep
      { source_category: 'parking', similarity: 0.30 }, // below parking 0.45, drop
    ];
    const r = applyThresholds(candidates, null);
    expect(r.passed).toHaveLength(1);
    expect(r.passed[0]?.source_category).toBe('faq');
  });

  it('preserves the dietary safety property — weak dietary match dropped', () => {
    // Top-ranked candidate is a dietary chunk at 0.40 — well above the
    // FAQ threshold but below the dietary threshold. Must NOT be returned.
    const candidates = [
      { source_category: 'dietary', similarity: 0.40 },
    ];
    const r = applyThresholds(candidates, null);
    expect(r.passed).toHaveLength(0);
    expect(r.topSimilarity).toBe(0.40);
  });

  it('narrows by category_hint and applies that category threshold', () => {
    const candidates = [
      { source_category: 'dietary', similarity: 0.65 },
      { source_category: 'faq', similarity: 0.50 },
    ];
    const r = applyThresholds(candidates, 'faq');
    // Hint narrows to FAQ only; dietary chunk excluded.
    expect(r.passed).toHaveLength(1);
    expect(r.passed[0]?.source_category).toBe('faq');
  });

  it('reports the highest cosine in topSimilarity even when nothing passes', () => {
    const candidates = [
      { source_category: 'dietary', similarity: 0.30 },
      { source_category: 'faq', similarity: 0.20 },
    ];
    const r = applyThresholds(candidates, null);
    expect(r.passed).toHaveLength(0);
    expect(r.topSimilarity).toBe(0.30);
  });

  it('applies overrides per candidate category', () => {
    const candidates = [
      { source_category: 'dietary', similarity: 0.60 },
      { source_category: 'faq', similarity: 0.45 },
    ];
    const r = applyThresholds(candidates, null, 'live', { dietary: 0.65 });
    expect(r.passed).toHaveLength(1);
    expect(r.passed[0]?.source_category).toBe('faq');
    expect(r.effectiveThreshold).toBe(0.40);
  });
});

describe('toThresholdOverrides', () => {
  it('returns null for a null row', () => {
    expect(toThresholdOverrides(null)).toBeNull();
  });

  it('maps DB columns to the override map (nulls passed through)', () => {
    const overrides = toThresholdOverrides({
      knowledge_threshold_faq: 0.5,
      knowledge_threshold_dietary: null,
      knowledge_threshold_catering: null,
      knowledge_threshold_parking: null,
      knowledge_threshold_location: null,
      knowledge_threshold_menu_detail: null,
      knowledge_threshold_about: null,
      knowledge_threshold_other: null,
    });
    expect(thresholdFor('faq', 'live', overrides)).toBe(0.5);
    expect(thresholdFor('dietary', 'live', overrides)).toBe(0.55);
  });
});

describe('pickLogCandidate', () => {
  const rows = [
    { source_category: 'faq', n: 1 },
    { source_category: 'dietary', n: 2 },
  ];

  it('prefers the top accepted result', () => {
    expect(pickLogCandidate([{ source_category: 'about', n: 9 }], rows, null)?.n).toBe(9);
  });

  it('falls back to the best raw candidate when nothing was accepted', () => {
    expect(pickLogCandidate([], rows, null)?.n).toBe(1);
  });

  it('honors a category hint on the fallback', () => {
    expect(pickLogCandidate([], rows, 'dietary')?.n).toBe(2);
  });

  it('returns null when there is nothing to log', () => {
    expect(pickLogCandidate([], [], 'faq')).toBeNull();
  });
});

describe('roundTo', () => {
  it('rounds to the requested decimals', () => {
    expect(roundTo(0.123456, 3)).toBe(0.123);
    expect(roundTo(0.123456, 4)).toBe(0.1235);
  });
});
