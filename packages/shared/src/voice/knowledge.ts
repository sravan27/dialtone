/**
 * Knowledge-retrieval threshold policy.
 *
 * The retrieval threshold is the load-bearing constraint between
 * "agent confidently quotes a chunk" and "agent says it doesn't know".
 * Set too low → the agent paraphrases an irrelevant chunk and
 * misinforms the customer (the dietary scenario in the call-scenarios
 * doc is the canonical risk: an allergen question matched against a
 * generic FAQ chunk gets answered with false confidence). Set too
 * high → spurious "I don't have that information" responses on
 * questions the KB actually covers.
 *
 * Defaults are calibrated per category. Dietary is tighter than the
 * rest because hallucination there has higher real-world cost than
 * spurious escalation.
 *
 * Per-restaurant overrides are nullable columns on restaurants. Null
 * means "use the platform default"; set values only when real preview /
 * query-log evidence shows a tenant needs tuning.
 */

export type KnowledgeCategory =
  | 'faq'
  | 'dietary'
  | 'catering'
  | 'parking'
  | 'location'
  | 'menu_detail'
  | 'about'
  | 'other';

export type EmbeddingMode = 'live' | 'mock';

export type KnowledgeThresholdOverrides = Partial<
  Record<KnowledgeCategory, number | null | undefined>
>;

/**
 * Production thresholds against OpenAI text-embedding-3-small.
 * Calibrated against the seeded fixtures: dietary clears at ~0.55
 * (tightest, safety-relevant), parking-class topics at 0.45,
 * conversational FAQ-style at 0.40. The dietary > parking > faq
 * ordering encodes the load-bearing safety property: dietary requires
 * more semantic alignment to pass, so an off-topic question mapping
 * loosely to a dietary chunk won't return it.
 *
 * The `mock` map covers deterministic mock embeddings (see embedding.ts).
 * Mock cosine values are systematically lower because the hashed-word-bag
 * model can't capture semantic similarity the way the real model does;
 * the mock map's job is to preserve the *relative* ordering, not the
 * absolute scale.
 *
 * Per-candidate filtering (not "use top candidate's category") is what
 * actually evaluates these — every result row is judged against its own
 * category's threshold. See applyThresholds().
 */
const THRESHOLDS_LIVE: Record<KnowledgeCategory, number> = {
  dietary: 0.55,
  parking: 0.45,
  location: 0.45,
  catering: 0.45,
  faq: 0.40,
  menu_detail: 0.40,
  about: 0.40,
  other: 0.40,
};

const THRESHOLDS_MOCK: Record<KnowledgeCategory, number> = {
  dietary: 0.30,
  parking: 0.25,
  location: 0.25,
  catering: 0.25,
  faq: 0.20,
  menu_detail: 0.20,
  about: 0.20,
  other: 0.20,
};

/** Default for unknown / fallback categories (live mode). */
export const DEFAULT_THRESHOLD = 0.40;

export function defaultThresholdsFor(mode: EmbeddingMode = 'live'): Record<KnowledgeCategory, number> {
  return mode === 'mock' ? { ...THRESHOLDS_MOCK } : { ...THRESHOLDS_LIVE };
}

export function getThresholds(
  mode: EmbeddingMode = 'live',
  overrides?: KnowledgeThresholdOverrides | null,
): Record<KnowledgeCategory, number> {
  const thresholds = defaultThresholdsFor(mode);
  if (!overrides) return thresholds;
  for (const category of Object.keys(thresholds) as KnowledgeCategory[]) {
    const override = overrides[category];
    if (typeof override === 'number' && Number.isFinite(override)) {
      thresholds[category] = override;
    }
  }
  return thresholds;
}

/** Returns the cosine similarity threshold for a category in the given embedding mode. */
export function thresholdFor(
  category: string | null | undefined,
  mode: EmbeddingMode = 'live',
  overrides?: KnowledgeThresholdOverrides | null,
): number {
  const map = getThresholds(mode, overrides);
  if (!category) return map.other;
  return map[category as KnowledgeCategory] ?? map.other;
}

