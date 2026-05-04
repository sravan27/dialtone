import { describe, expect, it } from 'vitest';

import { approxTokens, chunkBody } from '../../src/voice/chunk';

describe('approxTokens', () => {
  it('counts words and applies the 1.3x multiplier', () => {
    expect(approxTokens('one two three')).toBe(Math.ceil(3 * 1.3));
  });

  it('handles whitespace gracefully', () => {
    expect(approxTokens('   one   two ')).toBe(Math.ceil(2 * 1.3));
  });
});

describe('chunkBody', () => {
  it('throws on empty input', () => {
    expect(() => chunkBody('')).toThrow(/empty/);
    expect(() => chunkBody('   \n\n   ')).toThrow(/empty/);
  });

  it('emits a single chunk for short input', () => {
    const out = chunkBody('We offer gluten-free crust as a $3 upcharge.');
    expect(out).toHaveLength(1);
    expect(out[0]!.chunk_index).toBe(0);
    expect(out[0]!.content).toContain('gluten-free');
    expect(out[0]!.token_count).toBeGreaterThan(0);
  });

  it('packs multiple short paragraphs into one chunk when they fit', () => {
    const body = 'First paragraph here.\n\nSecond paragraph here.';
    const out = chunkBody(body);
    expect(out).toHaveLength(1);
    expect(out[0]!.content).toContain('First');
    expect(out[0]!.content).toContain('Second');
  });

  it('splits when one paragraph alone exceeds max', () => {
    const sentence = 'This is a moderately long sentence with several words. ';
    // ~10 words per sentence; need ~500 tokens => ~385 words => ~38+ sentences.
    const longPara = sentence.repeat(50).trim();
    const out = chunkBody(longPara);
    expect(out.length).toBeGreaterThan(1);
    for (const c of out) {
      expect(c.token_count).toBeLessThanOrEqual(550); // small slack for overlap
    }
  });

  it('numbers chunks sequentially from 0', () => {
    const sentence = 'Sentence with several words goes here. ';
    const longPara = sentence.repeat(80).trim();
    const out = chunkBody(longPara);
    expect(out.length).toBeGreaterThan(1);
    out.forEach((c, i) => expect(c.chunk_index).toBe(i));
  });

  it('applies overlap so consecutive chunks share tail words', () => {
    const sentence = 'Words for testing overlap behavior in chunking. ';
    const longPara = sentence.repeat(80).trim();
    const out = chunkBody(longPara, { overlapTokens: 30 });
    expect(out.length).toBeGreaterThan(1);
    // The second chunk should begin with words that appeared at the end
    // of the first chunk (overlap is re-prepended).
    const firstTailWord = out[0]!.content.trim().split(/\s+/).slice(-3).join(' ');
    expect(out[1]!.content).toContain(firstTailWord.split(/\s+/)[0]!);
  });

  it('respects target token size when packing paragraphs', () => {
    const para = 'Words go here for testing. '.repeat(30).trim(); // ~150 tokens
    const body = `${para}\n\n${para}\n\n${para}\n\n${para}\n\n${para}`;
    const out = chunkBody(body, { targetTokens: 200, maxTokens: 250 });
    expect(out.length).toBeGreaterThan(1);
    for (const c of out) {
      expect(c.token_count).toBeLessThanOrEqual(280);
    }
  });
});
