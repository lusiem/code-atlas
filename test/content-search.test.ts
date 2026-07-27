import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db/store.js';
import { Indexer } from '../src/indexer/indexer.js';
import { createServer } from '../src/server.js';

let root: string;
let client: Client;
let store: Store;

async function callText(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  return (result.content as Array<{ text: string }>).map((c) => c.text).join('\n');
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'atlas-content-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'config'), { recursive: true });

  writeFileSync(
    join(root, 'src', 'client.ts'),
    'export const MAX_RETRIES = 5;\n' +
      'export function fetchWithRetry(): void {\n' +
      '  for (let i = 0; i < MAX_RETRIES; i++) attempt();\n' +
      '  // TODO: honour DATABASE_URL from the environment\n' +
      '}\n' +
      'function attempt(): void {}\n',
  );
  // a non-code file: invisible to every other tool in the server
  writeFileSync(join(root, 'config', 'retry.yaml'), 'service:\n  max_retries: 5\n  url: postgres://x\n');
  writeFileSync(join(root, 'package.json'), '{\n  "name": "fixture",\n  "scripts": {\n    "build": "tsc"\n  }\n}\n');
  writeFileSync(join(root, 'README.md'), '# Fixture\n\nSet `DATABASE_URL` before running.\n');
  // must never be indexed for content, however large the repo gets
  writeFileSync(join(root, 'package-lock.json'), `{"lockfileVersion":3,"MAX_RETRIES":"decoy"}\n`);
  // enough matching lines that a small budget has to cut somewhere
  writeFileSync(
    join(root, 'src', 'bulk.ts'),
    Array.from({ length: 80 }, (_, i) => `export const paginateMe${i} = 'paginate_me marker ${i}';`).join('\n'),
  );

  const config = loadConfig(root);
  config.embeddings.enabled = false;
  config.lsp.enabled = false;
  config.watch = false;
  store = new Store(':memory:');
  const indexer = new Indexer(config, store);
  await indexer.run();

  const server = createServer({ config, store, indexer });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'content-test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
});