/**
 * Per-result threshold filter.
 *
 * Each candidate is judged against its OWN category's threshold (not
 * the top-ranker's). Rationale:
 *   - The dietary safety property is preserved: a dietary chunk has to
 *     pass the dietary threshold to be returned. A weak dietary match
 *     gets dropped.
 *   - But a strong FAQ chunk that ranked second isn't blocked by a
 *     weak dietary chunk that happened to rank first.
 *   - When `categoryHint` is supplied, candidates are first narrowed
 *     to that category, then judged against that category's threshold.
 *
 * Returns the candidates that passed, plus the effective threshold
 * applied to the top survivor (for debug logging) and the highest
 * raw cosine seen across the candidate set (for the prompt's
 * empty-results contract).
 */
export function applyThresholds<T extends { source_category: string; similarity: number }>(
  candidates: T[],
  categoryHint: string | null | undefined,
  mode: EmbeddingMode = 'live',
  overrides?: KnowledgeThresholdOverrides | null,
): { passed: T[]; effectiveThreshold: number; topSimilarity: number; categoryUsed: string } {
  const filtered = categoryHint
    ? candidates.filter((c) => c.source_category === categoryHint)
    : candidates;

  const topSimilarity = filtered[0]?.similarity ?? candidates[0]?.similarity ?? 0;

  const passed = filtered.filter(
    (c) => c.similarity >= thresholdFor(c.source_category, mode, overrides),
  );

  const top = passed[0] ?? filtered[0];
  const categoryUsed = categoryHint ?? top?.source_category ?? 'other';
  const effectiveThreshold = thresholdFor(categoryUsed, mode, overrides);

  return { passed, effectiveThreshold, topSimilarity, categoryUsed };
}

/**
 * @deprecated kept for the unit-test surface. Use applyThresholds for
 * the real retrieval path.
 */
export function selectThreshold(
  topCandidateCategory: string | null | undefined,
  categoryHint?: string | null,
  mode: EmbeddingMode = 'live',
  overrides?: KnowledgeThresholdOverrides | null,
): { threshold: number; categoryUsed: string } {
  const cat = categoryHint ?? topCandidateCategory ?? 'other';
  return { threshold: thresholdFor(cat, mode, overrides), categoryUsed: cat };
}

/** Maximum chunks returned to the agent on a successful match. */
export const MAX_RESULTS_TO_AGENT = 3;

/** Top-K fetched from the DB before threshold filtering. */
export const RAW_FETCH_K = 5;

/**
 * Shape of the per-restaurant threshold override columns as selected from
 * `restaurants`. Shared by `vapi_lookup_knowledge` + `knowledge_preview` so
 * the column→override mapping lives in exactly one place.
 */
export interface KnowledgeThresholdRow {
  knowledge_threshold_faq: number | null;
  knowledge_threshold_dietary: number | null;
  knowledge_threshold_catering: number | null;
  knowledge_threshold_parking: number | null;
  knowledge_threshold_location: number | null;
  knowledge_threshold_menu_detail: number | null;
  knowledge_threshold_about: number | null;
  knowledge_threshold_other: number | null;
}

/** Maps a `restaurants` threshold row to the override map `getThresholds` accepts. */
export function toThresholdOverrides(
  row: KnowledgeThresholdRow | null,
): KnowledgeThresholdOverrides | null {
  if (!row) return null;
  return {
    faq: row.knowledge_threshold_faq,
    dietary: row.knowledge_threshold_dietary,
    catering: row.knowledge_threshold_catering,
    parking: row.knowledge_threshold_parking,
    location: row.knowledge_threshold_location,
    menu_detail: row.knowledge_threshold_menu_detail,
    about: row.knowledge_threshold_about,
    other: row.knowledge_threshold_other,
  };
}

/**
 * Picks the candidate to record on the analytics log row: the top accepted
 * result when there is one, else the best raw candidate (the "closest miss"
 * signal that drives KB gap analysis), honoring a category hint.
 */
export function pickLogCandidate<T extends { source_category: string }>(
  accepted: readonly T[],
  rows: readonly T[],
  categoryHint: string | null | undefined,
): T | null {
  if (accepted[0]) return accepted[0];
  if (!categoryHint) return rows[0] ?? null;
  return rows.find((r) => r.source_category === categoryHint) ?? null;
}

/** Rounds to a fixed number of decimals (similarity logging/debug). */
export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
