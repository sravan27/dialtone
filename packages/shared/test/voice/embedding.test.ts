import { describe, expect, it, vi } from 'vitest';

import {
  EMBEDDING_DIMS,
  embedText,
  embedBatch,
  mockEmbed,
} from '../../src/voice/embedding';

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    magA += a[i]! * a[i]!;
    magB += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

describe('mockEmbed', () => {
  it('produces a 1536-dim vector', () => {
    const v = mockEmbed('the salmon is gluten free');
    expect(v).toHaveLength(EMBEDDING_DIMS);
  });

  it('is L2-normalized (magnitude ≈ 1)', () => {
    const v = mockEmbed('parking is free behind the building');
    const mag = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(mag).toBeCloseTo(1, 5);
  });

  it('returns bitwise-identical output for identical input', () => {
    const a = mockEmbed('what is the wifi password');
    const b = mockEmbed('what is the wifi password');
    expect(a).toEqual(b);
  });

  it('scores high cosine similarity on near-identical inputs', () => {
    const a = mockEmbed('we offer gluten free options on request');
    const b = mockEmbed('we offer gluten free options on request.');
    expect(cosine(a, b)).toBeGreaterThan(0.95);
  });

  it('scores high similarity on inputs with shared key vocabulary', () => {
    const a = mockEmbed('does the salmon contain gluten?');
    const b = mockEmbed('our salmon is gluten free');
    expect(cosine(a, b)).toBeGreaterThan(0.55);
  });

  it('scores low similarity on disjoint vocabulary', () => {
    const a = mockEmbed('where do I park near the restaurant');
    const b = mockEmbed('what time does the kitchen close tonight');
    expect(cosine(a, b)).toBeLessThan(0.4);
  });

  it('handles degenerate (stopword-only) input deterministically', () => {
    const a = mockEmbed('the the the and');
    const b = mockEmbed('the the the and');
    expect(a).toEqual(b);
    expect(a).toHaveLength(EMBEDDING_DIMS);
  });
});

describe('embedText', () => {
  it('falls through to mock mode when OPENAI_API_KEY is unset', async () => {
    const result = await embedText('hello world', { openaiKey: undefined });
    expect(result.mode).toBe('mock');
    expect(result.model).toBe('mock');
    expect(result.vector).toHaveLength(EMBEDDING_DIMS);
  });

  it('throws when OPENAI_MOCK_MODE=never and key is unset', async () => {
    await expect(embedText('hello', { openaiKey: undefined, mockMode: 'never' })).rejects.toThrow(
      /OPENAI_API_KEY is required/,
    );
  });

  it('does not leak raw OpenAI error body details', async () => {
    const originalFetch = global.fetch;
    const leakedBodySnippet =
      'Incorrect API key provided: sk-test-super-secret-12345. See https://platform.openai.com/account/api-keys';

    global.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          error: {
            code: 'invalid_api_key',
            type: 'invalid_request_error',
            message: leakedBodySnippet,
          },
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        },
      );
    }) as typeof fetch;

    try {
      await expect(embedText('hello', { openaiKey: 'sk-live-key-for-test' })).rejects.toThrow(
        'OpenAI embeddings 401 (invalid_api_key)',
      );

      try {
        await embedText('hello', { openaiKey: 'sk-live-key-for-test' });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        expect(message).not.toContain('sk-test-super-secret-12345');
        expect(message).not.toContain('https://platform.openai.com/account/api-keys');
      }
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('throws on empty input', async () => {
    await expect(embedText('', { openaiKey: undefined })).rejects.toThrow(/non-empty/);
    await expect(embedText('   ', { openaiKey: undefined })).rejects.toThrow(/non-empty/);
  });
});

describe('embedBatch', () => {
  it('returns one vector per input in mock mode', async () => {
    const results = await embedBatch(['parking', 'wifi password', 'kids menu'], {
      openaiKey: undefined,
    });
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.mode === 'mock')).toBe(true);
    expect(results.every((r) => r.vector.length === EMBEDDING_DIMS)).toBe(true);
  });

  it('returns empty array for empty input', async () => {
    const results = await embedBatch([], { openaiKey: undefined });
    expect(results).toEqual([]);
  });

  it('throws when any input is empty', async () => {
    await expect(
      embedBatch(['ok', '', 'also ok'], { openaiKey: undefined }),
    ).rejects.toThrow(/non-empty/);
  });
});
