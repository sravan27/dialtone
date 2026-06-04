/**
 * Embedding helpers for the knowledge base.
 *
 * Uses OpenAI `text-embedding-3-small` (1536 dimensions). Mirrors the
 * Stripe / Telnyx mock-mode pattern: when `OPENAI_API_KEY` is unset
 * (and `OPENAI_MOCK_MODE !== 'never'`), returns deterministic 1536-dim
 * normalized vectors derived from the input text. This keeps the local
 * dev stack and the integration test suite working without an OpenAI
 * test account.
 *
 * The mock vectors are *content-aware*: they're built by hashing
 * individual lowercase words in the input and accumulating per-word
 * 1536-dim vectors into the result. Two inputs sharing key vocabulary
 * therefore score higher cosine similarity than two with disjoint
 * vocabulary — exactly the relative-similarity property the integration
 * tests rely on. Identical inputs produce bitwise-identical vectors.
 *
 * NOT semantic in any meaningful sense — does not understand "salmon"
 * vs "fish" — but for the small, owner-curated corpora the test suite
 * uses, it gives a reliable signal that lets the suite assert real
 * thresholds without burning OpenAI credits on every CI run.
 */

import { createHash } from 'node:crypto';

export const EMBEDDING_DIMS = 1536;
export const EMBEDDING_MODEL = 'text-embedding-3-small';

export interface EmbedResult {
  vector: number[];
  model: string;
  mode: 'live' | 'mock';
}

/** Normalize stop-word noise out of the mock embedding seed words. */
const MOCK_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'do', 'does',
  'for', 'from', 'has', 'have', 'i', 'in', 'is', 'it', 'its',
  'me', 'my', 'of', 'on', 'or', 'our', 'so', 'that', 'the',
  'their', 'this', 'to', 'was', 'we', 'what', 'where', 'will',
  'with', 'you', 'your',
]);

/**
 * Public entry: embed a single text string.
 *
 * @param text  The text to embed. Empty / whitespace-only input throws.
 * @param opts.openaiKey  Optional OpenAI key override. Falls back to
 *                        `process.env.OPENAI_API_KEY` / `Deno.env.OPENAI_API_KEY`
 *                        depending on runtime.
 * @param opts.mockMode   When 'never', mock-mode is disabled and a
 *                        missing key throws. Default reads from
 *                        `OPENAI_MOCK_MODE` env var.
 */
export async function embedText(
  text: string,
  opts: { openaiKey?: string; mockMode?: string } = {},
): Promise<EmbedResult> {
  if (!text || !text.trim()) {
    throw new Error('embedText: input must be non-empty');
  }

  const key = opts.openaiKey ?? readEnv('OPENAI_API_KEY');
  const mockMode = opts.mockMode ?? readEnv('OPENAI_MOCK_MODE');

  if (!key) {
    if (mockMode === 'never') {
      throw new Error('OPENAI_API_KEY is required (OPENAI_MOCK_MODE=never)');
    }
    return { vector: mockEmbed(text), model: 'mock', mode: 'mock' };
  }

  const vector = await callOpenAI(text, key);
  return { vector, model: EMBEDDING_MODEL, mode: 'live' };
}

/**
 * Embed multiple texts in one HTTP call when live, or per-item mock when
 * the key is unset. OpenAI accepts up to 2048 inputs per request; we cap
 * at 96 to keep request bodies small and predictable.
 */
export async function embedBatch(
  texts: string[],
  opts: { openaiKey?: string; mockMode?: string } = {},
): Promise<EmbedResult[]> {
  if (texts.length === 0) return [];
  for (const t of texts) {
    if (!t || !t.trim()) {
      throw new Error('embedBatch: every input must be non-empty');
    }
  }

  const key = opts.openaiKey ?? readEnv('OPENAI_API_KEY');
  const mockMode = opts.mockMode ?? readEnv('OPENAI_MOCK_MODE');

  if (!key) {
    if (mockMode === 'never') {
      throw new Error('OPENAI_API_KEY is required (OPENAI_MOCK_MODE=never)');
    }
    return texts.map((t) => ({
      vector: mockEmbed(t),
      model: 'mock',
      mode: 'mock' as const,
    }));
  }

  const out: EmbedResult[] = [];
  const BATCH = 96;
  for (let i = 0; i < texts.length; i += BATCH) {
    const slice = texts.slice(i, i + BATCH);
    const vectors = await callOpenAIBatch(slice, key);
    for (const v of vectors) {
      out.push({ vector: v, model: EMBEDDING_MODEL, mode: 'live' });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// OpenAI wire calls
// ---------------------------------------------------------------------------

async function callOpenAI(text: string, key: string): Promise<number[]> {
  const res = await callOpenAIBatch([text], key);
  if (res.length !== 1) throw new Error('OpenAI returned unexpected count');
  return res[0]!;
}

async function callOpenAIBatch(inputs: string[], key: string): Promise<number[][]> {
  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ model: EMBEDDING_MODEL, input: inputs }),
  });
  if (!res.ok) {
    // Parse the error body for the structured `code` field only — do NOT
    // include the raw body in the thrown message, as it may contain partial
    // key material (e.g. OpenAI's 401 "Incorrect API key provided: sk_…").
    let errorCode: string | undefined;
    try {
      const errJson = (await res.json()) as { error?: { code?: string; type?: string } };
      errorCode = errJson?.error?.code ?? errJson?.error?.type;
    } catch {
      // Non-JSON error body — fall through to generic message.
    }
    const detail = errorCode ? ` (${errorCode})` : '';
    throw new Error(`OpenAI embeddings ${res.status}${detail}`);
  }
  const json = (await res.json()) as { data: { embedding: number[] }[] };
  return json.data.map((d) => d.embedding);
}

