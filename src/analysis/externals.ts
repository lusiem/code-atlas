import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from '../context.js';
import type { FileLang } from '../types.js';

export type PackageClass = 'external' | 'stdlib' | 'builtin' | 'system';

export interface ExternalPackage {
  key: string;
  classification: PackageClass;
  files: number;
  sites: number;
  names: string[];
  topPaths: string[];
  declared: string | null;
}

export interface ExternalsInventory {
  packages: ExternalPackage[];
  undeclared: string[];
  unusedDeclared: string[];
}

/**
 * Partial by design — these lists exist to stop `os` and `System` being reported as
 * third-party dependencies, not to be exhaustive. An unlisted module falls through
 * to 'external', and the rendered output says the classification is partial.
 */
const NODE_BUILTINS = new Set([
  'fs', 'path', 'os', 'url', 'util', 'events', 'stream', 'crypto', 'http', 'https', 'net',
  'zlib', 'buffer', 'child_process', 'worker_threads', 'assert', 'timers', 'readline', 'tty',
  'process', 'module', 'v8', 'vm', 'perf_hooks', 'string_decoder', 'querystring', 'dns', 'tls',
]);
const PY_STDLIB = new Set([
  'os', 'sys', 're', 'json', 'math', 'time', 'datetime', 'collections', 'itertools', 'functools',
  'typing', 'pathlib', 'subprocess', 'threading', 'asyncio', 'logging', 'unittest', 'abc', 'enum',
  'dataclasses', 'io', 'random', 'shutil', 'tempfile', 'hashlib', 'base64', 'copy', 'csv', 'glob',
  'argparse', 'contextlib', 'inspect', 'operator', 'pickle', 'socket', 'sqlite3', 'string',
  'struct', 'textwrap', 'traceback', 'types', 'uuid', 'warnings', 'weakref', 'xml', 'zipfile',
]);
const RUST_STDLIB = new Set(['std', 'core', 'alloc', 'crate', 'self', 'super']);
const CS_STDLIB = new Set(['System', 'Microsoft']);
const JVM_STDLIB = ['java.', 'javax.', 'jakarta.', 'kotlin.', 'scala.'];

/**
 * Bucket an import specifier into the package that provides it. Returns null for
 * anything workspace-local (relative paths, absolute paths, engine URIs), which the
 * resolver would have resolved if the target were indexed.
 */
export function packageKey(specifier: string, lang: FileLang): { key: string; classification: PackageClass } | null {
  const spec = specifier.trim();
  if (spec === '') return null;
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('res://') || spec.includes('://')) return null;

  switch (lang) {
    case 'typescript':
    case 'tsx':
    case 'javascript':
    case 'vue':
    case 'svelte': {
      if (spec.startsWith('node:')) return { key: spec.split('/')[0]!, classification: 'builtin' };
      const parts = spec.split('/');
      const key = spec.startsWith('@') && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0]!;
      if (NODE_BUILTINS.has(key)) return { key, classification: 'builtin' };
      return { key, classification: 'external' };
    }
    case 'python': {
      const key = spec.replace(/^\.+/, '').split('.')[0]!;
      if (!key) return null;
      return { key, classification: PY_STDLIB.has(key) ? 'stdlib' : 'external' };
    }
    case 'go': {
      const parts = spec.split('/');
      // no dot in the first segment => standard library ("fmt", "net/http")
      if (!parts[0]!.includes('.')) return { key: parts[0]!, classification: 'stdlib' };
      return { key: parts.slice(0, 3).join('/'), classification: 'external' };
    }
    case 'rust': {
      const key = spec.split('::')[0]!;
      return { key, classification: RUST_STDLIB.has(key) ? 'stdlib' : 'external' };
    }
    case 'java':
    case 'kotlin':
    case 'scala': {
      if (JVM_STDLIB.some((p) => spec.startsWith(p))) {
        return { key: spec.split('.').slice(0, 2).join('.'), classification: 'stdlib' };
      }
      const segs = spec.split('.');
      // drop a trailing capitalised class segment: com.google.gson.Gson -> com.google.gson
      const last = segs[segs.length - 1]!;
      const pkg = /^[A-Z]/.test(last) || last === '*' ? segs.slice(0, -1) : segs;
      return { key: pkg.slice(0, 3).join('.') || spec, classification: 'external' };
    }
    case 'c':
    case 'cpp': {
      const parts = spec.replace(/^["<]|[">]$/g, '').split('/');
      // a bare header with no directory is almost always a toolchain/system header
      if (parts.length === 1) return { key: parts[0]!, classification: 'system' };
      return { key: parts[0]!, classification: 'external' };
    }
    case 'c_sharp': {
      const key = spec.split('.')[0]!;
      return { key, classification: CS_STDLIB.has(key) ? 'stdlib' : 'external' };
    }
    default: {
      const key = spec.split(/[/.]/)[0]!;
      return key ? { key, classification: 'external' } : null;
    }
  }
}

