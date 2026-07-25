import type { Store } from '../db/store.js';
import { readHistory } from './churn.js';
import { git } from './diff.js';

/**
 * Git history cache. Coupling analysis wants a ~12-month window, which is 0.5-3 s of
 * `git log` and grows with history — recomputing that per call would break the
 * "nothing slow on a tool-call path" rule precisely when the repo is big enough for
 * the answer to matter. Commits are immutable, so caching them is safe; the only
 * hazard is a rewritten history, which the ancestry check below catches.
 */

export interface HistoryStats {
  commits: number;
  files: number;
  mode: 'full' | 'delta' | 'skipped';
  reason?: string;
}

const HEAD_MEMO_MS = 5000;
let headMemo: { root: string; sha: string | null; at: number } | null = null;

/** Current HEAD, memoised briefly so several tools in one turn cost one subprocess. */
export async function headSha(root: string): Promise<string | null> {
  const now = Date.now();
  if (headMemo && headMemo.root === root && now - headMemo.at < HEAD_MEMO_MS) return headMemo.sha;
  const res = await git(root, ['rev-parse', 'HEAD'], { timeoutMs: 5000 });
  const sha = res.ok ? res.out.trim() : null;
  headMemo = { root, sha, at: now };
  return sha;
}

/** Test seam: forget the memoised HEAD. */
export function resetHeadMemo(): void {
  headMemo = null;
}

const RELATIVE = /^(\d+)\s*(day|week|month|year)s?$/i;
const UNIT_SECONDS: Record<string, number> = {
  day: 86_400,
  week: 604_800,
  month: 2_629_800, // average Gregorian month
  year: 31_557_600,
};

/** "90 days" | "6 months" | "2024-01-01" -> unix seconds. Null when unparseable. */
export function parseSince(s: string): number | null {
  const rel = RELATIVE.exec(s.trim());
  if (rel) return Math.floor(Date.now() / 1000) - Number(rel[1]) * UNIT_SECONDS[rel[2]!.toLowerCase()]!;
  const abs = Date.parse(s);
  return Number.isNaN(abs) ? null : Math.floor(abs / 1000);
}

/**
 * Fill or refresh the commit cache. Never throws — a missing git binary, a non-repo
 * directory or a shallow clone all resolve to a `skipped` result with a reason.
 */
export async function importHistory(
  store: Store,
  root: string,
  opts: { window: string; maxCommits: number },
): Promise<HistoryStats> {
  const head = await headSha(root);
  if (!head) return { commits: 0, files: 0, mode: 'skipped', reason: 'not a git repository (or git not on PATH)' };

  const cachedHead = store.getMeta('git_head');
  const cachedWindow = store.getMeta('git_history_window');
  if (cachedHead === head && cachedWindow === opts.window) {
    const stats = store.historyStats();
    return { commits: stats.commits, files: 0, mode: 'delta' };
  }

  // A cached head that is no longer an ancestor of HEAD means the branch was
  // rebased, force-pushed or switched — the cache describes commits that may no
  // longer exist, so it has to go.
  let range: string | undefined;
  if (cachedHead && cachedWindow === opts.window) {
    const ancestor = await git(root, ['merge-base', '--is-ancestor', cachedHead, head], { timeoutMs: 5000 });
    if (ancestor.ok) range = `${cachedHead}..${head}`;
    else store.clearHistory();
  } else if (cachedHead) {
    store.clearHistory(); // window changed: the cached span no longer matches
  }

  const res = await readHistory(root, {
    ...(range ? { range } : { since: opts.window }),
    maxCommits: opts.maxCommits,
  });
  if (!res.ok) return { commits: 0, files: 0, mode: 'skipped', reason: res.reason };

  store.writeCommits(res.commits);
  store.setMeta('git_head', head);
  store.setMeta('git_history_window', opts.window);
  store.setMeta('git_history_at', String(Date.now()));

  return {
    commits: res.commits.length,
    files: res.commits.reduce((n, c) => n + c.files.length, 0),
    mode: range ? 'delta' : 'full',
  };
}

/**
 * Whether the cache still describes HEAD. History tools answer from the cache
 * immediately either way and say so — a fast slightly-stale answer beats blocking a
 * tool call on a git subprocess.
 */
export async function historyIsCurrent(store: Store, root: string): Promise<boolean> {
  const head = await headSha(root);
  return head !== null && store.getMeta('git_head') === head;
}
