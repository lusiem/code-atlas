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
 * The model mirrors how BPE tokenizers actually split: identifier/number runs cost
 * about one token per 5 characters, every other non-space character is its own
 * token, non-ASCII glyphs (the `│` snippet gutter, arrows) cost about two, and a
 * newline is always its own token. The 1.12 factor is the safety margin that keeps
 * the worst observed case above the true count.
 *
 * Still a heuristic — the real tokenizer varies by model, and bundling one would be
 * a heavy runtime dependency for what is only a budget guard.
 * `test/tokens-calibration.test.ts` pins it against a real tokenizer over a corpus
 * of captured output: never under the truth, never more than ~1.5x over.
 */
const CHARS_PER_WORD_TOKEN = 5;
const NON_ASCII_TOKEN_COST = 2;
const SAFETY_MARGIN = 1.12;

export function estimateTokens(s: string): number {
  if (s.length === 0) return 0;
  let t = 0;
  for (const m of s.matchAll(/[A-Za-z0-9]+|[^\sA-Za-z0-9]|\n/g)) {
    const tok = m[0]!;
    if (tok === '\n') {
      t += 1;
    } else if (tok.charCodeAt(0) > 127) {
      t += NON_ASCII_TOKEN_COST;
    } else if (tok.length > 1) {
      t += Math.ceil(tok.length / CHARS_PER_WORD_TOKEN); // identifier or number run
    } else {
      t += 1;
    }
  }
  return Math.ceil(t * SAFETY_MARGIN);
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

/** Clamp an assembled response body, appending a standard truncation footer when cut. */
export function clampText(s: string, maxTokens: number): string {
  const { text, omittedLines } = clampToBudget(s.split('\n'), maxTokens);
  if (omittedLines === 0) return s;
  return `${text}\n… truncated at ~${maxTokens} tokens (${omittedLines} more lines) — raise max_tokens or narrow the query`;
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

  const stickyCost = sticky.length > 0 ? estimateTokens(sticky.join('\n')) + sticky.length : 0;
  const noteCost = notes.length > 0 ? estimateTokens(notes.join('\n')) + notes.length : 0;
  // reserve room for whichever footer we end up emitting
  const FOOTER_RESERVE = 60;
  const budget = Math.max(1, opts.maxTokens - stickyCost - noteCost - FOOTER_RESERVE);

  const slice = body.slice(offset);
  const { text: page, omittedLines } = clampToBudget(slice, budget);
  const shown = slice.length === 0 ? 0 : page === '' ? 0 : page.split('\n').length;
  const nextOffset = offset + shown;

  const head = [...sticky, ...notes];
  if (offset > 0) head.push(`(continued — lines ${offset + 1}–${nextOffset} of ${body.length})`);

  const out = [...head, page].filter((s) => s !== '');

  if (omittedLines > 0) {
    const cursor = encodeCursor({
      tool: opts.tool,
      offset: nextOffset,
      total: body.length,
      argHash,
      bodyHash,
    });
    out.push(
      `… ${omittedLines} of ${body.length} lines omitted at ~${opts.maxTokens} tokens`,
      `continue: cursor="${cursor}"  (or raise max_tokens)`,
    );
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
  if (estimateTokens(full.join('\n')) + full.length <= maxTokens) {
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