function readIfPresent(root: string, rel: string): string | null {
  try {
    return readFileSync(join(root, rel), 'utf8');
  } catch {
    return null;
  }
}

/** Declared dependency name -> where it was declared (with a version when cheap to get). */
export function declaredDependencies(root: string): Map<string, string> {
  const out = new Map<string, string>();

  const pkgRaw = readIfPresent(root, 'package.json');
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        const deps = pkg[field];
        if (deps && typeof deps === 'object') {
          for (const [name, version] of Object.entries(deps as Record<string, string>)) {
            if (!out.has(name)) out.set(name, `${field} ${version}`);
          }
        }
      }
    } catch {
      // malformed manifest: usage data still stands on its own
    }
  }

  const goMod = readIfPresent(root, 'go.mod');
  if (goMod) {
    for (const m of goMod.matchAll(/^\s*([\w.\-/]+\.[\w.\-/]+)\s+v\S+/gm)) out.set(m[1]!, 'go.mod');
  }

  const cargo = readIfPresent(root, 'Cargo.toml');
  if (cargo) {
    const deps = /\[dependencies\]([\s\S]*?)(\n\[|$)/.exec(cargo);
    if (deps) for (const m of deps[1]!.matchAll(/^\s*([\w-]+)\s*=/gm)) out.set(m[1]!, 'Cargo.toml');
  }

  const pyproject = readIfPresent(root, 'pyproject.toml');
  if (pyproject) {
    for (const m of pyproject.matchAll(/^\s*"([A-Za-z][\w.-]*)/gm)) out.set(m[1]!, 'pyproject.toml');
  }
  const reqs = readIfPresent(root, 'requirements.txt');
  if (reqs) {
    for (const line of reqs.split('\n')) {
      const m = /^\s*([A-Za-z][\w.-]*)/.exec(line);
      if (m) out.set(m[1]!, 'requirements.txt');
    }
  }
  return out;
}

const NAMES_SHOWN = 8;
const PATHS_SHOWN = 3;

/** Which third-party packages this workspace actually imports, and from where. */
export function inventoryExternals(ctx: AppContext, pathPrefix?: string): ExternalsInventory {
  const rows = ctx.store.externalImports(pathPrefix);
  const declared = declaredDependencies(ctx.config.root);

  interface Acc {
    classification: PackageClass;
    files: Set<string>;
    sites: number;
    names: Set<string>;
  }
  const acc = new Map<string, Acc>();
  for (const row of rows) {
    const bucket = packageKey(row.specifier, row.lang);
    if (!bucket) continue;
    let a = acc.get(bucket.key);
    if (!a) acc.set(bucket.key, (a = { classification: bucket.classification, files: new Set(), sites: 0, names: new Set() }));
    a.files.add(row.path);
    a.sites++;
    for (const n of row.names) if (n !== '*') a.names.add(n);
  }

  const packages: ExternalPackage[] = [...acc.entries()]
    .map(([key, a]) => ({
      key,
      classification: a.classification,
      files: a.files.size,
      sites: a.sites,
      names: [...a.names].sort().slice(0, NAMES_SHOWN),
      topPaths: [...a.files].sort().slice(0, PATHS_SHOWN),
      declared: declared.get(key) ?? null,
    }))
    .sort((x, y) => y.files - x.files || (x.key < y.key ? -1 : 1));

  const used = new Set(packages.map((p) => p.key));
  return {
    packages,
    undeclared: packages
      .filter((p) => p.classification === 'external' && !p.declared && declared.size > 0)
      .map((p) => p.key),
    unusedDeclared: [...declared.keys()].filter((d) => !used.has(d)).sort(),
  };
}
