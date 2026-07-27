// Regenerate test/fixtures/token-corpus/ — the real tool output that pins
// `estimateTokens` against a real tokenizer in test/tokens-calibration.test.ts.
//
// The corpus has to be *real* output, so it is captured by driving the actual
// server over an in-process MCP round-trip against this repository. Capturing it
// by hand does not scale: any change to a rendering format invalidates most of
// the corpus at once, and a hand-edited fixture silently stops being real output.
//
// usage: npm run build && node scripts/capture-corpus.mjs [--check]
//   --check: write nothing; report which captures differ and exit 1 if any do.
//
// The capture is machine-specific by nature — `project_overview` and `repo_map`
// print the absolute workspace path, and every `#id` depends on indexing order.
// It is reproducible on one machine at one commit, which is what the calibration
// test needs; it is not byte-stable across machines.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../dist/config.js';
import { Store } from '../dist/db/store.js';
import { Indexer } from '../dist/indexer/indexer.js';
import { createServer } from '../dist/server.js';

const checkOnly = process.argv.includes('--check');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'test', 'fixtures', 'token-corpus');

// One entry per captured shape. Add one whenever a tool starts emitting a
// materially different shape of text — the point of the corpus is coverage of
// *shapes* (symbol list, tree, source snippet, mermaid, table), not of tools.
const CAPTURES = [
  ['project-overview', 'project_overview', {}],
  ['index-status', 'index_status', {}],
  ['repo-map', 'repo_map', {}],
  ['search-symbols', 'search_symbols', { query: 'render' }],
  ['file-outline', 'get_file_outline', { path: 'src/db/store.ts' }],
  ['file-outline-full', 'get_file_outline', { path: 'src/db/store.ts', max_tokens: 20000 }],
  ['dir-outline', 'get_file_outline', { path: 'src/tools' }],
  ['symbol-info-source', 'get_symbol_info', { name: 'clampToBudget', include_source: true }],
  ['find-references', 'find_references', { name: 'estimateTokens' }],
  ['call-hierarchy', 'call_hierarchy', { name: 'formatSymbolLine', direction: 'in' }],
  ['dependencies', 'get_dependencies', { path: 'src/tools/graph.ts' }],
  ['context-pack', 'context_pack', { name: 'registerPackTool' }],
  ['dead-code', 'find_dead_code', {}],
  ['search-content', 'search_content', { query: 'max_tokens', max_per_file: 3 }],
  ['ast-query', 'ast_query', {
    pattern: '(interface_declaration name: (type_identifier) @name)',
    lang: 'typescript',
  }],
  ['diagram-mermaid', 'generate_diagram', { kind: 'imports', granularity: 'dir' }],
];

const config = loadConfig(root);
config.embeddings.enabled = false; // model download + nondeterministic ordering
config.lsp.enabled = false; // an LSP overlay would change provenance per machine
config.watch = false;

const store = new Store(':memory:');
const indexer = new Indexer(config, store);
await indexer.run();

const server = createServer({ config, store, indexer });
const [ct, st] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'capture-corpus', version: '0.0.0' });
await Promise.all([server.connect(st), client.connect(ct)]);

let changed = 0;
for (const [name, tool, args] of CAPTURES) {
  const result = await client.callTool({ name: tool, arguments: args });
  const body = result.content.map((c) => c.text).join('\n');
  const path = join(outDir, `${name}.txt`);

  let previous = null;
  try {
    previous = readFileSync(path, 'utf8');
  } catch {
    // new capture
  }

  const same = previous === body;
  if (!same) changed++;
  if (!same && !checkOnly) writeFileSync(path, body);

  const status = same ? 'unchanged' : previous === null ? 'NEW' : 'CHANGED';
  console.log(`${status.padEnd(9)} ${name}.txt  (${tool}, ${body.split('\n').length} lines)`);
}

await client.close();
store.close();

if (checkOnly && changed > 0) {
  console.error(`\n${changed} capture(s) differ from the committed corpus.`);
  process.exit(1);
}
console.log(`\n${CAPTURES.length} captures, ${changed} written.`);
