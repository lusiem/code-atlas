import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { encode } from 'gpt-tokenizer/model/gpt-4o';
import { estimateTokens } from '../src/tools/tokens.js';

/**
 * `estimateTokens` is a heuristic, but `max_tokens` is a promise. This pins the
 * heuristic against a real tokenizer over captured tool output: it must never
 * under-count (that would break the promise) and must not over-count so far that
 * budgets are wasted.
 *
 * The corpus is real trimmed output from this server — regenerate it whenever a
 * tool starts emitting a materially different shape of text.
 */
const CORPUS = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'token-corpus');
const files = readdirSync(CORPUS).filter((f) => f.endsWith('.txt'));

describe('estimateTokens calibration (gpt-4o tokenizer)', () => {
  it('has a corpus to check', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  for (const file of files) {
    it(`never under-counts ${file}`, () => {
      const text = readFileSync(join(CORPUS, file), 'utf8');
      const actual = encode(text).length;
      expect(estimateTokens(text)).toBeGreaterThanOrEqual(actual);
    });

    it(`stays within 1.55x on ${file}`, () => {
      const text = readFileSync(join(CORPUS, file), 'utf8');
      const actual = encode(text).length;
      expect(estimateTokens(text)).toBeLessThanOrEqual(Math.ceil(actual * 1.55));
    });
  }

  it('reports the corpus-wide ratio for visibility', () => {
    let est = 0;
    let real = 0;
    for (const file of files) {
      const text = readFileSync(join(CORPUS, file), 'utf8');
      est += estimateTokens(text);
      real += encode(text).length;
    }
    const ratio = est / real;
    // eslint-disable-next-line no-console
    console.log(`estimateTokens/actual over ${files.length} captures: ${ratio.toFixed(3)}`);
    expect(ratio).toBeGreaterThanOrEqual(1);
    expect(ratio).toBeLessThanOrEqual(1.45);
  });
});
