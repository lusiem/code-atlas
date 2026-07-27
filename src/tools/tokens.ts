import { z } from 'zod';

/**
 * Conservative token estimate for tool output.
 *
 * Structural rather than a flat chars/N ratio, because this server emits several
 * very differently-shaped texts and no single ratio covers them: a mermaid diagram
 * (`n0["src/analysis"]`) is punctuation-dense, a source snippet is prose-like, and
 * a symbol list sits between. A ratio tuned for one under-counts another, and
 * under-counting breaks the promise `max_tokens` makes.
 *
 * The model mirrors how BPE tokenizers actually split, in four classes:
 *
 *   - **Identifier runs** split into sub-words first (camelCase, letter/digit
 *     boundaries), because a tokenizer sees `resolveOccurrence` as two common
 *     pieces, not as thirteen characters. Sub-words up to `ENTROPY_LEN` are
 *     charged at `CHARS_PER_SUBWORD`; longer ones are charged far more steeply,
 *     because a run that long is not a word — it is base64, a hash, or a minified
 *     blob, where BPE degrades to ~1 token per 2-3 characters. That branch is the
 *     load-bearing one: the previous flat `len/5` under-counted base64 by **4.5x**
 *     and sha-like runs by **2.3x**, which reached production through `readSnippet`
 *     on generated code and through the continuation cursor in every truncation
 *     footer. A budget guard that under-counts is worse than no guard.
 *   - **Punctuation runs** — the first character costs most, each subsequent one
 *     less, since BPE merges common sequences (`);`, `=>`, `···`).
 *   - **Whitespace runs** of two or more. A single space is free (a tokenizer
 *     merges it into the following word), but a column of alignment padding is
 *     not, and pretending otherwise let padded output silently exceed its budget.
 *   - **Newlines** always cost one; **non-ASCII** glyphs (the `│` snippet gutter,
 *     arrows) cost more than one.
 *
 * The margin lives in the coefficients rather than in a trailing multiplier, so
 * each class carries its own uncertainty instead of inheriting an average one.
 *
 * Still a heuristic — the real tokenizer varies by model, and bundling one would be
 * a heavy runtime dependency for what is only a budget guard.
 * `test/tokens-calibration.test.ts` pins it against a real tokenizer over captured
 * output plus deliberately adversarial shapes: never under the truth, never far over.
 */
// Fitted by minimising the corpus-wide over-count subject to a hard never-under
// floor on every sample, including adversarial ones (see the calibration test).
// The binding constraints are worth naming, because they are what stops these
// from being tuned down: minified punctuation-dense code pins the punctuation and
// identifier costs, base64 pins the entropy branch, and a `│` gutter beside a
// non-English comment pins the non-ASCII cost — that mixed shape under-counts at
// anything below 1.5, which is why pure CJK ends up charged roughly 2x. Over-
// charging text this server rarely emits is the right side to err on.
const CHARS_PER_SUBWORD = 7;
const ENTROPY_LEN = 15;
const CHARS_PER_ENTROPY_TOKEN = 1.75;
const IDENT_SCALE = 1.5;
const PUNCT_FIRST = 0.5;
const PUNCT_REST = 0.2;
const WS_RUN_CHUNK = 8;
const WS_RUN_COST = 0.6;
const NON_ASCII_TOKEN_COST = 1.5;
// A long run of one repeated character is the opposite of high entropy, and the
// length-based rules above read it as the worst case: a `// ------` divider was
// charged 17x its true cost, and a banner of `=` 8x. BPE has deep merges for
// repeats, so these are charged per chunk instead.
const REPEAT_MIN = 4;
const CHARS_PER_REPEAT_TOKEN = 6;

function isAlnum(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}
function isUpper(c: number): boolean {
  return c >= 65 && c <= 90;
}
function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

/** Cost of one identifier sub-word, charged steeply past the entropy threshold. */
function subwordCost(len: number): number {
  return len <= ENTROPY_LEN
    ? Math.ceil(len / CHARS_PER_SUBWORD)
    : Math.ceil(len / CHARS_PER_ENTROPY_TOKEN);
}

