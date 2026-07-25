import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './diff.js';

export interface FileChurn {
  commits: number;
  added: number;
  deleted: number;
}

export type ChurnResult =
  | { ok: true; churn: Map<string, FileChurn>; commits: number; shallow: boolean }
  | { ok: false; reason: string };

export interface CommitRecord {
  /** Full 40-hex sha; rendered as 8 everywhere user-facing. */
  sha: string;
  /** Author date, unix seconds. */
  ts: number;
  author: string;
  subject: string;
  /** Rename-resolved new-side paths. `added`/`deleted` are -1 for binary files. */
  files: Array<{ path: string; added: number; deleted: number }>;
}

export type HistoryResult =
  | { ok: true; commits: CommitRecord[]; shallow: boolean; hitCap: boolean }
  | { ok: false; reason: string };

const MAX_COMMITS = 1000;

/** Rename numstat paths come as `a/{old => new}/c` or `old => new`; keep the new side. */
export function renamedPath(path: string): string {
  const braced = /\{([^{}]*) => ([^{}]*)\}/;
  if (braced.test(path)) {
    return path.replace(braced, (_, _old: string, next: string) => next).replace(/\/\//g, '/');
  }
  const arrow = / => /;
  return arrow.test(path) ? path.split(' => ')[1]! : path;
}

/** Both sides of a rename, for reporting that history splits at the old path. */
export function renameSides(path: string): { from: string; to: string } | null {
  const braced = /\{([^{}]*) => ([^{}]*)\}/.exec(path);
  if (braced) {
    return {
      from: path.replace(braced[0], braced[1]!).replace(/\/\//g, '/'),
      to: path.replace(braced[0], braced[2]!).replace(/\/\//g, '/'),
    };
  }
  if (/ => /.test(path)) {
    const [from, to] = path.split(' => ');
    return { from: from!, to: to! };
  }
  return null;
}

/**
 * Control-character record/field markers rather than a 40-hex line test: a numstat
 * path can itself be 40 hex characters, and a line test would count it as a commit.
 *
 * Git emits the bytes from its own `%xNN` escapes, so the argv string stays pure
 * ASCII — Node's execFile rejects an argument containing a NUL byte outright.
 */
const REC_FMT = '%x1e';
const SEP_FMT = '%x1f';
const REC = '\x1e';
const SEP = '\x1f';

/**
 * Full commit records over a window, in one `git log --numstat` pass. Fail-soft.
 *
 * This is the shape the data actually has; `fileChurn` collapses it. Keeping the
 * per-commit file sets is what makes co-change analysis possible at all.
 */
export async function readHistory(
  root: string,
  opts?: { since?: string; maxCommits?: number; range?: string },
): Promise<HistoryResult> {
  const maxCommits = opts?.maxCommits ?? MAX_COMMITS;
  const args = [
    'log',
    `--max-count=${maxCommits}`,
    '--numstat',
    `--format=${REC_FMT}%H${SEP_FMT}%at${SEP_FMT}%an${SEP_FMT}%s`,
  ];
  if (opts?.since) args.push(`--since=${opts.since} ago`);
  if (opts?.range) args.push(opts.range);
  args.push('--', '.');

  const res = await git(root, args);
  if (!res.ok) return { ok: false, reason: res.reason };

  const commits: CommitRecord[] = [];
  let current: CommitRecord | null = null;
  for (const line of res.out.split('\n')) {
    if (line.startsWith(REC)) {
      const [sha, ts, author, ...rest] = line.slice(1).split(SEP);
      current = {
        sha: sha ?? '',
        ts: Number(ts ?? 0),
        author: author ?? '',
        subject: rest.join(SEP),
        files: [],
      };
      commits.push(current);
      continue;
    }
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m || !current) continue;
    current.files.push({
      path: renamedPath(m[3]!),
      added: m[1] === '-' ? -1 : Number(m[1]),
      deleted: m[2] === '-' ? -1 : Number(m[2]),
    });
  }
  return {
    ok: true,
    commits,
    shallow: existsSync(join(root, '.git', 'shallow')),
    hitCap: commits.length >= maxCommits,
  };
}

/** Per-file commit/line churn — the collapsed view `hotspots` wants. */
export async function fileChurn(root: string, since = '90 days'): Promise<ChurnResult> {
  const res = await readHistory(root, { since });
  if (!res.ok) return { ok: false, reason: res.reason };

  const churn = new Map<string, FileChurn>();
  for (const commit of res.commits) {
    for (const f of commit.files) {
      const entry = churn.get(f.path) ?? { commits: 0, added: 0, deleted: 0 };
      entry.commits++;
      if (f.added >= 0) entry.added += f.added;
      if (f.deleted >= 0) entry.deleted += f.deleted;
      churn.set(f.path, entry);
    }
  }
  return { ok: true, churn, commits: res.commits.length, shallow: res.shallow };
}
