import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { git } from '../git/diff.js';
import { historyIsCurrent, importHistory, parseSince } from '../git/history.js';
import { normalizeRel, text } from './format.js';
import { findSymbol, symbolArgs } from './graph.js';
import { cursorArg, maxTokensArg, pageFor } from './tokens.js';

/**
 * A commit touching more than this many files says nothing about coupling: a
 * release bump, a formatting sweep or a squash merge would otherwise couple every
 * file to every other. Hard-skipped rather than inversely weighted, because
 * weighting turns `support` into an uninterpretable fraction and the whole value of
 * this tool is that "21 commits touched both" can be trusted at face value.
 */
const MAX_COUPLING_FILES = 50;

/** `git log -L` is expensive on a deep history; a hard cap keeps it off the timeout. */
const SYMBOL_HISTORY_TIMEOUT_MS = 10_000;

function shortSha(sha: string): string {
  return sha.slice(0, 8);
}

function isoDay(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

async function ensureHistory(ctx: AppContext): Promise<{ ok: true; note: string | null } | { ok: false; reason: string }> {
  const { store, config } = ctx;
  const cfg = config.history;
  if (!cfg.enabled) return { ok: false, reason: 'history is disabled in code-atlas.json' };

  const stats = store.historyStats();
  if (stats.commits === 0) {
    // cold cache: import inline this once, bounded by maxCommits
    const res = await importHistory(store, config.root, { window: cfg.window, maxCommits: cfg.maxCommits });
    if (res.mode === 'skipped') return { ok: false, reason: res.reason ?? 'history unavailable' };
    return { ok: true, note: null };
  }
  if (!(await historyIsCurrent(store, config.root))) {
    // answer now from cache, refresh behind the caller's back
    void importHistory(store, config.root, { window: cfg.window, maxCommits: cfg.maxCommits });
    return { ok: true, note: 'note: history cache is behind HEAD (refreshing in the background) — recent commits may be missing' };
  }
  return { ok: true, note: null };
}

export function registerHistoryTools(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    'change_coupling',
    {
      title: 'Change coupling',
      description:
        'Which files historically change together with this one? Directional: "when I touch A, B changes ' +
        '45% of the time" and the reverse, because the asymmetry is the signal. Flags coupled files with ' +
        'NO import edge — config, fixtures, generated code and string-keyed lookups the structural graph ' +
        'cannot see. Co-change is correlation, not causation; commits touching more than 50 files are ' +
        'excluded as refactors.',
      inputSchema: {
        path: z.string().describe('file whose historical co-changes you want (workspace-relative)'),
        since: z.string().default('12 months').describe('window, e.g. "90 days", "6 months", "2024-01-01"'),
        min_support: z.number().int().min(1).max(50).default(3)
          .describe('minimum commits touching both files'),
        limit: z.number().int().min(1).max(100).default(15),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const ready = await ensureHistory(ctx);
      if (!ready.ok) return text(`change coupling unavailable: ${ready.reason}`);

      const rel = normalizeRel(ctx, args.path);
      const sinceTs = parseSince(args.since);
      if (sinceTs === null) return text(`could not parse since="${args.since}" — try "90 days", "6 months", or a date`);

      const { store } = ctx;
      const shas = store.commitsTouching(rel, sinceTs);
      if (shas.length === 0) {
        const stats = store.historyStats();
        return text(
          `no commits touching ${rel} in the last ${args.since} ` +
            `(${stats.commits} commits cached) — the file may be new, or renamed (history lives under the old path)`,
        );
      }
      if (shas.length < args.min_support) {
        return text(
          `${rel} has only ${shas.length} commit(s) in the last ${args.since} — widen since= or lower min_support (currently ${args.min_support})`,
        );
      }

      const byCommit = store.filesInCommits(shas);
      let excluded = 0;
      const together = new Map<string, number>();
      for (const { paths, nFiles } of byCommit.values()) {
        if (nFiles > MAX_COUPLING_FILES) {
          excluded++;
          continue;
        }
        for (const p of paths) {
          if (p === rel) continue;
          together.set(p, (together.get(p) ?? 0) + 1);
        }
      }
      const ownCommits = shas.length - excluded;
      if (ownCommits === 0) {
        return text(
          `every commit touching ${rel} in the last ${args.since} was a >${MAX_COUPLING_FILES}-file change ` +
            `(${excluded} excluded as refactors) — no coupling signal`,
        );
      }

      // resolve import edges once, to mark what the structural graph misses
      const file = store.getFileByPath(rel);
      const linked = new Set<string>();
      if (file) {
        for (const d of store.dependenciesOf(file.id)) if (d.resolvedPath) linked.add(d.resolvedPath);
        for (const d of store.dependentsOf(file.id)) linked.add(d.path);
      }

      const rows = [...together.entries()]
        .filter(([, n]) => n >= args.min_support)
        .map(([path, n]) => {
          // same mega-commit exclusion as the forward denominator, or the two
          // directions would be ratios against different populations
          const otherTotal = store.commitsTouching(path, sinceTs, MAX_COUPLING_FILES).length;
          return {
            path,
            n,
            forward: n / ownCommits,
            back: otherTotal > 0 ? n / otherTotal : 0,
            linked: linked.has(path),
          };
        })
        .sort((a, b) => b.n - a.n || b.forward - a.forward || (a.path < b.path ? -1 : 1))
        .slice(0, args.limit);

      const header = [
        `change coupling for ${rel}`,
        `${ownCommits} commits touched it in the last ${args.since}` +
          (excluded > 0 ? ` (${excluded} commits over ${MAX_COUPLING_FILES} files excluded as refactors)` : ''),
      ];
      if (ready.note) header.push(ready.note);

      if (rows.length === 0) {
        return text(
          [...header, '', `nothing co-changed with it in at least ${args.min_support} commits — lower min_support or widen since=`].join('\n'),
        );
      }

      const width = Math.min(52, Math.max(...rows.map((r) => r.path.length)) + 1);
      const body = [
        `${'file'.padEnd(width)} together   →other   →this   import edge`,
        ...rows.map(
          (r) =>
            `${r.path.padEnd(width)} ${String(r.n).padStart(8)}  ${`${Math.round(r.forward * 100)}%`.padStart(6)}  ${`${Math.round(r.back * 100)}%`.padStart(6)}   ${r.linked ? 'yes' : 'none ←'}`,
        ),
      ];
      if (rows.some((r) => !r.linked)) {
        body.push('← no import edge in either direction: the structural graph cannot see this coupling');
      }
      body.push(
        `(support >= ${args.min_support} commits; co-change is correlation — release and formatting commits couple unrelated files)`,
      );
      return text(pageFor('change_coupling', args, body, { sticky: header }));
    },
  );

  server.registerTool(
    'symbol_history',
    {
      title: 'Symbol history',
      description:
        'How did this symbol get this way? Line-range git history (git log -L) for the symbol\'s span: ' +
        'commit, date, author and subject, following the code as it moves within its file. Answers "why is ' +
        'this here" and "who do I ask" without reading the diff.',
      inputSchema: {
        ...symbolArgs,
        max_commits: z.number().int().min(1).max(30).default(8),
        ...maxTokensArg,
        ...cursorArg,
      },
    },
    async (args) => {
      const found = findSymbol(ctx, args);
      if (!found.ok) return text(found.message);
      const sym = found.sym;
      const root = ctx.config.root;

      const tracked = await git(root, ['ls-files', '--error-unmatch', sym.path], { timeoutMs: 5000 });
      if (!tracked.ok) {
        return text(
          `${sym.path} is not tracked by git (new file, or not a repository) — no history yet; ` +
            `the definition is still available via get_symbol_info`,
        );
      }

      const fmt = '--format=%H%x1f%at%x1f%an%x1f%s';
      let usedFallback = false;
      let res = await git(
        root,
        ['log', `--max-count=${args.max_commits}`, '--no-patch', fmt, `-L${sym.startLine},${sym.endLine}:${sym.path}`],
        { timeoutMs: SYMBOL_HISTORY_TIMEOUT_MS },
      );
      if (!res.ok) {
        // deep history or a path git cannot follow: fall back to file-level and say so
        usedFallback = true;
        res = await git(root, ['log', `--max-count=${args.max_commits}`, fmt, '--', sym.path], {
          timeoutMs: SYMBOL_HISTORY_TIMEOUT_MS,
        });
        if (!res.ok) return text(`symbol history unavailable: ${res.reason}`);
      }

      const rows: Array<{ sha: string; ts: number; author: string; subject: string }> = [];
      for (const line of res.out.split('\n')) {
        const parts = line.split('\x1f');
        if (parts.length < 4 || !/^[0-9a-f]{40}$/.test(parts[0]!)) continue;
        rows.push({ sha: parts[0]!, ts: Number(parts[1]), author: parts[2]!, subject: parts.slice(3).join('\x1f') });
      }
      if (rows.length === 0) {
        return text(`no commits found for ${sym.path}:${sym.startLine}-${sym.endLine} (shallow clone?)`);
      }

      const header = [
        `history of ${sym.kind} ${sym.qualifiedName} (${sym.path}:${sym.startLine}-${sym.endLine}) #${sym.id}`,
        usedFallback
          ? 'note: line-range history unavailable here — showing file-level commits, which include changes elsewhere in the file'
          : `git log -L ${sym.startLine},${sym.endLine} — follows the code as it moves within the file`,
      ];
      // line ranges come from the index but -L resolves against HEAD
      const file = ctx.store.getFileByPath(sym.path);
      if (file && ctx.indexer.progress.state === 'indexing') {
        header.push('warning: the index is still building — the line range may not match HEAD');
      }

      const authorWidth = Math.min(20, Math.max(...rows.map((r) => r.author.length)));
      const body = rows.map(
        (r) => `${shortSha(r.sha)}  ${isoDay(r.ts)}  ${r.author.slice(0, authorWidth).padEnd(authorWidth)}  ${r.subject}`,
      );
      const authors = new Set(rows.map((r) => r.author)).size;
      body.push(
        `${rows.length} commit(s) shown, ${authors} author(s), ${isoDay(Math.min(...rows.map((r) => r.ts)))} to ${isoDay(Math.max(...rows.map((r) => r.ts)))}` +
          (rows.length >= args.max_commits ? ' — raise max_commits for older ones' : ''),
      );
      return text(pageFor('symbol_history', args, body, { sticky: header }));
    },
  );
}