export function estimateTokens(s: string): number {
  const n = s.length;
  if (n === 0) return 0;
  let t = 0;
  let i = 0;

  while (i < n) {
    const c = s.charCodeAt(i);

    if (c === 10) {
      t += 1;
      i++;
      continue;
    }

    if (c === 32 || c === 9 || c === 13) {
      let j = i + 1;
      while (j < n) {
        const d = s.charCodeAt(j);
        if (d !== 32 && d !== 9 && d !== 13) break;
        j++;
      }
      const len = j - i;
      if (len >= 2) t += WS_RUN_COST * Math.ceil(len / WS_RUN_CHUNK);
      i = j;
      continue;
    }

    // Repeated-character run, checked before the class rules so a divider line
    // is not mistaken for a dense identifier or a wall of punctuation.
    if (i + REPEAT_MIN <= n && s.charCodeAt(i + 1) === c && s.charCodeAt(i + 2) === c && s.charCodeAt(i + 3) === c) {
      let j = i + REPEAT_MIN;
      while (j < n && s.charCodeAt(j) === c) j++;
      t += Math.ceil((j - i) / CHARS_PER_REPEAT_TOKEN);
      i = j;
      continue;
    }

    if (c > 127) {
      t += NON_ASCII_TOKEN_COST;
      i++;
      continue;
    }

    if (isAlnum(c)) {
      // Walk the run, cutting at camelCase and letter/digit boundaries so each
      // piece is charged as the sub-word a tokenizer would actually emit.
      let sub = 1;
      let j = i + 1;
      while (j < n && isAlnum(s.charCodeAt(j))) {
        const prev = s.charCodeAt(j - 1);
        const cur = s.charCodeAt(j);
        const boundary =
          (!isUpper(prev) && isUpper(cur)) || // fooBar
          (isDigit(prev) !== isDigit(cur)) || // utf8Encode
          (isUpper(prev) && isUpper(cur) && j + 1 < n && !isUpper(s.charCodeAt(j + 1)) && !isDigit(s.charCodeAt(j + 1))); // HTTPServer
        if (boundary) {
          t += subwordCost(sub) * IDENT_SCALE;
          sub = 0;
        }
        sub++;
        j++;
      }
      t += subwordCost(sub) * IDENT_SCALE;
      i = j;
      continue;
    }

    let j = i + 1;
    while (j < n) {
      const d = s.charCodeAt(j);
      if (d > 127 || isAlnum(d) || d === 32 || d === 9 || d === 10 || d === 13) break;
      j++;
    }
    t += PUNCT_FIRST + PUNCT_REST * (j - i - 1);
    i = j;
  }

  return Math.ceil(t);
}

/** Shared `max_tokens` input fragment for list-shaped tools. */
export const maxTokensArg = {
  max_tokens: z.number().int().min(200).max(20000).default(2500)
    .describe('soft cap on response size in estimated tokens; truncated output says how to get the rest'),
};

/**
 * Shared `cursor` input fragment. Pairs with `maxTokensArg` wherever output is
 * clamped, so a budget cut is resumable instead of a dead end.
 *
 * Two independent layers, deliberately kept separate:
 *   - `limit`/`offset` choose **which rows** are rendered (row-granular, over the store).
 *   - `max_tokens` + `cursor` page **the rendered text of those rows** (line-granular).
 * They stack: the final page carries both the cursor's exhaustion and the row-level
 * pagination footer.
 */
export const cursorArg = {
  cursor: z.string().optional()
    .describe('continuation token from a truncated response; repeat the same arguments with it'),
};

export type Verbosity = 'full' | 'terse';

export interface PageOptions {
  /** Tool name — a cursor issued by a different tool is detected and reported. */
  tool: string;
  maxTokens: number;
  cursor?: string | undefined;
  /** The request's identifying args; `cursor` and `max_tokens` are ignored by the hash. */
  args?: Record<string, unknown> | undefined;
  /** Lines repeated verbatim atop every page (header, definition line). Charged to the budget. */
  sticky?: string[] | undefined;
  /** Advice appended on the final page only — e.g. the limit/offset footer. */
  tailNote?: string | undefined;
}

