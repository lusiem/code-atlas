import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { LanguageId, SymbolRow } from '../types.js';
import { LANGUAGES } from '../languages.js';
import { entryPointPathSet } from '../analysis/entrypoints.js';
import { type FileChurn, fileChurn } from '../git/churn.js';
import { parseSince } from '../git/history.js';
import { formatSymbolLine, normalizeRel, paginationFooter, text } from './format.js';
import { cursorArg, fitLines, maxTokensArg, pageFor, type Verbosity } from './tokens.js';

const LANG_VALUES = LANGUAGES.map((l) => l.id) as [LanguageId, ...LanguageId[]];

/** Kinds worth reporting as dead — bindings like variables/fields are too noisy. */
const DEAD_KINDS = [
  'function', 'method', 'class', 'interface', 'struct', 'enum', 'trait', 'type_alias', 'constant',
];

/** Unused-exports section: value kinds only — exported types are cheap and not actionable. */
const EXPORT_KINDS = ['function', 'class', 'constant', 'enum', 'struct', 'trait'];

/** Engine/framework callbacks invoked by name from outside the indexed code. */
const UNITY_MESSAGES = new Set([
  'Awake', 'Start', 'Update', 'FixedUpdate', 'LateUpdate', 'OnEnable', 'OnDisable', 'OnDestroy',
  'OnGUI', 'OnValidate', 'Reset', 'OnApplicationQuit', 'OnApplicationPause',
]);
const UNREAL_LIFECYCLE = new Set([
  'BeginPlay', 'EndPlay', 'Tick', 'NativeConstruct', 'NativeDestruct', 'GetLifetimeReplicatedProps',
  'SetupPlayerInputComponent', 'PostInitializeComponents',
]);

function isLifecycle(sym: SymbolRow): boolean {
  if (sym.lang === 'gdscript') return sym.name.startsWith('_'); // Godot virtual callbacks
  if (sym.lang === 'python') return /^__.*__$/.test(sym.name);
  if (sym.lang === 'c_sharp') return UNITY_MESSAGES.has(sym.name);
  if (sym.lang === 'cpp' || sym.lang === 'c') return UNREAL_LIFECYCLE.has(sym.name);
  return sym.name === 'main';
}

