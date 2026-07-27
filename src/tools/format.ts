import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { AppContext } from '../context.js';
import type { SymbolRow } from '../types.js';
import { estimateTokens, type Verbosity } from './tokens.js';

/** Standard MCP text response envelope. */
export function text(s: string) {
  return { content: [{ type: 'text' as const, text: s }] };
}

/** Accept absolute or relative, forward or back slashes; return root-relative forward-slash path. */
export function normalizeRel(ctx: AppContext, p: string): string {
  const withSlashes = p.replace(/\\/g, '/');
  const rel = /^[a-zA-Z]:\//.test(withSlashes) || withSlashes.startsWith('/')
    ? relative(ctx.config.root, p).split(sep).join('/')
    : withSlashes;
  return rel.replace(/^\.\//, '');
}

const KIND_WORDS = new Map<string, string[]>([
  ['class', ['class']],
  ['interface', ['interface']],
  ['enum', ['enum', 'const enum']],
  ['namespace', ['namespace', 'module']],
  ['function', ['function', 'async function', 'def', 'func', 'fn']],
  ['method', ['def', 'func', 'fn']],
  ['type_alias', ['type']],
  ['struct', ['struct']],
  ['trait', ['trait']],
  ['constant', ['const', 'final']],
  ['variable', ['var', 'let']],
  ['macro', ['macro', 'macro_rules!']],
]);

/** Kind prefix, skipped when the signature already leads with the same keyword. */
export function kindPrefix(sym: Pick<SymbolRow, 'kind' | 'signature'>): string {
  const sig = sym.signature ?? '';
  const leading = sig.replace(/^export\s+(default\s+)?|^abstract\s+/g, '');
  for (const word of KIND_WORDS.get(sym.kind) ?? []) {
    if (leading.startsWith(`${word} `)) return '';
  }
  return `${sym.kind} `;
}

/** Modifiers and declaration keywords a signature may lead with, before the name. */
const DECL_HEAD =
  /^((?:export\s+)?(?:default\s+)?(?:public\s+|private\s+|protected\s+|internal\s+)?(?:abstract\s+|static\s+|final\s+)?(?:async\s+)?(?:function|class|interface|struct|trait|enum|type|const|let|var|def|func|fn|namespace|module|impl)?\s*)/;

/**
 * Splice the qualified name into the signature's own declaration head, so the
 * kind and the name are each printed once.
 *
 *   before: `function renderOutline — function renderOutline(s: S[]): string[]`
 *   after:  `function renderOutline(s: S[]): string[]`
 *
 * Returns null when the signature does not start with a recognisable declaration
 * of this symbol — a computed property, a destructuring, an unusual grammar — and
 * the caller falls back to the `kind name — signature` form, which is never wrong.
 *
 * The head *replaces* the kind when present, so `class Circle` stays `class Circle`
 * rather than losing its keyword; when absent (a TypeScript method is just
 * `area(): number`) the kind is prepended instead, so nothing is silently dropped.
 */
export function spliceDecl(
  kind: string,
  qualifiedName: string,
  name: string,
  signature: string,
): string | null {
  const head = DECL_HEAD.exec(signature)?.[1] ?? '';
  const rest = signature.slice(head.length);
  if (!rest.startsWith(name)) return null;
  const after = rest.slice(name.length);
  if (after !== '' && /[A-Za-z0-9_$]/.test(after[0]!)) return null; // matched a prefix of a longer name
  return `${head === '' ? `${kind} ` : head}${qualifiedName}${after}`;
}

/**
 * One-line symbol rendering: `signature-with-qualified-name  (path:line) #id`,
 * falling back to `kind name — signature` when the signature cannot be spliced.
 *
 * `verbosity: 'terse'` drops the signature. Everything load-bearing survives —
 * kind, qualified name, `path:line`, and the `#id` the model needs for a follow-up
 * call — so a list can be rendered whole under a tight budget instead of truncated
 * halfway. `*` marks a non-exported symbol in both modes; it is documented once in
 * docs/tools.md rather than spelled out on every row.
 */
export function formatSymbolLine(
  sym: SymbolRow,
  opts?: { includeDoc?: boolean; verbosity?: Verbosity },
): string {
  const terse = opts?.verbosity === 'terse';
  const exported = sym.isExported ? '' : '*';
  const hasSig = !terse && sym.signature && sym.signature !== sym.name;
  const spliced = hasSig ? spliceDecl(sym.kind, sym.qualifiedName, sym.name, sym.signature!) : null;
  const subject = spliced ?? `${sym.kind} ${sym.qualifiedName}${hasSig ? ` — ${sym.signature}` : ''}`;
  let line = `${subject}${exported}  (${sym.path}:${sym.startLine}) #${sym.id}`;
  if (!terse && opts?.includeDoc && sym.docComment) {
    const doc = sym.docComment.split('\n')[0]!;
    line += `\n    doc: ${doc}`;
  }
  return line;
}

/**
 * Nesting depth of each symbol, by walking the parent chain within the given set.
 * Guarded at 32 hops: a corrupt parent cycle must not hang a tool call.
 */
function depthResolver(symbols: SymbolRow[]): (s: SymbolRow) => number {
  const byId = new Map(symbols.map((s) => [s.id, s]));
  return (s: SymbolRow): number => {
    let d = 0;
    let cur = s;
    let guard = 0;
    while (cur.parentSymbolId !== null && guard++ < 32) {
      const parent = byId.get(cur.parentSymbolId);
      if (!parent) break;
      d++;
      cur = parent;
    }
    return d;
  };
}

/**
 * Hierarchical outline lines for a file's symbols: `line: kind signature #id`,
 * indented by nesting. Shared by get_file_outline and context_pack.
 */
export function renderOutline(symbols: SymbolRow[], includeDocs = false): string[] {
  const depthOf = depthResolver(symbols);
  return symbols.map((s) => {
    const indent = '  '.repeat(depthOf(s));
    const sig = s.signature ?? s.name;
    const doc = includeDocs && s.docComment ? `\n${indent}    ${s.docComment.split('\n')[0]}` : '';
    return `${indent}${s.startLine}: ${kindPrefix(s)}${sig}${s.isExported ? '' : ' [private]'} #${s.id}${doc}`;
  });
}

/**
 * Outline that fits a budget by shedding nesting depth, not tail lines.
 *
 * Tail-truncating an outline is the worst possible answer: the model gets the first
 * 40% of a file's shape and it *looks* complete. Collapsing depth instead keeps every
 * top-level symbol and folds cut children into a `(+N members)` count on their parent,
 * so the shape stays honest and the model knows exactly what to ask for next.
 *
 * When even depth 0 overflows, the caller's paginator takes over — `depthShown` is 0
 * and the lines are returned unclamped.
 */
export function renderOutlineBudgeted(
  symbols: SymbolRow[],
  maxTokens: number,
  opts?: { includeDocs?: boolean; maxDepth?: number },
): { lines: string[]; depthShown: number; collapsed: number } {
  const depthOf = depthResolver(symbols);
  const depths = new Map(symbols.map((s) => [s.id, depthOf(s)]));
  const deepest = Math.max(0, ...depths.values());
  const ceiling = Math.min(opts?.maxDepth ?? deepest, deepest);

  const byId = new Map(symbols.map((s) => [s.id, s]));
  const renderAt = (limit: number): { lines: string[]; collapsed: number } => {
    // how many descendants each surviving symbol loses at this depth
    const lost = new Map<number, number>();
    let collapsed = 0;
    for (const s of symbols) {
      if ((depths.get(s.id) ?? 0) <= limit) continue;
      collapsed++;
      // charge the omission to the nearest ancestor that survives
      let cur: SymbolRow | undefined = s;
      let guard = 0;
      while (cur && (depths.get(cur.id) ?? 0) > limit && guard++ < 32) {
        cur = cur.parentSymbolId === null ? undefined : byId.get(cur.parentSymbolId);
      }
      if (cur) lost.set(cur.id, (lost.get(cur.id) ?? 0) + 1);
    }
    const kept = symbols.filter((s) => (depths.get(s.id) ?? 0) <= limit);
    const lines = renderOutline(kept, opts?.includeDocs).map((line, i) => {
      const n = lost.get(kept[i]!.id) ?? 0;
      return n > 0 ? `${line}  (+${n} members)` : line;
    });
    return { lines, collapsed };
  };

  for (let d = ceiling; d >= 0; d--) {
    const { lines, collapsed } = renderAt(d);
    if (estimateTokens(lines.join('\n')) + 1 <= maxTokens || d === 0) {
      return { lines, depthShown: d, collapsed };
    }
  }
  return { lines: [], depthShown: 0, collapsed: symbols.length };
}

/** Long lines (minified bundles, generated tables) blow any budget on their own. */
const MAX_SNIPPET_COLS = 400;

export function readSnippet(
  root: string,
  relPath: string,
  startLine: number,
  endLine: number,
  maxLines = 40,
): string {
  // Blueprint symbols anchor to synthetic lines inside a binary asset — there
  // is no source to show
  if (/\.(uasset|umap)$/i.test(relPath)) {
    return `binary asset — open ${relPath} in Unreal Editor`;
  }
  const text = readFileSync(join(root, relPath), 'utf8');
  const lines = text.split(/\r?\n/);
  const from = Math.max(0, startLine - 1);
  const to = Math.min(lines.length, endLine, from + maxLines);
  const width = String(to).length;
  const body = lines
    .slice(from, to)
    .map((l, i) => {
      const capped = l.length > MAX_SNIPPET_COLS
        ? `${l.slice(0, MAX_SNIPPET_COLS)}… +${l.length - MAX_SNIPPET_COLS} chars`
        : l;
      return `${String(from + 1 + i).padStart(width)}│ ${capped}`;
    })
    .join('\n');
  const truncated = endLine > to ? `\n… (${endLine - to} more lines through ${relPath}:${endLine})` : '';
  return body + truncated;
}

export function paginationFooter(shown: number, limit: number, offset: number): string {
  if (shown < limit) return '';
  return `\n(showing ${offset + 1}–${offset + shown}; pass offset=${offset + limit} for more)`;
}

/**
 * Provenance is a property of the answer; a constant is a property of the header.
 *
 * A list where every row repeats `[index 0.90]` spends a large share of its budget
 * restating one fact — measured at 39% of a `find_references` response. Stating it
 * once is exactly as honest and costs it once, and it makes the rows that genuinely
 * *differ* visible instead of hiding them in a column of identical tags.
 *
 * Only hoists when the shared value is genuinely dominant: a header promising
 * "unless a row says otherwise" above mostly-annotated rows is worse than no header.
 *
 * The caller must put the returned line in the paginator's `sticky` block, not in
 * the body — `paginateText` repeats sticky on every page, so a reader who only ever
 * sees page 3 still gets the provenance. Hoisting into the body would turn a token
 * saving into silent degradation.
 */
const HOIST_MIN_ROWS = 5;
const HOIST_MIN_SHARE = 0.6;

export function hoistTag<T>(
  rows: readonly T[],
  tagOf: (row: T) => string,
): { dominant: string | null; uniform: boolean; tagFor: (row: T) => string } {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const tag = tagOf(r);
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  let dominant: string | null = null;
  let best = 0;
  for (const [tag, n] of counts) {
    if (n > best) {
      best = n;
      dominant = tag;
    }
  }
  if (dominant === null || best < HOIST_MIN_ROWS || best / rows.length < HOIST_MIN_SHARE) {
    return { dominant: null, uniform: false, tagFor: tagOf };
  }
  const winner = dominant;
  return {
    dominant: winner,
    uniform: best === rows.length,
    tagFor: (r) => (tagOf(r) === winner ? '' : tagOf(r)),
  };
}

/** Header phrasing for a hoisted tag, so every tool says it the same way. */
export function hoistedNote(subject: string, dominant: string, uniform: boolean): string {
  return uniform ? `${subject}: all ${dominant}` : `${subject}: ${dominant} unless a row says otherwise`;
}

const NON_CALLABLE_KINDS: ReadonlySet<string> = new Set([
  'interface', 'trait', 'enum', 'type_alias', 'struct',
]);
const TYPE_LIKE_KINDS: ReadonlySet<string> = new Set([
  'class', 'interface', 'struct', 'trait', 'enum', 'type_alias',
]);

/**
 * Explains an empty call/type graph as an answer, not a failure: wrong-kind targets get a
 * redirect, genuinely edge-less symbols get "stands alone" plus an honest coverage hedge.
 * For family 'types', direction 'out' means supertypes and 'in' subtypes (edges point
 * subtype -> supertype).
 */
export function emptyGraphNote(
  sym: Pick<SymbolRow, 'kind' | 'qualifiedName' | 'path'>,
  family: 'calls' | 'types',
  direction: 'in' | 'out' | 'both',
  opts?: { subject?: 'full' | 'short' },
): string {
  // Callers that already printed a header naming the symbol pass 'short', so the
  // answer does not stutter the same `kind qualifiedName` on the very next line.
  const short = opts?.subject === 'short';
  const who = short ? 'it' : `${sym.kind} ${sym.qualifiedName}`;
  // the `what` clauses are already sentences about the symbol, so in short form
  // they stand alone rather than being introduced a second time
  const lead = (what: string): string => (short ? what : `${who}: ${what}`);
  if (family === 'calls') {
    if (NON_CALLABLE_KINDS.has(sym.kind)) {
      return `${who} is not callable — call graphs cover functions and methods; its type hierarchy may be what you want`;
    }
    if (sym.kind === 'class') {
      return `${who} has no call edges in the index — calls attach to its methods and constructor; target one of those (get_file_outline ${sym.path} lists them)`;
    }
    const what =
      direction === 'in'
        ? 'nothing in the index calls it'
        : direction === 'out'
          ? 'it calls nothing the resolver could see'
          : 'nothing in the index calls it, and it calls nothing the resolver could see';
    return `${lead(what)} (structural index — dynamic or indirect calls may be missing)`;
  }
  if (!TYPE_LIKE_KINDS.has(sym.kind)) {
    return `${who} is not a type — inheritance diagrams cover classes, interfaces, structs, and traits; its call graph may be what you want`;
  }
  const what =
    direction === 'out'
      ? 'no supertypes in the index'
      : direction === 'in'
        ? 'no subtypes in the index'
        : 'no supertypes or subtypes in the index — it stands alone';
  return `${lead(what)} (cross-file inheritance resolves heuristically — a missed link is possible)`;
}
