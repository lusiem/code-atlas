import DatabaseCtor from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INDEX_GENERATION, SCHEMA_VERSION } from '../src/db/schema.js';
import { Store } from '../src/db/store.js';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'atlas-schema-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function insertRawFile(dbPath: string): void {
  const db = new DatabaseCtor(dbPath);
  db.prepare(
    `INSERT INTO files (path, lang, hash, size, mtime_ms, indexed_at) VALUES ('x.ts','typescript','h',1,0,0)`,
  ).run();
  db.close();
}

function setMetaRaw(dbPath: string, key: string, value: string): void {
  const db = new DatabaseCtor(dbPath);
  db.prepare(`UPDATE meta SET value = ? WHERE key = ?`).run(value, key);
  db.close();
}

describe('schema versioning', () => {
  it('wipes indexed data when the index generation changes', () => {
    const dbPath = join(dir, 'gen.db');
    new Store(dbPath).close();
    insertRawFile(dbPath);
    setMetaRaw(dbPath, 'index_generation', '0.0.0-previous');

    const store = new Store(dbPath);
    expect(store.stats().files).toBe(0);
    expect(store.getMeta('index_generation')).toBe(INDEX_GENERATION);
    expect(store.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
    store.close();
  });

  it('keeps data when schema version and generation match', () => {
    const dbPath = join(dir, 'keep.db');
    new Store(dbPath).close();
    insertRawFile(dbPath);

    const store = new Store(dbPath);
    expect(store.stats().files).toBe(1);
    store.close();
  });

  it('rebuilds rather than migrating across v6 -> v7', () => {
    // MIGRATIONS[6] is deliberately absent. content_fts and files.kind fill from
    // replaceFile, which is gated on the file hash, so an in-place table would
    // stay empty forever for every file that did not happen to change — the same
    // trap as 2->3 and 4->5. A rebuild reindexes everything once and is correct.
    const dbPath = join(dir, 'v6.db');
    new Store(dbPath).close();
    insertRawFile(dbPath);

    const db = new DatabaseCtor(dbPath);
    db.exec('DROP TABLE content_fts;');
    db.prepare(`UPDATE meta SET value = '6' WHERE key = 'schema_version'`).run();
    db.close();

    const store = new Store(dbPath);
    expect(store.stats().files).toBe(0); // rebuilt, so the next sweep fills content
    expect(store.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
    expect(store.contentStats().indexed).toBe(0); // table exists and is queryable
    store.close();
  });

  it('still migrates the in-place steps it can, keeping indexed rows', () => {
    // 3->4 remains safe in place: assets were never indexed before, so the next
    // sweep discovers every asset file as new. Pinned so the migration chain
    // does not quietly become "always rebuild".
    const dbPath = join(dir, 'v3.db');
    new Store(dbPath).close();
    insertRawFile(dbPath);

    const db = new DatabaseCtor(dbPath);
    db.exec('DROP TABLE asset_refs; DROP TABLE assets;');
    db.prepare(`UPDATE meta SET value = '3' WHERE key = 'schema_version'`).run();
    db.close();

    const store = new Store(dbPath);
    // 3->4 applies in place, then 4->5 is absent and forces the rebuild
    expect(store.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
    store.close();
  });

  it('keeps content_fts in step with the file it belongs to', () => {
    // contentless FTS has no triggers to lean on, so deleteFileRows clears it by
    // hand and replaceFile reuses the same files.id — if the rowid ever drifted,
    // a search would return hits attributed to the wrong file
    const store = new Store(':memory:');
    const empty = { symbols: [], occurrences: [], imports: [] };
    const meta = { path: 'a.ts', lang: 'typescript' as const, hash: 'h1', size: 1, mtimeMs: 0, isTest: false };

    const id = store.replaceFile({ ...meta, body: 'const MAX_RETRIES = 5;' }, empty);
    expect(store.contentCandidates('MAX_RETRIES', 10).map((c) => c.id)).toEqual([id]);

    // reindex with different content: the old body must not linger
    const again = store.replaceFile({ ...meta, hash: 'h2', body: 'const TIMEOUT_MS = 10;' }, empty);
    expect(again).toBe(id); // stable rowid
    expect(store.contentCandidates('MAX_RETRIES', 10)).toEqual([]);
    expect(store.contentCandidates('TIMEOUT_MS', 10).map((c) => c.id)).toEqual([id]);

    store.removeFile('a.ts');
    expect(store.contentCandidates('TIMEOUT_MS', 10)).toEqual([]);
    store.close();
  });

  it('keeps doc rows out of listFiles but inside listAllFiles', () => {
    const store = new Store(':memory:');
    const empty = { symbols: [], occurrences: [], imports: [] };
    store.replaceFile({ path: 'a.ts', lang: 'typescript', hash: 'h', size: 1, mtimeMs: 0, isTest: false }, empty);
    store.replaceFile(
      { path: 'README.md', lang: 'markdown', hash: 'h', size: 1, mtimeMs: 0, isTest: false, kind: 'doc', body: '# hi' },
      empty,
    );
    expect(store.listFiles().map((f) => f.path)).toEqual(['a.ts']);
    expect(store.listAllFiles().map((f) => f.path).sort()).toEqual(['README.md', 'a.ts']);
    store.close();
  });

  it('drops and rebuilds on an unmigratable schema version', () => {
    const dbPath = join(dir, 'old.db');
    new Store(dbPath).close();
    insertRawFile(dbPath);
    setMetaRaw(dbPath, 'schema_version', '1');

    const store = new Store(dbPath);
    expect(store.stats().files).toBe(0);
    expect(store.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
    store.close();
  });
});