export function registerHealthTools(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    'find_dead_code',
    {
      title: 'Find dead code',
      description:
        'Symbols nothing references: no resolved occurrence and no graph edge points at them, after ' +
        'excluding entry points, route handlers, and engine/framework lifecycle callbacks. Candidates ' +
        'with unresolved same-name usages elsewhere are hedged as "possibly dead" — dynamic dispatch and ' +
        'reflection are invisible to a structural index, as are dependency injection, string-keyed lookups ' +
        'and consumers outside the workspace — treat this as a review list, not a delete list, and verify ' +
        'before deleting. A second section lists exported symbols only ever used inside their own file.',
      inputSchema: {
        lang: z.enum(LANG_VALUES).optional(),
        path_prefix: z.string().optional().describe('restrict to files under this root-relative path'),
        include_exports: z.boolean().default(true)
          .describe('also list exported symbols with internal-only references'),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const opts = {
        kinds: DEAD_KINDS,
        ...(args.lang ? { lang: args.lang as LanguageId } : {}),
        ...(args.path_prefix ? { pathPrefix: normalizeRel(ctx, args.path_prefix) } : {}),
        limit: 2000,
      };
      const { handlerIds, fileIds: routeFileIds } = ctx.store.routeAnchors();
      // every tier at once: manifests, main symbols, engine projects, conventions
      const entries = entryPointPathSet(ctx);
      const files = new Map(ctx.store.listFiles().map((f) => [f.path, f]));

      const keep = (s: SymbolRow): boolean => {
        if (handlerIds.has(s.id)) return false;
        if (isLifecycle(s)) return false;
        const file = files.get(s.path);
        if (file && routeFileIds.has(file.id)) return false; // decorator-routed files
        if (entries.has(s.path)) return false;
        return true;
      };

      const candidates = ctx.store.deadCandidates(opts).filter(keep);
      const main = candidates.filter((s) => !files.get(s.path)?.isTest);
      const testOnly = candidates.filter((s) => Boolean(files.get(s.path)?.isTest));
      // methods hedge on ANY same-name usage: a call resolved to a same-named
      // method on another type is exactly the dispatch ambiguity to fear
      const methodNames = main.filter((s) => s.kind === 'method').map((s) => s.name);
      const otherNames = main.filter((s) => s.kind !== 'method').map((s) => s.name);
      const nameHits = ctx.store.nameOccurrenceCounts(otherNames, true);
      for (const [name, n] of ctx.store.nameOccurrenceCounts(methodNames, false)) {
        nameHits.set(name, Math.max(nameHits.get(name) ?? 0, n));
      }

      const shown = main.slice(args.offset, args.offset + args.limit);
      const internal = args.include_exports
        ? ctx.store
            .internalOnlyExports({ ...opts, kinds: EXPORT_KINDS })
            .filter(keep)
            .filter((s) => !files.get(s.path)?.isTest)
        : [];

      /**
       * A name that appears in a config, manifest or doc file is exactly the
       * reflection / DI / string-keyed-dispatch case this tool's caveat has
       * always apologised for in the abstract. One FTS lookup per shown
       * candidate turns that blanket disclaimer into a per-symbol fact, and it
       * is the reason content search earns its place rather than duplicating
       * grep: only the index can cheaply ask this for fifty symbols at once.
       */
      const namedInText = new Map<number, string>();
      if (ctx.config.content.enabled) {
        for (const s of shown) {
          if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s.name)) continue;
          const where = ctx.store.contentCandidates(`"${s.name}"`, 2, { kind: 'doc' });
          if (where.length > 0) namedInText.set(s.id, where[0]!.path);
        }
      }

      // Rendered behind a verbosity switch so an over-budget answer sheds
      // signatures from every row rather than dropping candidates off the end —
      // a partial list of dead code invites deleting from an incomplete review.
      const build = (v: Verbosity): string[] => {
        const lines: string[] = [];
        if (shown.length === 0) {
          lines.push('none found — or everything surviving the exclusions is referenced');
        }
        // A high-confidence row says nothing the header does not already say, so
        // only the hedged ones carry a verdict line.
        for (const s of shown) {
          const hits = nameHits.get(s.name);
          const inText = namedInText.get(s.id);
          const why = [
            hits ? `${hits} same-name usage(s) elsewhere (dynamic dispatch?)` : '',
            inText ? `named in ${inText} — config or manifest, invisible to the graph` : '',
          ].filter(Boolean);
          lines.push(
            why.length > 0
              ? `${formatSymbolLine(s, { verbosity: v })}\n    possibly dead — ${why.join('; ')}`
              : formatSymbolLine(s, { verbosity: v }),
          );
        }
        lines.push(paginationFooter(shown.length, args.limit, args.offset).trim());

        if (testOnly.length > 0) {
          lines.push('', `test-only files (${testOnly.length} unreferenced helper(s)):`);
          for (const s of testOnly.slice(0, 10)) lines.push(`  ${formatSymbolLine(s, { verbosity: v })}`);
        }
        if (internal.length > 0) {
          lines.push('', `unused exports (referenced only inside their own file): ${internal.length}`);
          for (const s of internal.slice(0, args.limit)) {
            lines.push(`  ${formatSymbolLine(s, { verbosity: v })}`);
          }
        }
        return lines;
      };
      const fitted = fitLines(build, args.max_tokens);
      const lines = fitted.lines;

      // The count is what has to be sticky, not the caveat. It was the other way
      // round: page 2 arrived with no idea how many candidates there were, while
      // reprinting a warning that is byte-identical on every call — that one now
      // lives in the tool description and is paid once per session.
      const header =
        `unreferenced symbols: ${main.length}${main.length >= 2000 ? '+' : ''} candidate(s)` +
        ' — a review list, not a delete list';
      return text(pageFor('find_dead_code', args, lines.filter((l) => l !== ''), {
        sticky: fitted.note ? [header, fitted.note] : [header],
      }));
    },
  );

  server.registerTool(
    'hotspots',
    {
      title: 'Churn hotspots',
      description:
        'Risk-ranked files: git commit churn over a window multiplied by current size ' +
        '(score = commits × log2(lines)). High churn on large files marks refactor and review targets.',
      inputSchema: {
        since: z.string().default('90 days').describe('git --since window, e.g. "30 days", "6 months"'),
        path_prefix: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const prefix = args.path_prefix ? normalizeRel(ctx, args.path_prefix) : null;
      const notes: string[] = [];

      // prefer the cached history — one indexed query instead of a git subprocess.
      // Falls back to a live pass whenever the cache cannot answer, so behaviour
      // never regresses on a cold cache or an unparseable window.
      let result: { ok: true; churn: Map<string, FileChurn>; commits: number; shallow: boolean } | { ok: false; reason: string };
      const sinceTs = parseSince(args.since);
      const cached = ctx.store.historyStats();
      if (sinceTs !== null && cached.commits > 0) {
        const fromCache = ctx.store.churnFromCache(sinceTs, prefix ?? undefined);
        result = { ok: true, ...fromCache, shallow: false };
        if (cached.oldest !== null && sinceTs < cached.oldest) {
          notes.push(
            `note: cached history starts ${new Date(cached.oldest * 1000).toISOString().slice(0, 10)} — ` +
              `since="${args.since}" reaches further back (raise history.window in code-atlas.json)`,
          );
        }
      } else {
        result = await fileChurn(ctx.config.root, args.since);
      }
      if (!result.ok) return text(`hotspots unavailable: ${result.reason}`);
      if (result.commits === 0) return text(`no commits in the last ${args.since}`);

      const sizes = ctx.store.fileLineCounts();
      const rows: Array<{ path: string; commits: number; added: number; deleted: number; lines: number; score: number }> = [];
      for (const [path, c] of result.churn) {
        const lines = sizes.get(path);
        if (lines === undefined) continue; // not an indexed code file
        if (prefix && !path.startsWith(prefix)) continue;
        rows.push({ path, ...c, lines, score: c.commits * Math.log2(lines + 1) });
      }
      rows.sort((a, b) => b.score - a.score);

      const lines: string[] = [
        `hotspots over the last ${args.since} (${result.commits} commits scanned):`,
        ...notes,
      ];
      if (result.shallow) lines.push('note: shallow clone — history (and churn) is under-reported');
      if (rows.length === 0) {
        lines.push('no indexed files changed in the window');
        return text(lines.join('\n'));
      }
      // one labelled header instead of repeating the units on every row
      lines.push('path · commits · added/deleted · lines · score');
      const body = rows.slice(0, args.limit).map(
        (r) => `${r.path} ${r.commits} +${r.added}/-${r.deleted} ~${r.lines} ${r.score.toFixed(0)}`,
      );
      return text(pageFor('hotspots', args, body, { sticky: lines }));
    },
  );
}