/**
 * Keeps whole lines until the budget is spent. Always keeps at least one line so a
 * tiny budget still returns an answer instead of only a truncation notice.
 */
export function clampToBudget(
  lines: string[],
  maxTokens: number,
): { text: string; omittedLines: number } {
  let spent = 0;
  let kept = 0;
  for (const line of lines) {
    const cost = estimateTokens(line) + 1; // +1 for the newline join
    if (kept > 0 && spent + cost > maxTokens) break;
    spent += cost;
    kept++;
  }
  return { text: lines.slice(0, kept).join('\n'), omittedLines: lines.length - kept };
}

/** 24-bit FNV-1a, hex. Short enough to keep a cursor cheap, wide enough to catch edits. */
function fnv24(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ((h ^ (h >>> 24)) & 0xffffff).toString(16).padStart(6, '0');
}

/** Stable stringify of the identifying args, ignoring the paging controls themselves. */
function hashArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return '000000';
  const entries = Object.entries(args)
    .filter(([k, v]) => k !== 'cursor' && k !== 'max_tokens' && v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return fnv24(JSON.stringify(entries));
}

interface ParsedCursor {
  tool: string;
  offset: number;
  total: number;
  argHash: string;
  bodyHash: string;
}

function encodeCursor(c: ParsedCursor): string {
  const raw = `${c.tool}|${c.offset}|${c.total}|${c.argHash}|${c.bodyHash}`;
  return Buffer.from(raw, 'utf8').toString('base64url');
}

function decodeCursor(s: string): ParsedCursor | null {
  try {
    const parts = Buffer.from(s, 'base64url').toString('utf8').split('|');
    if (parts.length !== 5) return null;
    const [tool, offset, total, argHash, bodyHash] = parts as [string, string, string, string, string];
    const o = Number(offset);
    const t = Number(total);
    if (!tool || !Number.isInteger(o) || o < 0 || !Number.isInteger(t)) return null;
    return { tool, offset: o, total: t, argHash, bodyHash };
  } catch {
    return null;
  }
}

/**
 * Clamp a rendered body to the budget and make the cut recoverable.
 *
 * Stateless by design: the caller re-renders the same body and this slices it, so
 * nothing is held between calls, a restarted server still honours a cursor, and
 * concurrent callers cannot interfere. Never throws — every failure mode degrades
 * to a usable page with a visible note, per the graceful-degradation rule.
 */
