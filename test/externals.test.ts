import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { declaredDependencies, packageKey } from '../src/analysis/externals.js';
import type { FileLang } from '../src/types.js';

describe('packageKey', () => {
  const cases: Array<[string, FileLang, string | null, string?]> = [
    // workspace-local: the resolver owns these, not the inventory
    ['./relative', 'typescript', null],
    ['../up/one.js', 'typescript', null],
    ['/absolute/path', 'typescript', null],
    ['res://player.gd', 'gdscript', null],

    // node / web
    ['zod', 'typescript', 'zod', 'external'],
    ['@scope/pkg/sub/path.js', 'typescript', '@scope/pkg', 'external'],
    ['@modelcontextprotocol/sdk/server/mcp.js', 'typescript', '@modelcontextprotocol/sdk', 'external'],
    ['node:fs', 'typescript', 'node:fs', 'builtin'],
    ['fs', 'javascript', 'fs', 'builtin'],
    ['react-dom/client', 'tsx', 'react-dom', 'external'],
    ['vue', 'vue', 'vue', 'external'],

    // python
    ['os.path', 'python', 'os', 'stdlib'],
    ['django.db.models', 'python', 'django', 'external'],

    // go: no dot in the first segment means stdlib
    ['fmt', 'go', 'fmt', 'stdlib'],
    ['net/http', 'go', 'net', 'stdlib'],
    ['github.com/a/b/c/d', 'go', 'github.com/a/b', 'external'],

    // rust
    ['std::collections::HashMap', 'rust', 'std', 'stdlib'],
    ['serde::de', 'rust', 'serde', 'external'],

    // jvm: drop the trailing class segment
    ['com.google.gson.Gson', 'java', 'com.google.gson', 'external'],
    ['java.util.List', 'java', 'java.util', 'stdlib'],
    ['kotlin.collections.listOf', 'kotlin', 'kotlin.collections', 'stdlib'],

    // c/c++: a bare header is a toolchain header
    ['vector', 'cpp', 'vector', 'system'],
    ['boost/asio.hpp', 'cpp', 'boost', 'external'],
    ['CoreMinimal.h', 'cpp', 'CoreMinimal.h', 'system'],
    ['GameFramework/Actor.h', 'cpp', 'GameFramework', 'external'],

    // c#
    ['System.Text.Json', 'c_sharp', 'System', 'stdlib'],
    ['Newtonsoft.Json', 'c_sharp', 'Newtonsoft', 'external'],
  ];

  for (const [spec, lang, key, classification] of cases) {
    it(`${lang}: ${spec} -> ${key ?? 'null'}`, () => {
      const got = packageKey(spec, lang);
      if (key === null) {
        expect(got).toBeNull();
        return;
      }
      expect(got?.key).toBe(key);
      if (classification) expect(got?.classification).toBe(classification);
    });
  }
});

describe('declaredDependencies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-ext-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads every package.json dependency field with its version', () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: { zod: '^3.0.0' },
      devDependencies: { vitest: '^4.0.0' },
      peerDependencies: { react: '>=18' },
    }));
    const deps = declaredDependencies(dir);
    expect(deps.get('zod')).toBe('dependencies ^3.0.0');
    expect(deps.get('vitest')).toBe('devDependencies ^4.0.0');
    expect(deps.get('react')).toBe('peerDependencies >=18');
  });

  it('survives a malformed manifest', () => {
    const bad = mkdtempSync(join(tmpdir(), 'atlas-ext-bad-'));
    writeFileSync(join(bad, 'package.json'), '{ not json');
    expect(() => declaredDependencies(bad)).not.toThrow();
    expect(declaredDependencies(bad).size).toBe(0);
    rmSync(bad, { recursive: true, force: true });
  });

  it('reads go.mod requirements', () => {
    const go = mkdtempSync(join(tmpdir(), 'atlas-ext-go-'));
    writeFileSync(join(go, 'go.mod'), 'module x\n\nrequire (\n\tgithub.com/a/b v1.2.3\n)\n');
    expect(declaredDependencies(go).get('github.com/a/b')).toBe('go.mod');
    rmSync(go, { recursive: true, force: true });
  });

  it('returns nothing when there is no manifest at all', () => {
    const empty = mkdtempSync(join(tmpdir(), 'atlas-ext-empty-'));
    expect(declaredDependencies(empty).size).toBe(0);
    rmSync(empty, { recursive: true, force: true });
  });
});
