import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db/store.js';
import { Indexer } from '../src/indexer/indexer.js';
import { createServer } from '../src/server.js';
import { estimateTokens } from '../src/tools/tokens.js';

let root: string;
let client: Client;
let store: Store;

function write(rel: string, body: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, body);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'atlas-repomap-'));

  write('package.json', JSON.stringify({
    name: 'demo',
    bin: { demo: 'src/cli.ts' },
    dependencies: { zod: '^3.23.0', 'left-pad': '^1.0.0' },
    devDependencies: { vitest: '^4.0.0' },
  }));

  // core: imported by two files, imports nothing local -> foundation
  write('src/core/model.ts', `
export class Model {
  id = 1;
  describe(): string { return 'model'; }
}
export function makeModel(): Model { return new Model(); }
`);
  write('src/api/handler.ts', `
import { z } from 'zod';
import { Model, makeModel } from '../core/model.js';
export function handle(): Model {
  z.string();
  return makeModel();
}
`);
  write('src/api/util.ts', `
import { Model } from '../core/model.js';
export function describeIt(m: Model): string { return m.describe(); }
`);
  write('src/cli.ts', `
import { handle } from './api/handler.js';
export function main(): void { handle(); }
`);
  write('src/gen/proto.pb.ts', `export const GENERATED = 1;\n`);
  write('src/orphan.ts', `export function neverUsedAnywhere(): number { return 42; }\n`);
  write('test/model.test.ts', `
import { makeModel } from '../src/core/model.js';
export function t(): void { makeModel(); }
`);

  const config = loadConfig(root);
  config.embeddings.enabled = false;
  config.lsp.enabled = false;
  config.watch = false;
  store = new Store(':memory:');
  const indexer = new Indexer(config, store);
  await indexer.run();

  const server = createServer({ config, store, indexer });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
});

afterAll(() => {
  store?.close();
  rmSync(root, { recursive: true, force: true });
});

async function callText(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  return (result.content as Array<{ type: string; text: string }>).map((c) => c.text).join('\n');
}

describe('repo_map', () => {
  it('returns all four sections by default', async () => {
    const out = await callText('repo_map');
    expect(out).toContain('--- entry points');
    expect(out).toContain('--- tree');
    expect(out).toContain('--- key symbols');
    expect(out).toContain('--- external dependencies');
  });

  it('names the manifest entry point with full confidence', async () => {
    const out = await callText('repo_map', { sections: ['entrypoints'] });
    expect(out).toContain('src/cli.ts');
    expect(out).toContain('[manifest 1.00]');
    expect(out).toContain('package.json bin');
  });

  it('labels directory roles and shows import fan', async () => {
    const out = await callText('repo_map', { sections: ['tree'], depth: 2 });
    expect(out).toMatch(/src\/core\/.*\bin\s+2\b/); // imported by api and test
    expect(out).toMatch(/test\/.*\btest\b/);
    expect(out).toMatch(/src\/gen\/.*generated/);
  });

  it('identifies foundation directories', async () => {
    const out = await callText('repo_map', { sections: ['tree'] });
    expect(out).toContain('foundation (imported, imports nothing local)');
    expect(out).toContain('src/core');
  });

  it('ranks a widely-used symbol above an unreferenced one', async () => {
    const out = await callText('repo_map', { sections: ['key'] });
    const model = out.indexOf('makeModel');
    const orphan = out.indexOf('neverUsedAnywhere');
    expect(model).toBeGreaterThanOrEqual(0);
    // the orphan either ranks below, or does not make the list at all
    expect(orphan === -1 || model < orphan).toBe(true);
  });

  it('prints the reason behind every ranked symbol', async () => {
    const out = await callText('repo_map', { sections: ['key'] });
    expect(out).toMatch(/called from \d+ file|file imported by \d+|exported/);
  });

  it('inventories third-party deps and flags unused declarations', async () => {
    const out = await callText('repo_map', { sections: ['deps'] });
    expect(out).toContain('zod');
    expect(out).toContain('[dependencies ^3.23.0]');
    expect(out).toContain('declared but never imported in indexed code');
    expect(out).toContain('left-pad');
  });

  it('excludes generated directories from the key-symbol ranking', async () => {
    const out = await callText('repo_map', { sections: ['key'] });
    expect(out).not.toContain('GENERATED');
  });

  it('zooms with path_prefix', async () => {
    const out = await callText('repo_map', { path_prefix: 'src/core', sections: ['tree', 'key'] });
    expect(out).toContain('src/core');
    expect(out).not.toContain('test/model.test.ts');
  });

  it('stays inside a tight budget and offers a cursor', async () => {
    const out = await callText('repo_map', { max_tokens: 400 });
    expect(estimateTokens(out)).toBeLessThanOrEqual(440); // header is always kept
    expect(out).toContain('repo_map'); // sticky header survives
    expect(out).toContain('continue: cursor="');
  });

  it('is deterministic across calls', async () => {
    const a = await callText('repo_map');
    const b = await callText('repo_map');
    expect(a).toBe(b);
  });

  it('explains an unknown path_prefix instead of returning nothing', async () => {
    const out = await callText('repo_map', { path_prefix: 'does/not/exist' });
    expect(out).toContain('nothing indexed under');
  });
});

describe('project_overview routes onward', () => {
  it('adds layout, entry points and dependency counts', async () => {
    const out = await callText('project_overview');
    expect(out).toContain('layout:');
    expect(out).toContain('entry points:');
    expect(out).toContain('external packages:');
    expect(out).toContain('next: repo_map');
  });
});

describe('get_dependencies names what is imported', () => {
  it('shows the bound names alongside the resolved target', async () => {
    const out = await callText('get_dependencies', { path: 'src/api/handler.ts' });
    expect(out).toContain('src/core/model.ts');
    expect(out).toMatch(/\{[^}]*Model[^}]*\}/);
  });
});