export function paginateText(body: string[], opts: PageOptions): string {
  const sticky = opts.sticky ?? [];
  const argHash = hashArgs(opts.args);
  const bodyHash = fnv24(`${body.length}:${body.join('\n')}`);
  const notes: string[] = [];

  let offset = 0;
  if (opts.cursor) {
    const parsed = decodeCursor(opts.cursor);
    if (!parsed) {
      notes.push('note: unreadable cursor — starting from the beginning');
    } else if (parsed.tool !== opts.tool) {
      notes.push(`note: that cursor came from ${parsed.tool} — starting from the beginning`);
    } else if (parsed.argHash !== argHash) {
      notes.push('note: cursor was issued for different arguments — starting from the beginning');
    } else {
      offset = Math.min(parsed.offset, body.length);
      if (parsed.bodyHash !== bodyHash) {
        notes.push(
          'note: results changed since the cursor was issued (index updated) — lines may be skipped or repeated',
        );
      }
    }
  }

  // +1 for the newline that joins the block to the rest of the response — the
  // newlines *within* the block are already counted by estimateTokens.
  const stickyCost = sticky.length > 0 ? estimateTokens(sticky.join('\n')) + 1 : 0;
  const noteCost = notes.length > 0 ? estimateTokens(notes.join('\n')) + 1 : 0;

  const slice = body.slice(offset);
  const continuedLine = (next: number) =>
    `(continued — lines ${offset + 1}–${next} of ${body.length})`;
  const footerLines = (next: number, omitted: number) => [
    `… ${omitted} of ${body.length} lines omitted at ~${opts.maxTokens} tokens`,
    `continue: cursor="${encodeCursor({ tool: opts.tool, offset: next, total: body.length, argHash, bodyHash })}"  (or raise max_tokens)`,
  ];

  /**
   * Everything the page carries besides the body. The continuation line and the
   * cursor footer both quote offsets that are only known *after* clamping, so
   * they are costed against a worst case first and re-costed once the real
   * numbers are in. A fixed reserve is the alternative and it is wrong in both
   * directions: it over-charges the common response that never truncates, and it
   * silently under-charges a long cursor.
   */
  const overheadFor = (next: number, omitted: number): number => {
    let cost = stickyCost + noteCost;
    if (offset > 0) cost += estimateTokens(continuedLine(next)) + 1;
    if (omitted > 0) cost += estimateTokens(footerLines(next, omitted).join('\n')) + 1;
    else if (opts.tailNote) cost += estimateTokens(opts.tailNote) + 1;
    return cost;
  };

  // Pass 1 assumes the expensive case (truncating, widest offsets) so the first
  // cut can only ever be too cautious, never over budget.
  let overhead = overheadFor(body.length, body.length);
  let { text: page, omittedLines } = clampToBudget(slice, Math.max(1, opts.maxTokens - overhead));
  let shown = slice.length === 0 || page === '' ? 0 : page.split('\n').length;

  // Pass 2 re-costs against what actually happened. It can only free budget, so
  // re-clamping is safe; the result is checked against the true overhead below.
  const relaxed = overheadFor(offset + shown, omittedLines);
  if (relaxed < overhead) {
    const retry = clampToBudget(slice, Math.max(1, opts.maxTokens - relaxed));
    const retryShown = slice.length === 0 || retry.text === '' ? 0 : retry.text.split('\n').length;
    // Only accept the wider cut if it still fits once its own footer is priced —
    // one extra line can turn a complete answer into a truncated one.
    if (overheadFor(offset + retryShown, retry.omittedLines) + estimateTokens(retry.text) + 1 <= opts.maxTokens) {
      page = retry.text;
      omittedLines = retry.omittedLines;
      shown = retryShown;
      overhead = relaxed;
    }
  }

  const nextOffset = offset + shown;
  const head = [...sticky, ...notes];
  if (offset > 0) head.push(continuedLine(nextOffset));

  const out = [...head, page].filter((s) => s !== '');

  if (omittedLines > 0) {
    out.push(...footerLines(nextOffset, omittedLines));
  } else if (opts.tailNote) {
    out.push(opts.tailNote);
  }
  return out.join('\n');
}

/**
 * `paginateText` bound to a tool's own argument object — the shape almost every call
 * site wants. The args double as the cursor's identity, so a cursor replayed against
 * different arguments is detected without each tool restating its inputs.
 */
export function pageFor(
  tool: string,
  args: Record<string, unknown> & { max_tokens: number; cursor?: string | undefined },
  lines: string[],
  opts?: { sticky?: string[] | undefined; tailNote?: string | undefined },
): string {
  return paginateText(lines, {
    tool,
    maxTokens: args.max_tokens,
    cursor: args.cursor,
    args,
    ...(opts?.sticky ? { sticky: opts.sticky } : {}),
    ...(opts?.tailNote ? { tailNote: opts.tailNote } : {}),
  });
}

/**
 * Render at full detail when it fits; otherwise render everything terse rather than
 * truncating half the rows.
 *
 * For a hit list, N complete rows beat 0.6N annotated ones: the model's next move is
 * a `get_symbol_info` on one of them anyway, and a half-list plus "raise max_tokens"
 * usually costs a whole wasted round trip. Falls through to the caller's paginator
 * only when terse also overflows.
 */
export function fitLines(
  render: (v: Verbosity) => string[],
  maxTokens: number,
): { lines: string[]; verbosity: Verbosity; note: string | null } {
  const full = render('full');
  if (estimateTokens(full.join('\n')) + 1 <= maxTokens) {
    return { lines: full, verbosity: 'full', note: null };
  }
  // terse either fits, or it doesn't and the caller's paginator takes it from here —
  // either way these are the lines to render and the note explains what was dropped
  return {
    lines: render('terse'),
    verbosity: 'terse',
    note: '(signatures omitted to fit max_tokens — get_symbol_info #id, or raise max_tokens)',
  };
}
