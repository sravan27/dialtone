/**
 * Chunking strategy for knowledge_sources -> knowledge_chunks.
 *
 * Goals:
 *   - Keep chunks under ~500 tokens (well below text-embedding-3-small's
 *     8191 limit; the practical bound is retrieval quality, not the
 *     model's context window).
 *   - Prefer paragraph boundaries first, then sentence boundaries, so
 *     coherent topics stay together.
 *   - Apply a small overlap between successive chunks so a topic
 *     straddling a boundary is still queryable from at least one chunk.
 *
 * Token counting: cl100k_base loaders are heavy in Deno; we approximate
 * tokens as ceil(words * 1.3). Stored on `knowledge_chunks.token_count`
 * for cost/perf tuning later, not for any correctness path.
 */

const DEFAULT_TARGET_TOKENS = 400;
const DEFAULT_MAX_TOKENS = 500;
const DEFAULT_OVERLAP_TOKENS = 50;

export interface ChunkOptions {
  targetTokens?: number;
  maxTokens?: number;
  overlapTokens?: number;
}

export interface KnowledgeChunk {
  chunk_index: number;
  content: string;
  token_count: number;
}

/**
 * Split a knowledge source body into chunks suitable for embedding.
 * Throws on empty / whitespace-only input.
 */
export function chunkBody(body: string, opts: ChunkOptions = {}): KnowledgeChunk[] {
  const target = opts.targetTokens ?? DEFAULT_TARGET_TOKENS;
  const max = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  const overlap = opts.overlapTokens ?? DEFAULT_OVERLAP_TOKENS;

  const trimmed = body.trim();
  if (!trimmed) {
    throw new Error('chunkBody: body is empty');
  }

  // Short body — single chunk.
  if (approxTokens(trimmed) <= max) {
    return [{ chunk_index: 0, content: trimmed, token_count: approxTokens(trimmed) }];
  }

  // Split paragraphs (\n\n+).
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let buffer = '';

  const flush = () => {
    if (buffer.trim()) chunks.push(buffer.trim());
    buffer = '';
  };

  for (const para of paragraphs) {
    const paraTokens = approxTokens(para);

    if (paraTokens <= max) {
      // Whole paragraph fits. Pack into the current buffer if there's room.
      const combined = buffer ? `${buffer}\n\n${para}` : para;
      if (approxTokens(combined) <= target) {
        buffer = combined;
      } else {
        flush();
        buffer = para;
      }
      continue;
    }

    // Paragraph itself too big — split on sentences.
    flush();
    const sentences = splitSentences(para);
    for (const sentence of sentences) {
      const sentenceTokens = approxTokens(sentence);
      const combined = buffer ? `${buffer} ${sentence}` : sentence;
      const combinedTokens = approxTokens(combined);

      if (combinedTokens <= max) {
        buffer = combined;
      } else {
        flush();
        // Single sentence longer than max — emit it standalone (rare for
        // owner-curated copy; an over-long sentence is on the author).
        if (sentenceTokens > max) {
          chunks.push(sentence);
          buffer = '';
        } else {
          buffer = sentence;
        }
      }
    }
    flush();
  }

  flush();

  // Apply overlap by re-prepending the tail of the previous chunk.
  // First chunk has no overlap (no previous to take from).
  if (overlap > 0 && chunks.length > 1) {
    const withOverlap: string[] = [chunks[0]!];
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1]!;
      const tail = takeTailWords(prev, overlap);
      withOverlap.push(tail ? `${tail} ${chunks[i]}` : chunks[i]!);
    }
    return withOverlap.map((content, idx) => ({
      chunk_index: idx,
      content,
      token_count: approxTokens(content),
    }));
  }

  return chunks.map((content, idx) => ({
    chunk_index: idx,
    content,
    token_count: approxTokens(content),
  }));
}

/** Approximate token count: 1 word ≈ 1.3 tokens. */
export function approxTokens(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.ceil(words * 1.3);
}

/**
 * Split on sentence terminators (.!?) followed by whitespace and a
 * capital letter or end-of-string. Imperfect — it'll mis-split things
 * like "Dr. Smith" — but good enough for owner-written restaurant
 * policies and FAQ entries, which rarely contain that pattern.
 */
function splitSentences(text: string): string[] {
  // Lookbehind on terminator + space + uppercase. JS supports lookbehind.
  const parts = text.split(/(?<=[.!?])\s+(?=[A-Z])/);
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** Take roughly `tokens` worth of words from the end of `text`. */
function takeTailWords(text: string, tokens: number): string {
  const words = text.split(/\s+/).filter(Boolean);
  // tokens ≈ words * 1.3 → words ≈ tokens / 1.3
  const wordCount = Math.ceil(tokens / 1.3);
  if (words.length <= wordCount) return text;
  return words.slice(words.length - wordCount).join(' ');
}
