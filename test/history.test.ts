import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db/store.js';
import { Indexer } from '../src/indexer/indexer.js';
import { createServer } from '../src/server.js';
import { readHistory, renameSides } from '../src/git/churn.js';
import { importHistory, parseSince, resetHeadMemo } from '../src/git/history.js';

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const GIT = hasGit();

function newRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'atlas-hist-'));
  const g = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
  g('init');
  g('config', 'user.email', 'test@example.com');
  g('config', 'user.name', 'Test Author');
  g('config', 'commit.gpgsign', 'false');
  return root;
}

function commit(root: string, files: Record<string, string>, message: string): void {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  execFileSync('git', ['-C', root, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'commit', '-m', message], { stdio: 'ignore' });
}

describe('parseSince', () => {
  it('parses relative windows', () => {
    const now = Math.floor(Date.now() / 1000);
    expect(parseSince('90 days')!).toBeLessThan(now);
    expect(now - parseSince('90 days')!).toBeCloseTo(90 * 86400, -3);
    expect(now - parseSince('6 months')!).toBeGreaterThan(now - parseSince('1 month')!);
  });

  it('parses absolute dates', () => {
    expect(parseSince('2024-01-01')).toBe(Math.floor(Date.parse('2024-01-01') / 1000));
  });

  it('returns null for nonsense so the caller can fall back', () => {
    expect(parseSince('whenever')).toBeNull();
  });
});

describe('renameSides', () => {
  it('splits a braced rename', () => {
    expect(renameSides('src/{old => new}/f.ts')).toEqual({ from: 'src/old/f.ts', to: 'src/new/f.ts' });
  });
  it('splits a plain rename', () => {
    expect(renameSides('a.ts => b.ts')).toEqual({ from: 'a.ts', to: 'b.ts' });
  });
  it('returns null for an ordinary path', () => {
    expect(renameSides('src/a.ts')).toBeNull();
  });
});

