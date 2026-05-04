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
    const body = await res.text();
    throw new Error(`OpenAI embeddings ${res.status}: ${body.slice(0, 500)}`);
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
 * Algorithm:
 *  1. Lowercase + tokenize on non-alphanumeric.
 *  2. Drop common stopwords so two paraphrases of the same question
 *     score higher than two paraphrases sharing only stopwords.
 *  3. For each remaining word, derive a 1536-dim seed vector by
 *     expanding SHA-256(word) into floats.
 *  4. Sum the per-word vectors, then L2-normalize. The sum gives shared
 *     vocabulary similarity; normalization makes cosine similarity
 *     between different-length inputs comparable.
 *  5. If the input has no significant words after stopword removal
 *     (e.g. "the the the"), fall back to a hash of the raw input so
 *     the result is still deterministic and non-zero.
 */
export function mockEmbed(text: string): number[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !MOCK_STOPWORDS.has(w));

  const seeds = words.length > 0 ? words : [text.trim().toLowerCase()];

  const sum = new Float64Array(EMBEDDING_DIMS);
  for (const word of seeds) {
    const v = expandHashToVector(word);
    for (let i = 0; i < EMBEDDING_DIMS; i++) {
      sum[i]! += v[i]!;
    }
  }

  // L2-normalize.
  let mag = 0;
  for (let i = 0; i < EMBEDDING_DIMS; i++) {
    mag += sum[i]! * sum[i]!;
  }
  mag = Math.sqrt(mag);
  if (mag === 0) {
    // Degenerate input — fall through to a deterministic constant.
    sum[0] = 1;
    mag = 1;
  }
  const out = new Array<number>(EMBEDDING_DIMS);
  for (let i = 0; i < EMBEDDING_DIMS; i++) {
    out[i] = sum[i]! / mag;
  }
  return out;
}

/**
 * Expand SHA-256 of `word` into a 1536-dim float vector.
 * Each successive 32-byte hash gives 8 float32s; we need 192 hashes to
 * cover 1536 floats. Outputs are centered around 0 so summed vectors
 * don't blow up in one direction.
 */
function expandHashToVector(word: string): Float64Array {
  const out = new Float64Array(EMBEDDING_DIMS);
  let written = 0;
  let counter = 0;
  while (written < EMBEDDING_DIMS) {
    const h = createHash('sha256');
    h.update(`${word}:${counter}`);
    const buf = h.digest();
    // Each byte contributes one float in [-1, 1).
    for (let i = 0; i < buf.length && written < EMBEDDING_DIMS; i++) {
      out[written++] = (buf[i]! - 128) / 128;
    }
    counter++;
  }
  return out;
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
