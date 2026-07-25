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

/** Kind prefix, skipped when the signature already leads with the same keyword. */
export function kindPrefix(sym: Pick<SymbolRow, 'kind' | 'signature'>): string {
  const sig = sym.signature ?? '';
  const leading = sig.replace(/^export\s+(default\s+)?|^abstract\s+/g, '');
  const kindWords = new Map<string, string[]>([
    ['class', ['class']],
    ['interface', ['interface']],
    ['enum', ['enum', 'const enum']],
    ['namespace', ['namespace', 'module']],
    ['function', ['function', 'async function']],
    ['type_alias', ['type']],
    ['struct', ['struct']],
    ['trait', ['trait']],
  ]);
  for (const word of kindWords.get(sym.kind) ?? []) {
    if (leading.startsWith(`${word} `)) return '';
  }
  return `${sym.kind} `;
}

/**
 * One-line symbol rendering: `kind name — signature  (path:line) #id`
 *
 * `verbosity: 'terse'` drops the signature and shortens `[private]` to a trailing `*`.
 * Everything load-bearing survives — kind, qualified name, `path:line`, and the `#id`
 * the model needs for a follow-up call — so a list can be rendered whole under a tight
 * budget instead of truncated halfway.
 */
export function formatSymbolLine(
  sym: SymbolRow,
  opts?: { includeDoc?: boolean; verbosity?: Verbosity },
): string {
  const terse = opts?.verbosity === 'terse';
  const sig = !terse && sym.signature && sym.signature !== sym.name ? ` — ${sym.signature}` : '';
  const exported = sym.isExported ? '' : terse ? '*' : ' [private]';
  let line = `${sym.kind} ${sym.qualifiedName}${sig}${exported}  (${sym.path}:${sym.startLine}) #${sym.id}`;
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
    if (estimateTokens(lines.join('\n')) + lines.length <= maxTokens || d === 0) {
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
): string {
  const who = `${sym.kind} ${sym.qualifiedName}`;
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
    return `${who}: ${what} (structural index — dynamic or indirect calls may be missing)`;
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
  return `${who}: ${what} (cross-file inheritance resolves heuristically — a missed link is possible)`;
}