describe.skipIf(!GIT)('readHistory', () => {
  let root: string;
  beforeAll(() => {
    root = newRepo();
    commit(root, { 'a.ts': 'export const a = 1;\n' }, 'subject with a\ttab and 0123456789abcdef0123456789abcdef01234567');
    commit(root, { 'b.ts': 'export const b = 2;\n' }, 'second');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('returns per-commit file sets with author, date and subject', async () => {
    const res = await readHistory(root);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.commits).toHaveLength(2);
    expect(res.commits[0]!.author).toBe('Test Author');
    expect(res.commits[0]!.subject).toBe('second');
    expect(res.commits[0]!.files.map((f) => f.path)).toEqual(['b.ts']);
    expect(res.commits[0]!.ts).toBeGreaterThan(0);
  });

  it('survives a subject containing a tab and a 40-hex string', async () => {
    // the old parser detected commits with /^[0-9a-f]{40}$/ on a line, which a
    // numstat path or a subject like this could impersonate
    const res = await readHistory(root);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const first = res.commits.find((c) => c.subject.includes('0123456789abcdef'));
    expect(first).toBeDefined();
    expect(first!.files.map((f) => f.path)).toEqual(['a.ts']);
  });

  it('fails soft outside a repository', async () => {
    const notRepo = mkdtempSync(join(tmpdir(), 'atlas-norepo-'));
    const res = await readHistory(notRepo);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBeTruthy();
    rmSync(notRepo, { recursive: true, force: true });
  });
});

describe.skipIf(!GIT)('importHistory', () => {
  it('imports, no-ops at the same HEAD, and deltas on a new commit', async () => {
    const root = newRepo();
    commit(root, { 'a.ts': '1\n' }, 'one');
    const store = new Store(':memory:');
    const opts = { window: '12 months', maxCommits: 100 };

    resetHeadMemo();
    const first = await importHistory(store, root, opts);
    expect(first.mode).toBe('full');
    expect(store.historyStats().commits).toBe(1);

    resetHeadMemo();
    const again = await importHistory(store, root, opts);
    expect(again.mode).toBe('delta'); // same HEAD, nothing re-read

    commit(root, { 'b.ts': '2\n' }, 'two');
    resetHeadMemo();
    const delta = await importHistory(store, root, opts);
    expect(delta.mode).toBe('delta');
    expect(store.historyStats().commits).toBe(2);

    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('wipes and reimports when history is rewritten', async () => {
    const root = newRepo();
    commit(root, { 'a.ts': '1\n' }, 'one');
    commit(root, { 'b.ts': '2\n' }, 'two');
    const store = new Store(':memory:');
    const opts = { window: '12 months', maxCommits: 100 };

    resetHeadMemo();
    await importHistory(store, root, opts);
    expect(store.historyStats().commits).toBe(2);

    // rewind: the cached head is no longer an ancestor of HEAD
    execFileSync('git', ['-C', root, 'reset', '--hard', 'HEAD~1'], { stdio: 'ignore' });
    resetHeadMemo();
    const after = await importHistory(store, root, opts);
    expect(after.mode).toBe('full');
    expect(store.historyStats().commits).toBe(1);

    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a non-repository as skipped rather than throwing', async () => {
    const notRepo = mkdtempSync(join(tmpdir(), 'atlas-norepo2-'));
    const store = new Store(':memory:');
    resetHeadMemo();
    const res = await importHistory(store, notRepo, { window: '12 months', maxCommits: 10 });
    expect(res.mode).toBe('skipped');
    expect(res.reason).toContain('not a git repository');
    store.close();
    rmSync(notRepo, { recursive: true, force: true });
  });
});

describe.skipIf(!GIT)('change_coupling and symbol_history end-to-end', () => {
  let root: string;
  let client: Client;
  let store: Store;

  beforeAll(async () => {
    root = newRepo();
    // a.ts and b.ts move together in 3 commits; a.ts moves alone once
    commit(root, {
      'a.ts': 'export function alpha(): number {\n  return 1;\n}\n',
      'b.ts': 'export const beta = 1;\n',
      'docs.md': '# notes\n',
    }, 'c1: alpha and beta');
    commit(root, {
      'a.ts': 'export function alpha(): number {\n  return 2;\n}\n',
      'b.ts': 'export const beta = 2;\n',
    }, 'c2: bump both');
    commit(root, {
      'a.ts': 'export function alpha(): number {\n  return 3;\n}\n',
      'b.ts': 'export const beta = 3;\n',
    }, 'c3: bump both again');
    commit(root, { 'a.ts': 'export function alpha(): number {\n  return 4;\n}\n' }, 'c4: alpha only');
    // a mega-commit touching both plus 60 unrelated files
    const mega: Record<string, string> = {
      'a.ts': 'export function alpha(): number {\n  return 5;\n}\n',
      'b.ts': 'export const beta = 5;\n',
    };
    for (let i = 0; i < 60; i++) mega[`filler/f${i}.ts`] = `export const f${i} = ${i};\n`;
    commit(root, mega, 'c5: giant refactor');

    const config = loadConfig(root);
    config.embeddings.enabled = false;
    config.lsp.enabled = false;
    config.watch = false;
    store = new Store(':memory:');
    const indexer = new Indexer(config, store);
    await indexer.run();
    resetHeadMemo();
    await importHistory(store, root, { window: '12 months', maxCommits: 500 });

    const server = createServer({ config, store, indexer });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
  });

  afterAll(() => {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const callText = async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const r = await client.callTool({ name, arguments: args });
    return (r.content as Array<{ text: string }>).map((c) => c.text).join('\n');
  };

  it('reports directional confidence and excludes the mega-commit', async () => {
    const out = await callText('change_coupling', { path: 'a.ts', min_support: 3 });
    expect(out).toContain('change coupling for a.ts');
    expect(out).toContain('1 commits over 50 files excluded as refactors');
    // a.ts has 4 counted commits, 3 of them shared with b.ts
    expect(out).toMatch(/b\.ts 3 75% 100%/);
  });

  it('keeps the column header on every page, not just the first', async () => {
    // it used to be body[0], so a continuation arrived as four unlabelled
    // numeric columns; sticky lines are what survive pagination
    const first = await callText('change_coupling', { path: 'a.ts', min_support: 1, max_tokens: 220 });
    expect(first).toContain('file · together · →other · →this · import edge');
    const cursor = /continue: cursor="([^"]+)"/.exec(first)?.[1];
    if (cursor) {
      const next = await callText('change_coupling', { path: 'a.ts', min_support: 1, max_tokens: 220, cursor });
      expect(next).toContain('file · together · →other · →this · import edge');
    }
  });

  it('flags a coupled file with no import edge', async () => {
    const out = await callText('change_coupling', { path: 'a.ts', min_support: 1 });
    expect(out).toContain('none ←');
    expect(out).toContain('no import edge in either direction');
  });

  it('explains a too-high min_support instead of returning nothing', async () => {
    const out = await callText('change_coupling', { path: 'a.ts', min_support: 40 });
    expect(out).toMatch(/only \d+ commit|nothing co-changed/);
  });

  it('explains an unknown path', async () => {
    const out = await callText('change_coupling', { path: 'nope.ts' });
    expect(out).toContain('no commits touching nope.ts');
  });

  it('symbol_history lists commits with author and subject', async () => {
    const out = await callText('symbol_history', { name: 'alpha' });
    expect(out).toContain('history of function alpha');
    expect(out).toContain('Test Author');
    expect(out).toMatch(/c[1-5]:/);
    expect(out).toMatch(/\d+ commit\(s\) shown, \d+ author\(s\)/);
  });

  it('symbol_history reports an untracked file honestly', async () => {
    writeFileSync(join(root, 'fresh.ts'), 'export function untracked(): void {}\n');
    const config = loadConfig(root);
    config.embeddings.enabled = false;
    config.lsp.enabled = false;
    config.watch = false;
    const s2 = new Store(':memory:');
    const ix = new Indexer(config, s2);
    await ix.run();
    const srv = createServer({ config, store: s2, indexer: ix });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const c2 = new Client({ name: 't2', version: '0.0.0' });
    await Promise.all([srv.connect(st), c2.connect(ct)]);
    const r = await c2.callTool({ name: 'symbol_history', arguments: { name: 'untracked' } });
    const out = (r.content as Array<{ text: string }>).map((x) => x.text).join('\n');
    expect(out).toContain('not tracked by git');
    await c2.close();
    s2.close();
  });

  it('index_status shows the history cache', async () => {
    const out = await callText('index_status');
    expect(out).toMatch(/history: \d+ commits cached/);
  });

  it('hotspots answers from the cache', async () => {
    const out = await callText('hotspots', { since: '12 months' });
    expect(out).toContain('hotspots over the last 12 months');
    expect(out).toContain('a.ts');
  });
});
