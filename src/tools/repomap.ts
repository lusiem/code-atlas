import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { Store } from '../db/store.js';
import type { FileLang } from '../types.js';
import { detectEntryPoints, type EntryPoint } from '../analysis/entrypoints.js';
import { inventoryExternals, type ExternalsInventory } from '../analysis/externals.js';
import { rankSymbols, type ImportanceModel } from '../analysis/importance.js';
import { formatSymbolLine, text } from './format.js';
import { dirAtDepth, isGeneratedPath } from './paths.js';
import { cursorArg, estimateTokens, maxTokensArg, pageFor } from './tokens.js';

export type DirRole = 'source' | 'test' | 'generated' | 'assets';

export interface DirNode {
  path: string;
  files: number;
  symbols: number;
  bytes: number;
  langs: Map<FileLang, number>;
  testFiles: number;
  generatedFiles: number;
  role: DirRole;
  fanIn: Set<string>;
  fanOut: Set<string>;
}

interface RepoModel {
  key: string;
  entries: EntryPoint[];
  routeHandlers: number;
  routeFiles: number;
  importance: ImportanceModel;
  externals: ExternalsInventory;
  fileToDir: Map<number, string>; // at the depth the model was built for
  totalFiles: number;
  totalSymbols: number;
  langShare: Array<{ lang: FileLang; files: number }>;
  baseTypes: Array<{ name: string; n: number }>;
}

/**
 * The expensive part of the model is cached per Store and keyed on the last
 * resolution, so re-rendering at a different depth or path_prefix is nearly free.
 *
 * Deliberately in memory rather than in `meta`: the SQLite index is already a
 * derived cache, the watcher writes symbols without going through this tool, and a
 * stale persisted blob is a wrong answer — worse than recomputing. A WeakMap also
 * means the many short-lived `Store(':memory:')` instances in the test suite cannot
 * leak.
 */
const CACHE = new WeakMap<Store, RepoModel>();

function cacheKey(store: Store): string {
  return [
    store.getMeta('resolved_at') ?? '0',
    store.getMeta('index_generation') ?? '',
    store.stats().files,
  ].join(':');
}

/** Roll files up into directories at a given depth, with sizes, roles and languages. */
export function buildDirTree(
  files: Array<{ id: number; path: string; lang: FileLang; isTest: boolean }>,
  sizes: Map<string, number>,
  symbolCounts: Map<number, number>,
  depth: number,
): { nodes: Map<string, DirNode>; fileToDir: Map<number, string> } {
  const nodes = new Map<string, DirNode>();
  const fileToDir = new Map<number, string>();
  for (const f of files) {
    const dir = dirAtDepth(f.path, depth);
    fileToDir.set(f.id, dir);
    let node = nodes.get(dir);
    if (!node) {
      nodes.set(dir, (node = {
        path: dir,
        files: 0,
        symbols: 0,
        bytes: 0,
        langs: new Map(),
        testFiles: 0,
        generatedFiles: 0,
        role: 'source',
        fanIn: new Set(),
        fanOut: new Set(),
      }));
    }
    node.files++;
    node.symbols += symbolCounts.get(f.id) ?? 0;
    node.bytes += sizes.get(f.path) ?? 0;
    node.langs.set(f.lang, (node.langs.get(f.lang) ?? 0) + 1);
    if (f.isTest) node.testFiles++;
    if (isGeneratedPath(f.path)) node.generatedFiles++;
  }
  for (const node of nodes.values()) {
    if (node.files === 0) continue;
    if (node.generatedFiles / node.files > 0.5) node.role = 'generated';
    else if (node.testFiles / node.files > 0.5) node.role = 'test';
  }
  return { nodes, fileToDir };
}

/** Directory-level import fan, counted in distinct sibling directories. */
export function computeDirFan(
  pairs: Array<{ src: number; dst: number }>,
  fileToDir: Map<number, string>,
  nodes: Map<string, DirNode>,
): void {
  for (const p of pairs) {
    const from = fileToDir.get(p.src);
    const to = fileToDir.get(p.dst);
    if (from === undefined || to === undefined || from === to) continue;
    nodes.get(from)?.fanOut.add(to);
    nodes.get(to)?.fanIn.add(from);
  }
}

