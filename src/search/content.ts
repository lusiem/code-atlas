import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from '../context.js';

/**
 * Literal text search: the FTS index proposes files, the disk decides.
 *
 * The index is contentless and stores no text, so a MATCH only means "this file
 * plausibly contains those tokens". Every candidate is read and scanned for real,
 * which is what lets the cheap index be correct: tokenizer quirks can only add
 * candidates, a stale row costs one wasted read rather than a wrong line, and
 * case sensitivity, regex and exact columns all stay available regardless of how
 * the tokenizer split the query.
 */

export interface ContentHit {
  line: number; // 1-based
  text: string;
}

export interface FileHits {
  path: string;
  hits: ContentHit[];
  /** Matches beyond max_per_file, so nothing is dropped silently. */
  more: number;
}

export type SearchTier = 'indexed' | 'prefix' | 'scan';

/**
 * Why a direct scan happened. Worth distinguishing in the output: "the index
 * could not help with this query" and "the index found nothing, so this is
 * checking for matches inside longer words" are different answers, and only the
 * second means a miss is close to authoritative.
 */
export type ScanReason = 'regex' | 'no-tokens' | 'disabled' | 'index-miss';

export interface ContentSearchResult {
  files: FileHits[];
  /** Files found before `limit`/`offset` — the page count would misreport totals. */
  totalFiles: number;
  totalHits: number;
  tier: SearchTier;
  scanReason?: ScanReason;
  /** Honest coverage notes: capped candidates, partial scans, bad regex. */
  notes: string[];
  error?: string;
}

export interface ContentSearchArgs {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  pathPrefix?: string | undefined;
  ext?: string | undefined;
  maxPerFile: number;
  limit: number;
  offset: number;
}

/** Verifying more than this costs more than narrowing the query would. */
const CANDIDATE_CAP = 200;
/** A direct scan is the fallback of last resort; it must not hold a tool call. */
const SCAN_BUDGET_MS = 5_000;
const SCAN_FILE_CAP = 4_000;
/** A hit line is a router to the file, not a substitute for reading it. */
const MAX_HIT_CHARS = 200;
/**
 * Node has no regex timeout. Matching per *line* bounds the backtracking input
 * to about a kilobyte, which turns a catastrophic pattern into a slow one rather
 * than a hung tool call; the length cap keeps the pattern itself sane.
 */
const MAX_PATTERN_CHARS = 200;

/** Split a query the way `unicode61 tokenchars '_$'` would. */
function ftsTokens(query: string): string[] {
  return query.split(/[^A-Za-z0-9_$]+/).filter((t) => t.length > 0);
}

/** FTS5 phrase query: tokens in order, quoted so punctuation cannot inject syntax. */
function phraseQuery(tokens: string[]): string {
  return `"${tokens.join(' ')}"`;
}

function buildMatcher(args: ContentSearchArgs): { test: (line: string) => boolean } | { error: string } {
  if (args.regex) {
    if (args.query.length > MAX_PATTERN_CHARS) {
      return { error: `pattern too long (${args.query.length} > ${MAX_PATTERN_CHARS} chars)` };
    }
    try {
      const re = new RegExp(args.query, args.caseSensitive ? '' : 'i');
      return { test: (line: string) => re.test(line) };
    } catch (err) {
      return { error: `invalid regex: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const needle = args.caseSensitive ? args.query : args.query.toLowerCase();
  return {
    test: (line: string) => (args.caseSensitive ? line : line.toLowerCase()).includes(needle),
  };
}

function scanFile(
  root: string,
  path: string,
  test: (line: string) => boolean,
  maxPerFile: number,
): FileHits | null {
  let source: string;
  try {
    source = readFileSync(join(root, path), 'utf8');
  } catch {
    return null; // deleted or unreadable since indexing: the disk is the truth
  }
  const hits: ContentHit[] = [];
  let more = 0;
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!test(lines[i]!)) continue;
    if (hits.length >= maxPerFile) {
      more++;
      continue;
    }
    const trimmed = lines[i]!.trim();
    hits.push({
      line: i + 1,
      text: trimmed.length > MAX_HIT_CHARS ? `${trimmed.slice(0, MAX_HIT_CHARS)}…` : trimmed,
    });
  }
  return hits.length === 0 ? null : { path, hits, more };
}

export function searchContent(ctx: AppContext, args: ContentSearchArgs): ContentSearchResult {
  const matcher = buildMatcher(args);
  if ('error' in matcher) {
    return { files: [], totalFiles: 0, totalHits: 0, tier: 'indexed', notes: [], error: matcher.error };
  }
  const notes: string[] = [];
  const scope = { pathPrefix: args.pathPrefix, ext: args.ext };
  const tokens = ftsTokens(args.query);

  // Tier 1: the index proposes. A regex query has no usable tokens to look up,
  // and neither does something like `->`, so both go straight to the scan.
  let tier: SearchTier = 'indexed';
  let scanReason: ScanReason | undefined;
  let candidates: Array<{ id: number; path: string }> = [];
  if (!args.regex && tokens.length > 0 && ctx.config.content.enabled) {
    candidates = ctx.store.contentCandidates(phraseQuery(tokens), CANDIDATE_CAP + 1, scope);
    // Tier 2: an unfinished last token ("MAX_RET") is a prefix, not a word.
    // The star goes *outside* the quotes — inside them FTS5 reads it as a
    // literal character and the query silently matches nothing.
    if (candidates.length === 0) {
      candidates = ctx.store.contentCandidates(`${phraseQuery(tokens)}*`, CANDIDATE_CAP + 1, scope);
      if (candidates.length > 0) tier = 'prefix';
    }
  }

  if (candidates.length > CANDIDATE_CAP) {
    candidates = candidates.slice(0, CANDIDATE_CAP);
    notes.push(
      `more than ${CANDIDATE_CAP} files matched; verified the top ${CANDIDATE_CAP} by relevance — narrow with path_prefix or ext`,
    );
  }

  const files: FileHits[] = [];
  let totalHits = 0;

  if (candidates.length > 0) {
    for (const c of candidates) {
      const hit = scanFile(ctx.config.root, c.path, matcher.test, args.maxPerFile);
      if (hit) {
        files.push(hit);
        totalHits += hit.hits.length + hit.more;
      }
    }
  } else {
    // Tier 3: no usable index answer. Read files directly, under a hard budget,
    // and say exactly how much of the workspace was covered — a silent partial
    // scan reads as "no matches", which is a wrong answer.
    tier = 'scan';
    scanReason = !ctx.config.content.enabled
      ? 'disabled'
      : args.regex
        ? 'regex'
        : tokens.length === 0
          ? 'no-tokens'
          : 'index-miss';
    const all = ctx.store.filesForDirectScan(SCAN_FILE_CAP, scope);
    const started = Date.now();
    let examined = 0;
    for (const f of all) {
      if (Date.now() - started > SCAN_BUDGET_MS) break;
      examined++;
      const hit = scanFile(ctx.config.root, f.path, matcher.test, args.maxPerFile);
      if (hit) {
        files.push(hit);
        totalHits += hit.hits.length + hit.more;
      }
    }
    if (examined < all.length) {
      notes.push(
        `scanned ${examined} of ${all.length} files before the ${(SCAN_BUDGET_MS / 1000).toFixed(0)}s budget ran out — narrow with path_prefix or ext for full coverage`,
      );
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    files: files.slice(args.offset, args.offset + args.limit),
    totalFiles: files.length,
    totalHits,
    tier,
    ...(scanReason ? { scanReason } : {}),
    notes,
  };
}
