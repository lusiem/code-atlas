import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db/store.js';
import { Indexer } from '../src/indexer/indexer.js';
import { detectEntryPoints, manifestEntryPaths } from '../src/analysis/entrypoints.js';
import type { AppContext } from '../src/context.js';

function makeProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'atlas-entry-'));
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  return root;
}

async function contextFor(root: string): Promise<{ ctx: AppContext; close: () => void }> {
  const config = loadConfig(root);
  config.embeddings.enabled = false;
  config.lsp.enabled = false;
  config.watch = false;
  const store = new Store(':memory:');
  const indexer = new Indexer(config, store);
  await indexer.run();
  return { ctx: { config, store, indexer } as AppContext, close: () => store.close() };
}

describe('manifestEntryPaths', () => {
  it('walks package.json main, bin and nested exports', () => {
    const root = makeProject({
      'package.json': JSON.stringify({
        main: './lib/index.js',
        bin: { tool: 'bin/tool.js' },
        exports: { '.': { import: './lib/esm.js', require: './lib/cjs.js' } },
      }),
    });
    const paths = manifestEntryPaths(root);
    expect([...paths.keys()].sort()).toEqual(
      ['bin/tool.js', 'lib/cjs.js', 'lib/esm.js', 'lib/index.js'],
    );
    expect(paths.get('lib/index.js')).toContain('main');
    rmSync(root, { recursive: true, force: true });
  });

  it('reads pyproject console scripts as module paths', () => {
    const root = makeProject({
      'pyproject.toml': '[project.scripts]\nmycli = "pkg.cli:main"\n',
    });
    expect(manifestEntryPaths(root).has('pkg/cli.py')).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it('returns nothing for a project with no manifest', () => {
    const root = makeProject({ 'a.txt': 'x' });
    expect(manifestEntryPaths(root).size).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });
});

describe('detectEntryPoints', () => {
  it('finds a Go main straight from the index, with no file reads', async () => {
    const root = makeProject({
      'cmd/app/main.go': 'package main\n\nfunc main() {\n\tprintln("hi")\n}\n',
    });
    const { ctx, close } = await contextFor(root);
    const found = detectEntryPoints(ctx).find((e) => e.path === 'cmd/app/main.go');
    expect(found?.tier).toBe('main-symbol');
    expect(found?.confidence).toBe(0.9);
    expect(found?.symbolId).not.toBeNull();
    close();
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the highest-confidence tier when a path is found twice', async () => {
    // src/index.ts is both a manifest main and a conventional basename
    const root = makeProject({
      'package.json': JSON.stringify({ main: 'src/index.ts' }),
      'src/index.ts': 'export function go(): void {}\n',
    });
    const { ctx, close } = await contextFor(root);
    const hits = detectEntryPoints(ctx).filter((e) => e.path === 'src/index.ts');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.tier).toBe('manifest');
    close();
    rmSync(root, { recursive: true, force: true });
  });

  it('flags a manifest entry that is not in the index', async () => {
    const root = makeProject({
      'package.json': JSON.stringify({ main: 'dist/index.js' }),
      'src/index.ts': 'export function go(): void {}\n',
    });
    const { ctx, close } = await contextFor(root);
    const dist = detectEntryPoints(ctx).find((e) => e.path === 'dist/index.js');
    expect(dist?.reason).toContain('not indexed');
    close();
    rmSync(root, { recursive: true, force: true });
  });

  it('treats a deep index file as ordinary code, not an entry point', async () => {
    const root = makeProject({
      'src/util/parsers/index.ts': 'export function parse(): void {}\n',
    });
    const { ctx, close } = await contextFor(root);
    expect(detectEntryPoints(ctx).some((e) => e.path.includes('parsers/index.ts'))).toBe(false);
    close();
    rmSync(root, { recursive: true, force: true });
  });

  it('sorts by confidence so the most trustworthy entry leads', async () => {
    const root = makeProject({
      'package.json': JSON.stringify({ bin: { x: 'src/cli.ts' } }),
      'src/cli.ts': 'export function run(): void {}\n',
      'src/server.ts': 'export function serve(): void {}\n',
    });
    const { ctx, close } = await contextFor(root);
    const found = detectEntryPoints(ctx);
    expect(found[0]!.path).toBe('src/cli.ts');
    expect(found[0]!.confidence).toBeGreaterThan(found[found.length - 1]!.confidence);
    close();
    rmSync(root, { recursive: true, force: true });
  });
});