function humanBytes(n: number): string {
  if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function dominantLang(node: DirNode): string {
  let best = '';
  let n = -1;
  for (const [lang, count] of node.langs) {
    if (count > n) {
      n = count;
      best = lang;
    }
  }
  return best;
}

function buildModel(ctx: AppContext): RepoModel {
  const { store } = ctx;
  const files = store.listFiles();
  const symbolCounts = store.symbolCountsByFile();
  const { handlerIds, fileIds } = store.routeAnchors();
  const entries = detectEntryPoints(ctx);

  const importance = rankSymbols(ctx, {
    entryPaths: new Set(entries.map((e) => e.path)),
    routeHandlerIds: handlerIds,
  });
  const externals = inventoryExternals(ctx);

  const langCounts = new Map<FileLang, number>();
  for (const f of files) langCounts.set(f.lang, (langCounts.get(f.lang) ?? 0) + 1);

  return {
    key: cacheKey(store),
    entries,
    routeHandlers: handlerIds.size,
    routeFiles: fileIds.size,
    importance,
    externals,
    fileToDir: new Map(),
    totalFiles: files.length,
    totalSymbols: [...symbolCounts.values()].reduce((a, b) => a + b, 0),
    langShare: [...langCounts.entries()]
      .map(([lang, n]) => ({ lang, files: n }))
      .sort((a, b) => b.files - a.files),
    baseTypes: store.baseTypeCounts(undefined, 8),
  };
}

function renderTree(
  nodes: Map<string, DirNode>,
  depth: number,
  totalDirs: number,
  limit: number,
): string[] {
  const sorted = [...nodes.values()].sort(
    (a, b) => b.fanIn.size - a.fanIn.size || b.files - a.files || (a.path < b.path ? -1 : 1),
  );
  const shown = sorted.slice(0, limit);
  const width = Math.min(44, Math.max(8, ...shown.map((n) => n.path.length + 1)));
  const lines = shown.map((n) => {
    const name = `${n.path || '(root)'}/`.padEnd(width);
    const role = n.role === 'source' ? '' : `  ${n.role}`;
    return (
      `${name} ${String(n.files).padStart(5)} files ${String(n.symbols).padStart(7)} sym  ` +
      `${dominantLang(n).padEnd(10)} in ${String(n.fanIn.size).padStart(3)} out ${String(n.fanOut.size).padStart(3)}` +
      `  ${humanBytes(n.bytes).padStart(8)}${role}`
    );
  });
  if (sorted.length > shown.length) {
    lines.push(`(+${sorted.length - shown.length} more directories at depth ${depth} of ${totalDirs} total — pass path_prefix to zoom)`);
  }

  // layering, read straight off the fan sets
  const foundation = sorted.filter((n) => n.fanIn.size > 0 && n.fanOut.size === 0).map((n) => n.path || '(root)');
  if (foundation.length > 0) {
    lines.push(`foundation (imported, imports nothing local): ${foundation.slice(0, 6).join(' · ')}`);
  }
  const mutual: string[] = [];
  for (const a of sorted) {
    for (const b of a.fanOut) {
      if (a.path < b && nodes.get(b)?.fanOut.has(a.path)) mutual.push(`${a.path || '(root)'} <-> ${b}`);
    }
  }
  if (mutual.length > 0) lines.push(`mutual imports: ${mutual.slice(0, 4).join(' · ')}`);
  return lines;
}

export function registerRepoMapTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    'repo_map',
    {
      title: 'Repository map',
      description:
        'Annotated architecture map of the workspace — the first call to make in an unfamiliar repo. ' +
        'Directory tree with per-directory file/symbol counts, dominant language, role, size and import ' +
        'fan-in/fan-out (so layering is visible), plus entry points, the highest-fan-in symbols, and the ' +
        'third-party dependency inventory. One budgeted call instead of a grep sweep. Use path_prefix and ' +
        'depth to zoom into a subtree, and sections to ask for just one part. Ranking is structural and ' +
        'heuristic: reflection, DI and string-keyed dispatch are invisible to it.',
      inputSchema: {
        path_prefix: z.string().optional()
          .describe('root-relative directory to map; omit for the whole workspace'),
        depth: z.number().int().min(1).max(6).default(2)
          .describe('directory levels to roll up to; auto-reduced when the tree exceeds max_tokens'),
        sections: z.array(z.enum(['entrypoints', 'tree', 'key', 'deps'])).optional()
          .describe('default: all four'),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const { store } = ctx;
      const want = new Set(args.sections ?? ['entrypoints', 'tree', 'key', 'deps']);
      const prefix = args.path_prefix?.replace(/\\/g, '/').replace(/\/$/, '');

      let model = CACHE.get(store);
      if (!model || model.key !== cacheKey(store)) {
        model = buildModel(ctx);
        CACHE.set(store, model);
      }
      // yield once: better-sqlite3 is synchronous, and a cold build on a large repo
      // would otherwise hold the event loop away from the watcher
      await new Promise((r) => setImmediate(r));

      let files = store.listFiles();
      if (prefix) files = files.filter((f) => f.path === prefix || f.path.startsWith(`${prefix}/`));
      if (files.length === 0) {
        return text(
          `nothing indexed under ${prefix ?? ctx.config.root} — check the path, or call index_status if the index is still building`,
        );
      }

      const langs = new Map<FileLang, number>();
      for (const f of files) langs.set(f.lang, (langs.get(f.lang) ?? 0) + 1);
      const langLine = [...langs.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([l, n]) => `${l} ${Math.round((n / files.length) * 100)}%`)
        .join(', ');

      const header: string[] = [
        `repo_map ${prefix ? `${ctx.config.root}/${prefix}` : ctx.config.root}`,
        `${files.length} files · ${model.totalSymbols.toLocaleString()} symbols · ${langLine} · index ${ctx.indexer.progress.state}`,
        'ranking: structural — distinct-file fan-in over resolved imports and call/type edges; heuristic, not exact',
      ];
      if (!model.importance.refsAvailable) {
        header.push(
          `ref counts omitted: ${model.importance.occurrences.toLocaleString()} occurrences over the 2M guard — ranking uses edges + imports only`,
        );
      }

      const body: string[] = [];

      if (want.has('entrypoints')) {
        const entries = prefix
          ? model.entries.filter((e) => e.path === prefix || e.path.startsWith(`${prefix}/`))
          : model.entries;
        body.push('', `--- entry points (${entries.length}) ---`);
        if (entries.length === 0) {
          body.push('none detected — no manifest entry, no main symbol, no conventional index/main file at depth <= 2');
        }
        for (const e of entries.slice(0, 12)) {
          body.push(
            `${e.path}${e.line ? `:${e.line}` : ''}${e.symbolId ? ` #${e.symbolId}` : ''}  [${e.tier} ${e.confidence.toFixed(2)}] ${e.reason}`,
          );
        }
        if (entries.length > 12) body.push(`(+${entries.length - 12} more)`);
        if (model.routeHandlers > 0) {
          body.push(`routes: ${model.routeHandlers} handlers across ${model.routeFiles} files — list_routes for the table`);
        }
      }

      if (want.has('tree')) {
        const sizes = store.fileSizes();
        const symbolCounts = store.symbolCountsByFile();
        const pairs = store.importPairIds();
        // render at the requested depth, stepping down until the tree fits its share
        const share = Math.max(200, Math.floor(args.max_tokens * 0.5));
        let depth = args.depth;
        let treeLines: string[] = [];
        let reduced = false;
        for (; depth >= 1; depth--) {
          const { nodes, fileToDir } = buildDirTree(files, sizes, symbolCounts, depth);
          computeDirFan(pairs, fileToDir, nodes);
          treeLines = renderTree(nodes, depth, nodes.size, 40);
          if (estimateTokens(treeLines.join('\n')) + treeLines.length <= share || depth === 1) break;
          reduced = true;
        }
        body.push(
          '',
          `--- tree (depth ${depth}${reduced ? `, auto-reduced from ${args.depth} to fit max_tokens` : ''}; counts are subtree totals, in/out = distinct sibling dirs) ---`,
          ...treeLines,
        );
      }

      if (want.has('key')) {
        const inScope = prefix
          ? new Set(files.map((f) => f.id))
          : null;
        const top: string[] = [];
        for (const r of model.importance.ranked) {
          if (top.length >= 25) break;
          const sym = store.getSymbolById(r.id);
          if (!sym) continue;
          if (inScope && !(sym.path === prefix || sym.path.startsWith(`${prefix}/`))) continue;
          top.push(`${formatSymbolLine(sym, { verbosity: 'terse' })}  ${r.reasons.join(' · ')}`);
        }
        body.push('', `--- key symbols (top ${top.length} by structural importance) ---`);
        body.push(...(top.length > 0 ? top : ['no ranked symbols in scope — the index may have no call/type edges yet']));
        if (model.baseTypes.length > 0) {
          body.push(
            `declared base types not resolved in-index (the framework surface): ${model.baseTypes.map((b) => `${b.name} (${b.n})`).join(' · ')}`,
          );
        }
      }

      if (want.has('deps')) {
        const inv = prefix ? inventoryExternals(ctx, prefix) : model.externals;
        const third = inv.packages.filter((p) => p.classification === 'external');
        body.push('', `--- external dependencies (${third.length} third-party, ${inv.packages.length} incl. stdlib/builtin) ---`);
        if (inv.packages.length === 0) {
          body.push('no unresolved imports — this workspace imports nothing outside itself');
        }
        const width = Math.min(34, Math.max(8, ...inv.packages.slice(0, 15).map((p) => p.key.length + 1)));
        for (const p of inv.packages.slice(0, 15)) {
          const names = p.names.length > 0 ? `  ${p.names.slice(0, 4).join(', ')}` : '';
          const tag = p.declared ? `  [${p.declared}]` : p.classification === 'external' ? '  [undeclared]' : `  [${p.classification}]`;
          body.push(`${p.key.padEnd(width)} ${String(p.files).padStart(4)} files${names}${tag}`);
        }
        if (inv.packages.length > 15) body.push(`(+${inv.packages.length - 15} more)`);
        if (inv.unusedDeclared.length > 0) {
          body.push(`declared but never imported in indexed code: ${inv.unusedDeclared.slice(0, 10).join(', ')}`);
        }
        body.push('(stdlib/builtin classification is a partial list — unlisted modules fall back to "external")');
      }

      return text(pageFor('repo_map', args, body, { sticky: header }));
    },
  );
}