// ---------------------------------------------------------------------------
// Mock embedding (deterministic, content-aware)
// ---------------------------------------------------------------------------

/**
 * Build a deterministic 1536-dim L2-normalized vector from the input.
 *
 * Algorithm — sparse per-word activation:
 *  1. Lowercase + tokenize on non-alphanumeric.
 *  2. Drop common stopwords so two paraphrases of the same question
 *     score higher than two paraphrases sharing only stopwords.
 *  3. Stem each remaining word via crude prefix truncation so "park" /
 *     "parking" / "parks" hash to the same dimension. Without stemming
 *     the mock can't bridge real owner content (which uses "parking",
 *     "parties") to caller queries (which use "park", "party").
 *  4. Each unique stemmed token activates ONE specific dimension —
 *     `hash(stem) mod 1536` — set to value 1 (additive on duplicates).
 *  5. L2-normalize the result.
 *
 * Sparse activation keeps the cosine value tightly tied to actual
 * shared-vocabulary count; the prior dense-hash-spread version drowned
 * the signal in random per-dimension noise so cosines were ~0.05 across
 * the board. With sparse activation, two texts sharing N stems clear a
 * cosine of N / sqrt(|q| * |c|), a meaningful signal on small inputs.
 *
 * NOT semantic in any meaningful sense — does not understand "salmon"
 * vs "fish" — but for owner-curated test corpora (where caller queries
 * literally name what they want) it gives a reliable retrieval signal.
 */
export function mockEmbed(text: string): number[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !MOCK_STOPWORDS.has(w));

  const tokens = words.length > 0 ? words : [text.trim().toLowerCase()];

  // Bucket by stem so "park" / "parking" / "parks" share a dimension.
  const stems: Record<string, number> = {};
  for (const w of tokens) {
    const stem = stemFor(w);
    stems[stem] = (stems[stem] ?? 0) + 1;
  }

  const out = new Float64Array(EMBEDDING_DIMS);
  for (const [stem, count] of Object.entries(stems)) {
    const dim = hashStemToDimension(stem);
    out[dim]! += count;
  }

  // L2-normalize.
  let mag = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i++) {
    mag += out[i]! * out[i]!;
  }
  mag = Math.sqrt(mag);
  if (mag === 0) {
    out[0] = 1;
    mag = 1;
  }
  const result = new Array<number>(EMBEDDING_DIMS);
  for (let i = 0; i < EMBEDDING_DIMS; i++) {
    result[i] = out[i]! / mag;
  }
  return result;
}

/**
 * Crude stemmer: truncate to a 4-character prefix when the word is
 * long enough. Captures the common case ("parking"/"park" → "park",
 * "parties"/"party" → "part", "reservations"/"reservation" → "rese")
 * without pulling in a real morphology library. Short words pass
 * through unchanged.
 */
function stemFor(word: string): string {
  if (word.length <= 4) return word;
  return word.slice(0, 4);
}

/**
 * Map a stem to a single dimension index in [0, EMBEDDING_DIMS) via
 * SHA-256. Uses the first 4 bytes as a uint32 modulo dim count.
 */
function hashStemToDimension(stem: string): number {
  const h = createHash('sha256').update(stem).digest();
  const u32 = (h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!;
  return Math.abs(u32) % EMBEDDING_DIMS;
}

// ---------------------------------------------------------------------------
// Tiny env reader that works in both Node and Deno
// ---------------------------------------------------------------------------

function readEnv(name: string): string | undefined {
  // Deno
  const deno = (globalThis as { Deno?: { env?: { get: (k: string) => string | undefined } } }).Deno;
  if (deno?.env?.get) {
    const v = deno.env.get(name);
    if (v) return v;
  }
  // Node
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  if (proc?.env) {
    return proc.env[name];
  }
  return undefined;
}
