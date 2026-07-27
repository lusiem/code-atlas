import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { extractorFor, supportedLanguages } from '../parsing/registry.js';
import { compileQuery, parse } from '../parsing/loader.js';
import { semanticSearch } from '../embeddings/search.js';
import { lspHoverFor } from '../lsp/overlay.js';
import {
  formatSymbolLine, hoistTag, normalizeRel, paginationFooter, readSnippet,
  renderOutlineBudgeted, text,
} from './format.js';
import {
  cursorArg, estimateTokens, fitLines, maxTokensArg, pageFor, paginateText,
} from './tokens.js';
import { registerAgentTools } from './agent.js';
import { registerDiagramTool } from './diagram.js';
import { registerEngineTools } from './engines.js';
import { registerFrameworkTools } from './frameworks.js';
import { registerGraphTools } from './graph.js';
import { registerHealthTools } from './health.js';
import { registerImpactTool } from './impact.js';
import { registerPackTool } from './pack.js';
import { registerContentTool } from './content.js';
import { registerHistoryTools } from './history.js';
import { registerRepoMapTool } from './repomap.js';
import { detectEntryPoints } from '../analysis/entrypoints.js';
import { inventoryExternals } from '../analysis/externals.js';
import { dirAtDepth } from './paths.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LANGUAGES } from '../languages.js';
import type { FileLang, LanguageId, SymbolKind, SymbolRow } from '../types.js';

const KIND_VALUES = [
  'function', 'method', 'constructor', 'class', 'interface', 'trait', 'struct', 'enum',
  'enum_member', 'type_alias', 'variable', 'constant', 'property', 'field', 'namespace',
  'module', 'signal', 'macro', 'impl', 'blueprint_function', 'event_dispatcher',
] as const;

// derived from the language registry so new languages are filterable for free;
// 'uasset' is the synthetic lang of Unreal Blueprint symbol rows
const LANG_VALUES: [FileLang, ...FileLang[]] = ['uasset', ...LANGUAGES.map((l) => l.id)];

