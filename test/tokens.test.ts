import { describe, expect, it } from 'vitest';
import {
  clampText,
  clampToBudget,
  estimateTokens,
  fitLines,
  paginateText,
} from '../src/tools/tokens.js';

/** Pull the cursor back out of a rendered page, the way a caller would. */
function cursorOf(page: string): string | null {
  return /continue: cursor="([^"]+)"/.exec(page)?.[1] ?? null;
}

/** Strip every line the paginator adds, leaving only body lines. */
function bodyOf(page: string): string[] {
  return page
    .split('\n')
    .filter(
      (l) =>
        !l.startsWith('… ') &&
        !l.startsWith('continue: cursor=') &&
        !l.startsWith('note: ') &&
        !l.startsWith('(continued — '),
    );
}

describe('estimateTokens', () => {
  it('returns 0 for empty input', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('charges an identifier run about one token per 5 characters', () => {
    expect(estimateTokens('a'.repeat(25))).toBe(Math.ceil(5 * 1.12));
  });

  it('ignores horizontal whitespace', () => {
    expect(estimateTokens('a        b')).toBe(estimateTokens('a b'));
    expect(estimateTokens('a \t  b')).toBe(estimateTokens('a b'));
  });

  it('counts newlines — they are tokens, not collapsible whitespace', () => {
    expect(estimateTokens('a\nb')).toBeGreaterThan(estimateTokens('a b'));
    // one short line per fact is this server's house style; the newlines are real cost
    const lines = Array.from({ length: 20 }, () => 'x').join('\n');
    expect(estimateTokens(lines)).toBeGreaterThanOrEqual(20);
  });

  it('charges punctuation per character — dense output is expensive', () => {
    expect(estimateTokens('n0["src/analysis"]')).toBeGreaterThan(estimateTokens('n0 src analysis'));
  });
});

describe('clampToBudget', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i} with some padding text here`);

  it('keeps everything when the budget covers it', () => {
    const { text, omittedLines } = clampToBudget(['a', 'b'], 1000);
    expect(text).toBe('a\nb');
    expect(omittedLines).toBe(0);
  });

  it('cuts whole lines once the budget is spent', () => {
    const { text, omittedLines } = clampToBudget(lines, 50);
    expect(omittedLines).toBeGreaterThan(0);
    expect(omittedLines).toBeLessThan(100);
    const kept = text.split('\n');
    expect(kept[0]).toBe(lines[0]);
    expect(kept[kept.length - 1]).toBe(lines[kept.length - 1]); // prefix, in order
  });

  it('always keeps at least one line, even over budget', () => {
    const huge = 'x'.repeat(10_000);
    const { text, omittedLines } = clampToBudget([huge, 'second'], 10);
    expect(text).toBe(huge);
    expect(omittedLines).toBe(1);
  });
});

describe('clampText', () => {
  it('returns the input unchanged when under budget', () => {
    expect(clampText('short answer', 1000)).toBe('short answer');
  });

  it('appends the truncation footer when cut', () => {
    const body = Array.from({ length: 200 }, (_, i) => `row ${i} …………………………`).join('\n');
    const out = clampText(body, 200);
    expect(out).toContain('… truncated at ~200 tokens');
    expect(out).toContain('raise max_tokens');
    expect(estimateTokens(out)).toBeLessThan(300); // footer overhead stays small
  });
});

describe('paginateText', () => {
  const body = Array.from({ length: 300 }, (_, i) => `row ${i} — some padding text to spend budget`);
  const opts = { tool: 'search_symbols', maxTokens: 400, args: { query: 'x' } };

  it('returns the body unchanged when it fits, with no cursor', () => {
    const out = paginateText(['a', 'b'], { tool: 't', maxTokens: 1000 });
    expect(out).toBe('a\nb');
    expect(cursorOf(out)).toBeNull();
  });

  it('offers a cursor when it cuts', () => {
    const out = paginateText(body, opts);
    expect(out).toContain('lines omitted at ~400 tokens');
    expect(cursorOf(out)).toBeTruthy();
    expect(estimateTokens(out)).toBeLessThanOrEqual(400);
  });

  it('round-trips: concatenated pages reproduce the body exactly', () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 50; guard++) {
      const page: string = paginateText(body, { ...opts, cursor });
      seen.push(...bodyOf(page));
      const next = cursorOf(page);
      if (!next) break;
      cursor = next;
    }
    expect(seen).toEqual(body); // no gaps, no repeats — the core invariant
  });

  it('repeats sticky lines on every page and charges them to the budget', () => {
    const sticky = ['definition: function foo (src/a.ts:1) #1'];
    const first = paginateText(body, { ...opts, sticky });
    const second = paginateText(body, { ...opts, sticky, cursor: cursorOf(first)! });
    expect(first).toContain(sticky[0]!);
    expect(second).toContain(sticky[0]!);
    expect(second).toContain('(continued — lines');
    expect(estimateTokens(second)).toBeLessThanOrEqual(400);
  });

  it('appends the tail note only on the final page', () => {
    const tailNote = '(showing 1–50; pass offset=50 for more)';
    const first = paginateText(body, { ...opts, tailNote });
    expect(first).not.toContain(tailNote);
    const short = paginateText(['a'], { tool: 't', maxTokens: 1000, tailNote });
    expect(short).toContain(tailNote);
  });

  describe('degrades visibly rather than throwing', () => {
    it('restarts on a cursor from another tool', () => {
      const foreign = cursorOf(paginateText(body, { ...opts, tool: 'find_references' }))!;
      const out = paginateText(body, { ...opts, cursor: foreign });
      expect(out).toContain('that cursor came from find_references');
      expect(bodyOf(out)[0]).toBe(body[0]);
    });

    it('restarts when the arguments changed', () => {
      const cursor = cursorOf(paginateText(body, opts))!;
      const out = paginateText(body, { ...opts, args: { query: 'different' }, cursor });
      expect(out).toContain('issued for different arguments');
      expect(bodyOf(out)[0]).toBe(body[0]);
    });

    it('warns but continues when the body changed under the cursor', () => {
      const cursor = cursorOf(paginateText(body, opts))!;
      const mutated = body.map((l, i) => (i === 0 ? 'row 0 — EDITED' : l));
      const out = paginateText(mutated, { ...opts, cursor });
      expect(out).toContain('results changed since the cursor was issued');
      expect(bodyOf(out)[0]).not.toBe(mutated[0]); // resumed, not restarted
    });

    it('restarts on garbage', () => {
      const out = paginateText(body, { ...opts, cursor: 'not-a-cursor!!' });
      expect(out).toContain('unreadable cursor');
      expect(bodyOf(out)[0]).toBe(body[0]);
    });
  });
});

describe('fitLines', () => {
  const render = (v: 'full' | 'terse'): string[] =>
    Array.from({ length: 40 }, (_, i) =>
      v === 'full' ? `symbol${i} — a long signature that costs real budget here` : `symbol${i}`,
    );

  it('keeps full detail when it fits', () => {
    const { verbosity, note, lines } = fitLines(render, 5000);
    expect(verbosity).toBe('full');
    expect(note).toBeNull();
    expect(lines).toHaveLength(40);
  });

  it('drops signatures from every row rather than dropping rows', () => {
    const { verbosity, note, lines } = fitLines(render, 200);
    expect(verbosity).toBe('terse');
    expect(lines).toHaveLength(40); // all rows survive — that is the point
    expect(note).toContain('signatures omitted');
  });
});