afterAll(() => {
  store?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('search_content', () => {
  it('finds a literal across code and non-code files alike', async () => {
    const out = await callText('search_content', { query: 'DATABASE_URL' });
    expect(out).toContain('src/client.ts');
    expect(out).toContain('README.md'); // no other tool indexes this
    expect(out).toContain('verified on disk');
  });

  it('answers the question no other tool can: where a config key lives', async () => {
    const out = await callText('search_content', { query: 'max_retries' });
    expect(out).toContain('config/retry.yaml');
    expect(out).toMatch(/\d+: max_retries: 5/); // hit text is left-trimmed
  });

  it('groups hits under one path rather than repeating it per line', async () => {
    const out = await callText('search_content', { query: 'MAX_RETRIES' });
    const header = out.split('\n').filter((l) => l.startsWith('src/client.ts'));
    expect(header).toHaveLength(1);
    expect(header[0]).toMatch(/^src\/client\.ts \(2\)$/); // path once, with its count
  });

  it('never indexes lock files, whatever they contain', async () => {
    const out = await callText('search_content', { query: 'decoy' });
    expect(out).not.toContain('package-lock.json');
  });

  it('falls back to a prefix match on an unfinished word', async () => {
    const out = await callText('search_content', { query: 'DATABASE_UR' });
    expect(out).toContain('src/client.ts');
    expect(out).toContain('prefix match');
  });

  it('finds a fragment inside a longer identifier, and says how', async () => {
    // the word index cannot match an infix, so this has to fall through to disk
    const out = await callText('search_content', { query: 'RETRIES', case_sensitive: true });
    expect(out).toContain('src/client.ts');
    expect(out).toContain('looked inside longer words');
  });

  it('supports regex, and says the index could not help', async () => {
    const out = await callText('search_content', { query: 'MAX_[A-Z]+ = \\d', regex: true });
    expect(out).toContain('src/client.ts');
    expect(out).toContain('regex patterns cannot use the word index');
  });

  it('rejects a runaway pattern instead of hanging', async () => {
    const out = await callText('search_content', { query: 'a'.repeat(250), regex: true });
    expect(out).toContain('pattern too long');
  });

  it('reports an invalid regex as an answer, not a crash', async () => {
    const out = await callText('search_content', { query: '([unclosed', regex: true });
    expect(out).toContain('invalid regex');
  });

  it('honours case_sensitive', async () => {
    expect(await callText('search_content', { query: 'max_retries', case_sensitive: true }))
      .not.toContain('src/client.ts'); // only the yaml has it lowercase
    expect(await callText('search_content', { query: 'max_retries' })).toContain('src/client.ts');
  });

  it('scopes by path_prefix and ext', async () => {
    const scoped = await callText('search_content', { query: 'MAX_RETRIES', path_prefix: 'config' });
    expect(scoped).not.toContain('src/client.ts');
    const byExt = await callText('search_content', { query: 'retries', ext: 'yaml' });
    expect(byExt).toContain('config/retry.yaml');
    expect(byExt).not.toContain('src/client.ts');
  });

  it('caps hits per file and says how many it held back', async () => {
    const out = await callText('search_content', { query: 'e', max_per_file: 2 });
    expect(out).toMatch(/… \+\d+ more \(raise max_per_file\)/);
  });

  it('cannot be made to inject FTS query syntax', async () => {
    // the phrase is rebuilt from alnum tokens, so quotes, operators and column
    // filters in the query are data — never syntax that could widen the search
    for (const q of ['" OR body: "', 'MAX_RETRIES OR paginate_me', 'NEAR(a b)', '"']) {
      const out = await callText('search_content', { query: q });
      expect(out).not.toContain('Error');
      expect(out).not.toContain('fts5');
    }
    // an OR is treated literally: no file contains that exact text
    expect(await callText('search_content', { query: 'MAX_RETRIES OR paginate_me' }))
      .toContain('no matches');
  });

  it('says plainly when there is nothing, without pretending to be exhaustive', async () => {
    const out = await callText('search_content', { query: 'nonexistent_token_xyz' });
    expect(out).toContain('no matches');
    expect(out).toContain('the whole workspace was searched');
  });

  it('pages with a cursor like every other list tool', async () => {
    const args = { query: 'paginate_me', max_per_file: 100, max_tokens: 300 };
    const first = await callText('search_content', args);
    const cursor = /continue: cursor="([^"]+)"/.exec(first)?.[1];
    expect(cursor).toBeTruthy();
    const next = await callText('search_content', { ...args, cursor });
    expect(next).toContain('(continued — lines');
    expect(next).toContain('hit(s) in'); // the sticky header survives paging
  });
});

describe('content search feeds back into the structural tools', () => {
  it('hedges a dead-code candidate that a config file names', async () => {
    // attempt() has no reference the graph can see, but package.json names it —
    // exactly the string-keyed case find_dead_code could previously only warn
    // about in the abstract
    writeFileSync(join(root, 'src', 'hooks.ts'), 'function onStartupHook(): void {}\n');
    writeFileSync(
      join(root, 'package.json'),
      '{\n  "name": "fixture",\n  "scripts": {\n    "build": "tsc"\n  },\n  "hook": "onStartupHook"\n}\n',
    );
    const config = loadConfig(root);
    config.embeddings.enabled = false;
    config.lsp.enabled = false;
    config.watch = false;
    const s2 = new Store(':memory:');
    const ix = new Indexer(config, s2);
    await ix.run();
    const server = createServer({ config, store: s2, indexer: ix });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const c2 = new Client({ name: 'compose', version: '0.0.0' });
    await Promise.all([server.connect(st), c2.connect(ct)]);

    const result = await c2.callTool({ name: 'find_dead_code', arguments: {} });
    const out = (result.content as Array<{ text: string }>).map((x) => x.text).join('\n');
    expect(out).toContain('onStartupHook');
    expect(out).toMatch(/named in package\.json — config or manifest/);
    await c2.close();
    s2.close();
  });
});

describe('doc files carry text without pretending to be code', () => {
  it('keeps them out of the language and symbol picture', async () => {
    const overview = await callText('project_overview');
    expect(overview).not.toContain('markdown');
    expect(overview).not.toContain('json:');
    expect(store.listFiles().every((f) => !f.path.endsWith('.md'))).toBe(true);
  });

  it('counts them as searchable in index_status', async () => {
    const status = await callText('index_status');
    expect(status).toMatch(/content: \d+ file\(s\) searchable/);
  });
});