export function registerTools(server: McpServer, ctx: AppContext): void {
  registerGraphTools(server, ctx);
  registerAgentTools(server, ctx);
  registerEngineTools(server, ctx);
  registerDiagramTool(server, ctx);
  registerImpactTool(server, ctx);
  registerPackTool(server, ctx);
  registerHealthTools(server, ctx);
  registerFrameworkTools(server, ctx);
  registerRepoMapTool(server, ctx);
  registerContentTool(server, ctx);
  registerHistoryTools(server, ctx);

  server.registerTool(
    'project_overview',
    {
      title: 'Project overview',
      description:
        'Cheap orientation router: languages, file/symbol counts, index freshness, top-level layout, ' +
        'entry-point and dependency counts. Call repo_map next for the annotated architecture map.',
      inputSchema: {},
    },
    async () => {
      const { store, indexer, config } = ctx;
      const counts = store.countsByLanguage();
      const stats = store.stats();
      const lines: string[] = [];
      lines.push(`workspace: ${config.root}`);
      lines.push(`index: ${indexer.progress.state}${indexer.progress.state === 'indexing' ? ` (${indexer.progress.processedFiles}/${indexer.progress.totalFiles})` : ''}`);
      lines.push(
        `totals: ${stats.files} files, ${stats.symbols} symbols, ${stats.imports} imports, ${stats.occurrences} occurrences, ${stats.edges} graph edges`,
      );
      if (counts.length > 0) {
        lines.push('', 'languages:');
        for (const c of counts) lines.push(`  ${c.lang}: ${c.files} files, ${c.symbols} symbols`);
      }
      const assetStats = store.assetStats();
      if (assetStats.length > 0) {
        const byEngine = new Map<string, string[]>();
        for (const a of assetStats) {
          const list = byEngine.get(a.engine) ?? [];
          list.push(`${a.n} ${a.kind}`);
          byEngine.set(a.engine, list);
        }
        lines.push('', 'engine assets:');
        for (const [engine, parts] of byEngine) lines.push(`  ${engine}: ${parts.join(', ')}`);
      }
      const routeStats = store.routeStats();
      if (routeStats.length > 0) {
        lines.push('', 'frameworks:');
        for (const r of routeStats) lines.push(`  ${r.framework}: ${r.n} routes`);
      }
      // cheap orientation, all bounded queries — the expensive ranking lives in repo_map
      const byTopDir = new Map<string, number>();
      for (const f of store.listFiles()) {
        const top = dirAtDepth(f.path, 1) || '(root)';
        byTopDir.set(top, (byTopDir.get(top) ?? 0) + 1);
      }
      if (byTopDir.size > 0) {
        const top = [...byTopDir.entries()].sort((a, b) => b[1] - a[1]);
        lines.push(
          '',
          `layout: ${top.slice(0, 6).map(([d, n]) => `${d}/ ${n}`).join(' · ')}` +
            (top.length > 6 ? ` · (+${top.length - 6} more)` : ''),
        );
      }
      const entries = detectEntryPoints(ctx, { limit: 3 });
      if (entries.length > 0) {
        lines.push(`entry points: ${entries.map((e) => e.path).join(', ')}`);
      }
      const third = inventoryExternals(ctx).packages.filter((p) => p.classification === 'external');
      if (third.length > 0) {
        lines.push(`external packages: ${third.length} — ${third.slice(0, 5).map((p) => p.key).join(', ')}`);
      }

      // The extractor inventory moved to index_status, where capability and
      // degradation reporting already lives; "next: repo_map" is already in the
      // server instructions injected into every session.
      return text(lines.join('\n'));
    },
  );

  server.registerTool(
    'index_status',
    {
      title: 'Index status',
      description: 'Indexing progress, per-file errors, and freshness of the code index.',
      inputSchema: {},
    },
    async () => {
      const p = ctx.indexer.progress;
      const lines = [
        `state: ${p.state}`,
        `files: ${p.processedFiles}/${p.totalFiles} processed, ${p.changedFiles} (re)indexed, ${p.removedFiles} removed`,
      ];
      if (p.startedAt) {
        const took = (p.finishedAt ?? Date.now()) - p.startedAt;
        lines.push(`last sweep: started ${new Date(p.startedAt).toISOString()}, ${p.finishedAt ? `took ${took} ms` : `running for ${took} ms`}`);
      }
      if (p.resolve) {
        lines.push(
          `last resolution (${p.resolve.mode}, ${p.resolve.files} files): ` +
            `${p.resolve.imports.resolved}/${p.resolve.imports.total} imports, ` +
            `${p.resolve.occurrences.resolved}/${p.resolve.occurrences.total} occurrences considered, ` +
            `${p.resolve.edges} edges written`,
        );
      }
      const w = ctx.watcher?.status;
      lines.push(
        w?.watching
          ? `watcher: active, ${w.batches} batches applied` +
              (w.lastBatchAt ? `, last at ${new Date(w.lastBatchAt).toISOString()}` : '') +
              (w.pending > 0 ? `, ${w.pending} paths pending` : '')
          : 'watcher: off (refresh via reindex or restart)',
      );
      if (ctx.lsp) lines.push(...ctx.lsp.statusLines());
      if (ctx.embedder) lines.push(...ctx.embedder.statusLines());
      // history degradation has to be visible, like every other optional layer
      if (!ctx.config.history.enabled) {
        lines.push('history: disabled');
      } else {
        const h = ctx.store.historyStats();
        const head = ctx.store.getMeta('git_head');
        lines.push(
          h.commits === 0
            ? 'history: empty — not a git repository, or the background import has not run yet'
            : `history: ${h.commits} commits cached (${ctx.config.history.window}` +
                `${head ? `, HEAD ${head.slice(0, 8)}` : ''}` +
                `${h.oldest ? `, back to ${new Date(h.oldest * 1000).toISOString().slice(0, 10)}` : ''})`,
        );
      }
      if (!ctx.config.content.enabled) {
        lines.push('content: disabled — search_content falls back to a bounded direct scan');
      } else {
        const c = ctx.store.contentStats();
        lines.push(
          `content: ${c.indexed} file(s) searchable by text (${c.docs} non-code)` +
            (c.total > c.indexed ? `, ${c.total - c.indexed} not searchable (minified or generated)` : ''),
        );
      }
      if (p.skipped.length > 0) {
        const largest = [...p.skipped].sort((a, b) => b.size - a.size)[0]!;
        lines.push(
          `skipped: ${p.skipped.length} file(s) over maxFileBytes (${Math.round(ctx.config.maxFileBytes / 1024 / 1024)} MB)` +
            ` — largest ${largest.relPath} (${Math.round(largest.size / 1024 / 1024)} MB)`,
        );
      }
      // capability inventory belongs with the other degradation reporting
      lines.push(`extractors active: ${supportedLanguages().join(', ')}`);
      if (p.errors.length > 0) {
        lines.push('', `errors (${p.errors.length}):`);
        for (const e of p.errors.slice(0, 10)) lines.push(`  ${e.path}: ${e.message}`);
      }
      return text(lines.join('\n'));
    },
  );

  server.registerTool(
    'reindex',
    {
      title: 'Reindex workspace',
      description: 'Force an incremental re-scan of the workspace (hash-checks every file, reindexes changed ones).',
      inputSchema: {},
    },
    async () => {
      void ctx.indexer.run();
      return text('reindex started; poll index_status for progress');
    },
  );

  server.registerTool(
    'search_symbols',
    {
      title: 'Search symbols',
      description:
        'Search definitions (functions, classes, methods, …) by name across the whole workspace. ' +
        'Matches name prefixes and doc comments; falls back to substring match. ' +
        'Returns one line per symbol with its id (#N) for use with get_symbol_info.',
      inputSchema: {
        query: z.string().min(1).describe('symbol name or name fragment, e.g. "parseConfig" or "http client"'),
        kind: z.enum(KIND_VALUES).optional().describe('filter by symbol kind'),
        lang: z.enum(LANG_VALUES).optional(),
        path_prefix: z.string().optional().describe('restrict to files under this root-relative path'),
        exported_only: z.boolean().optional().describe('only public/exported symbols'),
        limit: z.number().int().min(1).max(200).default(20),
        offset: z.number().int().min(0).default(0),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const rows = ctx.store.searchSymbols(args.query, {
        kind: args.kind as SymbolKind | undefined,
        lang: args.lang as LanguageId | undefined,
        pathPrefix: args.path_prefix ? normalizeRel(ctx, args.path_prefix) : undefined,
        exportedOnly: args.exported_only,
        limit: args.limit,
        offset: args.offset,
      });
      if (rows.length === 0) return text(`no symbols matching "${args.query}"`);
      const fitted = fitLines((v) => rows.map((r) => formatSymbolLine(r, { verbosity: v })), args.max_tokens);
      const footer = paginationFooter(rows.length, args.limit, args.offset);
      return text(
        paginateText(fitted.lines, {
          tool: 'search_symbols',
          maxTokens: args.max_tokens,
          cursor: args.cursor,
          args: { query: args.query, kind: args.kind, lang: args.lang, path_prefix: args.path_prefix, exported_only: args.exported_only, limit: args.limit, offset: args.offset },
          ...(fitted.note ? { sticky: [fitted.note] } : {}),
          ...(footer ? { tailNote: footer.replace(/^\n/, '') } : {}),
        }),
      );
    },
  );

  server.registerTool(
    'semantic_search',
    {
      title: 'Semantic code search',
      description:
        'Natural-language search over the code: describe behavior ("where is retry backoff implemented", ' +
        '"function that validates auth tokens") rather than symbol names. Hybrid keyword+embedding ranking, ' +
        'fully local. First-ever call downloads the embedding model (~150 MB one-time); until embedding ' +
        'coverage completes, results are keyword-weighted and say so.',
      inputSchema: {
        query: z.string().min(1).describe('what the code does, in plain language'),
        k: z.number().int().min(1).max(50).default(10),
        lang: z.enum(LANG_VALUES).optional(),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const result = await semanticSearch(ctx, args.query, args.k, args.lang as LanguageId | undefined);
      if (result.hits.length === 0) {
        return text(`no matches for "${args.query}"${result.note ? `\n(${result.note})` : ''}`);
      }
      // `sources` describes the index state, not the row, so it is the same for
      // every hit in a response — state it once and keep the per-row score
      const { dominant, uniform, tagFor } = hoistTag(result.hits, (h) => h.sources);
      const fitted = fitLines(
        (v) =>
          result.hits.map((h) => {
            const cos = h.cosine !== null ? ` cos=${h.cosine.toFixed(2)}` : '';
            const src = tagFor(h);
            // hoisted: the score alone. Otherwise the original `[sources cos=…]`.
            const prefix = src ? `[${src}${cos}] ` : cos ? `${cos.trim()} ` : '';
            return `${prefix}${formatSymbolLine(h.symbol, { verbosity: v })}`;
          }),
        args.max_tokens,
      );
      // the coverage hedge is sticky: it is the provenance of every line below it
      const sticky = [
        dominant ? `ranking: ${uniform ? dominant : `${dominant} unless a row says otherwise`}` : '',
        result.note ? `(${result.note})` : '',
        fitted.note ?? '',
      ].filter(Boolean);
      return text(
        paginateText(fitted.lines, {
          tool: 'semantic_search',
          maxTokens: args.max_tokens,
          cursor: args.cursor,
          args: { query: args.query, k: args.k, lang: args.lang },
          ...(sticky.length > 0 ? { sticky } : {}),
        }),
      );
    },
  );

  server.registerTool(
    'get_file_outline',
    {
      title: 'File outline',
      description:
        'Hierarchical outline of every definition in a file, with signatures — read the structure of a file ' +
        'without reading its source. Pass a DIRECTORY instead of a file to get its public API surface in one ' +
        'call rather than one call per file. Over budget, nesting depth is shed before any top-level symbol ' +
        'is dropped, so the shape stays honest. Set include_docs to also get first-line doc comments.',
      inputSchema: {
        path: z.string().describe('file OR directory path, relative to the workspace root'),
        include_docs: z.boolean().default(false),
        exported_only: z.boolean().optional()
          .describe('directories default to true (public API surface); files default to false'),
        recursive: z.boolean().default(false).describe('directory: include subdirectories'),
        max_depth: z.number().int().min(0).max(10).optional()
          .describe('cap nesting depth; members below it collapse into a (+N members) count'),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const rel = normalizeRel(ctx, args.path).replace(/\/$/, '');
      const file = ctx.store.getFileByPath(rel);
      const pageArgs = {
        tool: 'get_file_outline',
        maxTokens: args.max_tokens,
        cursor: args.cursor,
        args: { path: rel, include_docs: args.include_docs, exported_only: args.exported_only, recursive: args.recursive, max_depth: args.max_depth },
      };

      if (file) {
        const symbols = ctx.store.symbolsForFile(file.id);
        if (symbols.length === 0) return text(`${rel}: no symbols extracted`);
        const shown = args.exported_only ? symbols.filter((s) => s.isExported) : symbols;
        const header = `${rel} (${file.lang}, ${symbols.length} symbols)`;
        const budget = Math.max(1, args.max_tokens - estimateTokens(header) - 40);
        const out = renderOutlineBudgeted(shown, budget, {
          includeDocs: args.include_docs,
          ...(args.max_depth !== undefined ? { maxDepth: args.max_depth } : {}),
        });
        const sticky = [header];
        if (out.collapsed > 0) {
          sticky.push(
            `depth limited to ${out.depthShown} to fit ~${args.max_tokens} tokens — ${out.collapsed} nested members collapsed; raise max_tokens or pass max_depth for them`,
          );
        }
        return text(paginateText(out.lines, { ...pageArgs, sticky }));
      }

      // not a file — try it as a directory
      const exportedOnly = args.exported_only ?? true;
      const symbols = ctx.store.symbolsForDirectory(rel, {
        recursive: args.recursive,
        exportedOnly,
        limit: 4000,
      });
      if (symbols.length === 0) {
        return text(
          `not indexed: ${rel} — no such file, and no indexed symbols under it as a directory ` +
            `(is the path relative to ${ctx.config.root}? try recursive=true, or exported_only=false)`,
        );
      }

      const byFile = new Map<string, SymbolRow[]>();
      for (const s of symbols) {
        const list = byFile.get(s.path) ?? [];
        list.push(s);
        byFile.set(s.path, list);
      }
      const header =
        `directory outline: ${rel} (${byFile.size} files, ${symbols.length} symbols, ` +
        `exported_only=${exportedOnly}, ${args.recursive ? 'recursive' : 'non-recursive'})`;
      const perFile = Math.max(1, Math.floor((args.max_tokens - estimateTokens(header) - 40) / byFile.size));
      const body: string[] = [];
      for (const [path, syms] of byFile) {
        body.push('', `${path} (${syms[0]!.lang}, ${syms.length} symbols)`);
        body.push(...renderOutlineBudgeted(syms, perFile, {
          includeDocs: args.include_docs,
          ...(args.max_depth !== undefined ? { maxDepth: args.max_depth } : {}),
        }).lines);
      }
      const tailNote = args.recursive ? undefined : '(direct children only — pass recursive=true for subdirectories)';
      return text(paginateText(body, { ...pageArgs, sticky: [header], ...(tailNote ? { tailNote } : {}) }));
    },
  );

  server.registerTool(
    'get_symbol_info',
    {
      title: 'Symbol info',
      description:
        'Full detail for one symbol: signature, doc comment, location, container — and optionally its source. ' +
        'Identify the symbol by id (from search_symbols/get_file_outline), by file+line position, or by exact name.',
      inputSchema: {
        symbol_id: z.number().int().optional(),
        path: z.string().optional().describe('with line: look up the innermost symbol at that position'),
        line: z.number().int().min(1).optional(),
        name: z.string().optional().describe('exact name; lists all matches if ambiguous'),
        include_source: z.boolean().default(false)
          .describe('append the symbol source; a long body pages via cursor instead of being cut at 60 lines'),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const { store, config } = ctx;
      let targets: SymbolRow[] = [];
      if (args.symbol_id !== undefined) {
        const row = store.getSymbolById(args.symbol_id);
        if (row) targets = [row];
      } else if (args.path && args.line !== undefined) {
        const rel = normalizeRel(ctx, args.path);
        const file = store.getFileByPath(rel);
        if (!file) return text(`file not indexed: ${rel}`);
        // no column given: match the innermost symbol anywhere on that line
        const row = store.symbolAt(file.id, args.line, Number.MAX_SAFE_INTEGER);
        if (row) targets = [row];
      } else if (args.name) {
        targets = store.symbolsByExactName(args.name);
      } else {
        return text('provide symbol_id, path+line, or name');
      }

      if (targets.length === 0) return text('symbol not found');
      if (targets.length > 1) {
        return text(
          `ambiguous — ${targets.length} matches:\n` +
            targets.map((r) => formatSymbolLine(r, { verbosity: 'terse' })).join('\n'),
        );
      }

      const sym = targets[0]!;
      // identity is sticky — it must survive any budget, or a paged response says
      // nothing about which symbol it describes
      const sticky: string[] = [
        `${sym.kind} ${sym.qualifiedName}  (${sym.path}:${sym.startLine}-${sym.endLine}) #${sym.id}`,
        `lang: ${sym.lang}   exported: ${sym.isExported}`,
      ];
      if (sym.signature) sticky.push(`signature: ${sym.signature}`);
      if (sym.parentSymbolId !== null) {
        const parent = store.getSymbolById(sym.parentSymbolId);
        if (parent) sticky.push(`container: ${parent.kind} ${parent.qualifiedName} #${parent.id}`);
      }

      // budgeted, in sacrifice order: doc, then hover, then source
      const body: string[] = [];
      if (sym.docComment) body.push('', ...sym.docComment.split('\n'));
      const hover = await lspHoverFor(ctx, sym);
      if (hover) body.push('', `--- hover (lsp) ---`, ...hover.split('\n'));
      if (args.include_source) {
        // no line cap: the cursor pages a long body instead of truncating it
        body.push('', ...readSnippet(config.root, sym.path, sym.startLine, sym.endLine, Number.MAX_SAFE_INTEGER).split('\n'));
      }
      if (body.length === 0) return text(sticky.join('\n'));
      return text(
        paginateText(body, {
          tool: 'get_symbol_info',
          maxTokens: args.max_tokens,
          cursor: args.cursor,
          args: { symbol_id: sym.id, include_source: args.include_source },
          sticky,
        }),
      );
    },
  );

  server.registerTool(
    'batch_symbols',
    {
      title: 'Batch symbol lookup',
      description:
        'Compact one-line info for up to 50 symbol ids in a single call — resolve the #ids from ' +
        'call_hierarchy / change_impact / find_dead_code output without one get_symbol_info round ' +
        'trip each. Set include_source for the definition snippets too.',
      inputSchema: {
        symbol_ids: z.array(z.number().int()).min(1).max(50),
        include_source: z.boolean().default(false).describe('append each definition (up to 20 lines)'),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const render = (verbosity: 'full' | 'terse'): string[] => {
        const lines: string[] = [];
        for (const id of args.symbol_ids) {
          const sym = ctx.store.getSymbolById(id);
          if (!sym) {
            lines.push(`#${id}: no such symbol`);
            continue;
          }
          lines.push(formatSymbolLine(sym, { includeDoc: verbosity === 'full', verbosity }));
          if (args.include_source) {
            try {
              lines.push(readSnippet(ctx.config.root, sym.path, sym.startLine, sym.endLine, 20), '');
            } catch {
              lines.push('    (source unreadable)', '');
            }
          }
        }
        return lines;
      };
      const fitted = fitLines(render, args.max_tokens);
      return text(pageFor('batch_symbols', args, fitted.lines, {
        ...(fitted.note ? { sticky: [fitted.note] } : {}),
      }));
    },
  );

  server.registerTool(
    'ast_query',
    {
      title: 'AST pattern query',
      description:
        'Run a raw tree-sitter S-expression query over indexed files of one language and return every capture ' +
        'as path:line with the captured text. Powerful for structural searches no regex can express, e.g. ' +
        '`(call_expression function: (identifier) @fn (#eq? @fn "eval"))` or `(for_statement (await_expression) @hit)`. ' +
        'Parses files on demand, normalized the same way the indexer parses them (e.g. C++ dllexport macros ' +
        'blanked so class nodes parse) — use path_prefix to narrow scope on big repos.',
      inputSchema: {
        pattern: z.string().describe('tree-sitter query source'),
        lang: z.enum(LANG_VALUES),
        path_prefix: z.string().optional(),
        limit: z.number().int().min(1).max(500).default(50),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const lang = args.lang as LanguageId;
      try {
        await compileQuery(lang, args.pattern);
      } catch (err) {
        return text(`invalid query: ${err instanceof Error ? err.message : String(err)}`);
      }
      const prefix = args.path_prefix ? normalizeRel(ctx, args.path_prefix) : null;
      const files = ctx.store
        .listFiles()
        .filter((f) => f.lang === lang && (!prefix || f.path.startsWith(prefix)));

      const preprocess = extractorFor(lang)?.preprocess;
      const results: string[] = [];
      let scanned = 0;
      for (const file of files) {
        if (results.length >= args.limit) break;
        scanned++;
        let source: string;
        try {
          source = readFileSync(join(ctx.config.root, file.path), 'utf8');
        } catch {
          continue;
        }
        // same offset-preserving cleanup the indexer applies, so structural
        // queries see the same tree the index was built from
        if (preprocess) source = preprocess(source);
        const tree = await parse(lang, source);
        try {
          const query = await compileQuery(lang, args.pattern);
          for (const cap of query.captures(tree.rootNode)) {
            if (results.length >= args.limit) break;
            const snippet = cap.node.text.replace(/\s+/g, ' ').slice(0, 120);
            results.push(`${file.path}:${cap.node.startPosition.row + 1} @${cap.name}  ${snippet}`);
          }
        } finally {
          tree.delete();
        }
      }
      if (results.length === 0) return text(`no matches in ${scanned} ${lang} files`);
      const footer =
        results.length >= args.limit ? `(hit limit=${args.limit} after ${scanned}/${files.length} files — narrow with path_prefix)` : undefined;
      return text(pageFor('ast_query', args, results, { ...(footer ? { tailNote: footer } : {}) }));
    },
  );
}
