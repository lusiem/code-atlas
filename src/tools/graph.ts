import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { asLanguageId } from '../languages.js';
import type { EdgeKind, SymbolRow } from '../types.js';
import { lspCallHierarchy, lspReferences, relFromUri } from '../lsp/overlay.js';
import {
  emptyGraphNote,
  formatSymbolLine,
  hoistTag,
  hoistedNote,
  normalizeRel,
  paginationFooter,
  text,
} from './format.js';
import { cursorArg, maxTokensArg, pageFor } from './tokens.js';

/** Shared `symbol_id | path+line | name` target schema for graph tools. */
export const symbolArgs = {
  symbol_id: z.number().int().optional().describe('symbol id from search_symbols / get_file_outline'),
  path: z.string().optional().describe('with line: innermost symbol at that position'),
  line: z.number().int().min(1).optional(),
  name: z.string().optional().describe('exact symbol name (must be unambiguous)'),
};

export interface SymbolArgIn {
  symbol_id?: number | undefined;
  path?: string | undefined;
  line?: number | undefined;
  name?: string | undefined;
}

type Found = { ok: true; sym: SymbolRow } | { ok: false; message: string };

export function findSymbol(ctx: AppContext, args: SymbolArgIn, prefix = ''): Found {
  const { store } = ctx;
  const p = (k: string): string => (prefix ? `${prefix}${k}` : k);
  if (args.symbol_id !== undefined) {
    const row = store.getSymbolById(args.symbol_id);
    return row
      ? { ok: true, sym: row }
      : { ok: false, message: `no symbol with id ${args.symbol_id}` };
  }
  if (args.path && args.line !== undefined) {
    const rel = normalizeRel(ctx, args.path);
    const file = store.getFileByPath(rel);
    if (!file) return { ok: false, message: `file not indexed: ${rel}` };
    const row = store.symbolAt(file.id, args.line, Number.MAX_SAFE_INTEGER);
    return row
      ? { ok: true, sym: row }
      : { ok: false, message: `no symbol at ${rel}:${args.line}` };
  }
  if (args.name) {
    // exact index lookup — FTS ranking can push the exact match out of the
    // window on doc-heavy repos (okhttp: docs mention OkHttpClient everywhere)
    const matches = store.symbolsByExactName(args.name);
    if (matches.length === 1) return { ok: true, sym: matches[0]! };
    if (matches.length === 0) return { ok: false, message: `no symbol named "${args.name}"` };
    return {
      ok: false,
      message:
        // a disambiguation menu exists to produce a #id, so signatures are noise
        `ambiguous "${args.name}" — pass ${p('symbol_id')} instead:\n` +
        matches.map((r) => formatSymbolLine(r, { verbosity: 'terse' })).join('\n'),
    };
  }
  return { ok: false, message: `provide ${p('symbol_id')}, ${p('path')}+${p('line')}, or ${p('name')}` };
}

/** Bare tag, so it can be hoisted into a header as prose or bracketed on a row. */
function confidenceTag(confidence: number, provenance: string): string {
  return `${provenance} ${confidence.toFixed(2)}`;
}

export const CALL_KINDS: EdgeKind[] = ['calls'];
export const TYPE_KINDS: EdgeKind[] = ['extends', 'implements'];

/**
 * go_to_definition is bounded by construction everywhere except the LSP path,
 * where an overload set or a generated header can return hundreds of locations.
 * A hard cap costs nothing; a max_tokens field would cost schema tokens in every
 * session to guard a case this narrow.
 */
const MAX_DEFINITIONS = 20;

/** BFS over outgoing call edges; returns the symbol-id chain from -> to, or null. */
export function shortestCallPath(
  ctx: AppContext,
  fromId: number,
  toId: number,
  maxDepth: number,
): number[] | null {
  const prev = new Map<number, number>();
  const queue: number[] = [fromId];
  const depthOf = new Map<number, number>([[fromId, 0]]);
  let foundTarget = false;
  while (queue.length > 0 && !foundTarget) {
    const cur = queue.shift()!;
    const depth = depthOf.get(cur)!;
    if (depth >= maxDepth) continue;
    for (const e of ctx.store.edgesFor(cur, 'out', CALL_KINDS)) {
      if (depthOf.has(e.symbolId)) continue;
      depthOf.set(e.symbolId, depth + 1);
      prev.set(e.symbolId, cur);
      if (e.symbolId === toId) {
        foundTarget = true;
        break;
      }
      queue.push(e.symbolId);
    }
  }
  if (!foundTarget) return null;
  const chain: number[] = [toId];
  while (chain[0] !== fromId) chain.unshift(prev.get(chain[0]!)!);
  return chain;
}

/** BFS tree rendering over edges, cycle-safe. */
function renderHierarchy(
  ctx: AppContext,
  rootId: number,
  direction: 'out' | 'in',
  kinds: EdgeKind[],
  maxDepth: number,
  perNodeLimit: number,
): { lines: string[]; provenance: string | null } {
  // Rows keep their tag separate until the whole tree is walked, so a tag shared
  // by most edges can be stated once in the header instead of on every line.
  const rows: Array<{ text: string; tag: string | null }> = [];
  const visited = new Set<number>([rootId]);
  const walk = (id: number, depth: number): void => {
    if (depth > maxDepth) return;
    const edges = ctx.store.edgesFor(id, direction, kinds);
    for (const e of edges.slice(0, perNodeLimit)) {
      const indent = '  '.repeat(depth);
      const kindNote = kinds.length > 1 ? `${e.edgeKind} ` : '';
      rows.push({
        text: `${indent}${kindNote}${e.symbolKind} ${e.qualifiedName} (${e.path}:${e.startLine}) #${e.symbolId}`,
        tag: confidenceTag(e.confidence, e.provenance),
      });
      if (visited.has(e.symbolId)) {
        if (ctx.store.edgesFor(e.symbolId, direction, kinds).length > 0) {
          rows.push({ text: `${indent}  (cycle — already shown)`, tag: null });
        }
        continue;
      }
      visited.add(e.symbolId);
      walk(e.symbolId, depth + 1);
    }
    if (edges.length > perNodeLimit) {
      rows.push({ text: `${'  '.repeat(depth)}(+${edges.length - perNodeLimit} more)`, tag: null });
    }
  };
  walk(rootId, 1);

  const edgeRows = rows.filter((r): r is { text: string; tag: string } => r.tag !== null);
  const { dominant, uniform, tagFor } = hoistTag(edgeRows, (r) => r.tag);
  const lines = rows.map((r) => {
    if (r.tag === null) return r.text;
    const tag = tagFor(r as { text: string; tag: string });
    return tag ? `${r.text} [${tag}]` : r.text;
  });
  return { lines, provenance: dominant ? hoistedNote('edges', dominant, uniform) : null };
}

export function registerGraphTools(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    'find_references',
    {
      title: 'Find references',
      description:
        'Usages of a symbol. Uses the exact language server when one is available (provenance lsp), ' +
        'falling back to indexed usages: resolved references first (with confidence), then unresolved ' +
        'same-name occurrences as candidates.',
      inputSchema: {
        ...symbolArgs,
        role: z.enum(['ref', 'call', 'write', 'import']).optional().describe('only usages of this kind'),
        limit: z.number().int().min(1).max(500).default(50),
        offset: z.number().int().min(0).default(0),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const found = findSymbol(ctx, args);
      if (!found.ok) return text(found.message);
      const sym = found.sym;
      const lines = [
        `definition: ${formatSymbolLine(sym)}`,
        '',
      ];

      // exact answer from the language server when available
      const precise = args.role ? null : await lspReferences(ctx, sym);
      if (precise && precise.length > 0) {
        const shown = precise.slice(args.offset, args.offset + args.limit);
        // every LSP row is exact by construction — state it once, not per row
        const body = shown.map((r) => `${r.path}:${r.line}:${r.col}`);
        const footer = paginationFooter(shown.length, args.limit, args.offset);
        return text(pageFor('find_references', args, body, {
          sticky: [lines[0]!, `${shown.length} usage(s): all exact (lsp)`, ''],
          ...(footer ? { tailNote: footer.replace(/^\n/, '') } : {}),
        }));
      }

      const refs = ctx.store.referencesTo(sym.id, sym.name, args.limit + 1, args.offset, args.role);
      if (refs.length === 0) {
        lines.push('no references found');
        return text(lines.join('\n'));
      }
      const shown = refs.slice(0, args.limit);
      const tagOf = (r: (typeof shown)[number]): string =>
        r.resolvedSymbolId === sym.id
          ? `resolved ${r.confidence?.toFixed(2) ?? '?'}`
          : 'name match only';
      const { dominant, uniform, tagFor } = hoistTag(shown, tagOf);
      const body = shown.map((r) => {
        const tag = tagFor(r);
        return `${r.path}:${r.startLine}:${r.startCol} ${r.role}${tag ? ` (${tag})` : ''}`;
      });
      const sticky = dominant
        ? [lines[0]!, hoistedNote(`${shown.length} usage(s)`, dominant, uniform), '']
        : lines;
      const footer = paginationFooter(shown.length, args.limit, args.offset);
      return text(pageFor('find_references', args, body, {
        sticky,
        ...(footer ? { tailNote: footer.replace(/^\n/, '') } : {}),
      }));
    },
  );

  server.registerTool(
    'call_hierarchy',
    {
      title: 'Call hierarchy',
      description:
        'Who calls this symbol (direction=in) or what it calls (direction=out), as a tree up to `depth` levels. ' +
        'Uses the exact language server when available ([lsp 1.00] edges), structural index otherwise ' +
        '(confidence per edge).',
      inputSchema: {
        ...symbolArgs,
        direction: z.enum(['in', 'out']).default('in'),
        depth: z.number().int().min(1).max(3).default(2),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const found = findSymbol(ctx, args);
      if (!found.ok) return text(found.message);
      const sym = found.sym;
      const direction = args.direction === 'in' ? 'in' : 'out';
      const header = `${args.direction === 'in' ? 'callers of' : 'calls from'} ${sym.kind} ${sym.qualifiedName} (${sym.path}:${sym.startLine}) #${sym.id}`;

      const precise = await lspCallHierarchy(ctx, sym, direction, args.depth, 25);
      if (precise && precise.length > 0) {
        return text(pageFor('call_hierarchy', args, precise, { sticky: [header] }));
      }

      const { lines, provenance } = renderHierarchy(ctx, sym.id, direction, CALL_KINDS, args.depth, 25);
      if (lines.length === 0) {
        return text(`${header}\n${emptyGraphNote(sym, 'calls', direction, { subject: 'short' })}`);
      }
      return text(pageFor('call_hierarchy', args, lines, {
        sticky: provenance ? [header, provenance] : [header],
      }));
    },
  );

  server.registerTool(
    'go_to_definition',
    {
      title: 'Go to definition',
      description:
        'Definition site of the identifier at a file position. Uses the exact language server when ' +
        'available, falling back to the structural index (resolved occurrence at that position).',
      inputSchema: {
        path: z.string().describe('file path, relative to the workspace root'),
        line: z.number().int().min(1).describe('1-based line of the identifier'),
        col: z.number().int().min(0).optional().describe('0-based column (defaults to first identifier on the line)'),
      },
    },
    async (args) => {
      const rel = normalizeRel(ctx, args.path);
      const file = ctx.store.getFileByPath(rel);
      if (!file) return text(`file not indexed: ${rel}`);
      const occ = ctx.store.occurrenceAt(file.id, args.line, args.col ?? null);

      const fileLang = asLanguageId(file.lang);
      const client = fileLang === null ? undefined : await ctx.lsp?.clientFor(fileLang);
      if (client) {
        const col = args.col ?? occ?.startCol ?? 0;
        const locs = await client.definition(rel, { line: args.line - 1, character: col });
        if (locs && locs.length > 0) {
          // bounded by construction except here: a large C++/Java overload set can
          // come back with hundreds of locations
          const lines = locs.slice(0, MAX_DEFINITIONS).map((loc) => {
            const target = relFromUri(ctx, loc.uri);
            return `${target ?? loc.uri}:${loc.range.start.line + 1}:${loc.range.start.character} (lsp)`;
          });
          if (locs.length > MAX_DEFINITIONS) {
            lines.push(`(+${locs.length - MAX_DEFINITIONS} more definitions — an overload set or a generated header)`);
          }
          return text(`definition of ${occ?.name ?? `${rel}:${args.line}`}:\n${lines.join('\n')}`);
        }
      }

      if (!occ) return text(`no identifier found at ${rel}:${args.line}`);
      if (occ.resolvedSymbolId !== null) {
        const target = ctx.store.getSymbolById(occ.resolvedSymbolId);
        if (target) {
          return text(
            `definition of ${occ.name}:\n${formatSymbolLine(target)} (index ${occ.confidence?.toFixed(2) ?? '?'})`,
          );
        }
      }
      const candidates = ctx.store
        .searchSymbols(occ.name, { limit: 5, offset: 0 })
        .filter((r) => r.name === occ.name);
      if (candidates.length === 0) return text(`"${occ.name}" is unresolved and has no indexed definition`);
      return text(
        `"${occ.name}" is unresolved; candidates:\n${candidates.map((r) => formatSymbolLine(r)).join('\n')}`,
      );
    },
  );

  server.registerTool(
    'type_hierarchy',
    {
      title: 'Type hierarchy',
      description:
        'Supertypes (direction=super: what this type extends/implements) or subtypes ' +
        '(direction=sub: what extends/implements it), as a tree.',
      inputSchema: {
        ...symbolArgs,
        direction: z.enum(['super', 'sub']).default('sub'),
        depth: z.number().int().min(1).max(5).default(3),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const found = findSymbol(ctx, args);
      if (!found.ok) return text(found.message);
      const sym = found.sym;
      const dir = args.direction === 'super' ? 'out' : 'in';
      const { lines, provenance } = renderHierarchy(ctx, sym.id, dir, TYPE_KINDS, args.depth, 50);
      const header = `${args.direction === 'super' ? 'supertypes of' : 'subtypes of'} ${sym.kind} ${sym.qualifiedName} (${sym.path}:${sym.startLine}) #${sym.id}`;
      if (lines.length === 0) {
        return text(`${header}\n${emptyGraphNote(sym, 'types', dir, { subject: 'short' })}`);
      }
      return text(pageFor('type_hierarchy', args, lines, {
        sticky: provenance ? [header, provenance] : [header],
      }));
    },
  );

  server.registerTool(
    'get_dependencies',
    {
      title: 'File dependencies',
      description:
        'What a file imports (direction=out) or which files import it (direction=in). ' +
        'Unresolved specifiers are external packages or system headers.',
      inputSchema: {
        path: z.string().describe('file path, relative to the workspace root'),
        direction: z.enum(['out', 'in']).default('out'),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const rel = normalizeRel(ctx, args.path);
      const file = ctx.store.getFileByPath(rel);
      if (!file) return text(`file not indexed: ${rel}`);
      if (args.direction === 'out') {
        const deps = ctx.store.dependenciesOf(file.id);
        if (deps.length === 0) return text(`${rel}: no imports`);
        const lines = deps.map(
          (d) => {
            // what exactly A takes from B — stored since v1, never surfaced until now
            const names = d.names.length > 0 ? `  { ${d.names.slice(0, 8).join(', ')}${d.names.length > 8 ? `, +${d.names.length - 8}` : ''} }` : '';
            return `${rel}:${d.startLine}  ${d.specifier}  ->  ${d.resolvedPath ?? '(external)'}${names}`;
          },
        );
        return text(pageFor('get_dependencies', args, lines, { sticky: [`imports of ${rel}:`] }));
      }
      const dependents = ctx.store.dependentsOf(file.id);
      if (dependents.length === 0) return text(`${rel}: no files in the workspace import it`);
      const lines = dependents.map((d) => `${d.path}:${d.startLine}  (as "${d.specifier}")`);
      return text(pageFor('get_dependencies', args, lines, { sticky: [`files importing ${rel}:`] }));
    },
  );

  server.registerTool(
    'trace_path',
    {
      title: 'Trace call path',
      description:
        'Shortest call chain from one symbol to another over the indexed call graph — ' +
        '"how does the request handler end up in the DB layer?". Both ends accept a symbol id or an exact name.',
      inputSchema: {
        from_id: z.number().int().optional(),
        from_name: z.string().optional(),
        to_id: z.number().int().optional(),
        to_name: z.string().optional(),
        max_depth: z.number().int().min(1).max(10).default(6),
      },
    },
    async (args) => {
      const from = findSymbol(ctx, { symbol_id: args.from_id, name: args.from_name }, 'from_');
      if (!from.ok) return text(from.message);
      const to = findSymbol(ctx, { symbol_id: args.to_id, name: args.to_name }, 'to_');
      if (!to.ok) return text(to.message);

      const chain = shortestCallPath(ctx, from.sym.id, to.sym.id, args.max_depth);
      if (!chain) {
        return text(
          `no call path from ${from.sym.qualifiedName} to ${to.sym.qualifiedName} within depth ${args.max_depth} (structural index only — indirect/dynamic calls may be missing)`,
        );
      }
      const lines = chain.map((id, i) => {
        const s = ctx.store.getSymbolById(id)!;
        return `${'  '.repeat(i)}${i > 0 ? '-> ' : ''}${s.kind} ${s.qualifiedName} (${s.path}:${s.startLine}) #${s.id}`;
      });
      return text(`call path (${chain.length - 1} hops):\n${lines.join('\n')}`);
    },
  );
}
