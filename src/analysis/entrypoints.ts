import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from '../context.js';

/**
 * Where execution enters this codebase. Every tier states how it was found and how
 * much to trust it, per the provenance rule: a manifest naming a binary is a fact,
 * a file called `index.ts` is a guess.
 */
export type EntryTier = 'manifest' | 'main-symbol' | 'engine' | 'route' | 'convention';

export interface EntryPoint {
  path: string;
  line: number | null;
  symbolId: number | null;
  tier: EntryTier;
  reason: string;
  confidence: number;
}

const TIER_CONFIDENCE: Record<EntryTier, number> = {
  manifest: 1.0,
  'main-symbol': 0.9,
  engine: 0.9,
  route: 0.8,
  convention: 0.6,
};

/**
 * Conventional entry basenames, at shallow depth only — `src/index.ts` is an entry
 * point, `src/util/parsers/index.ts` is a barrel file.
 */
const ENTRY_BASENAME = /^(main|__main__|index|app|server|cli)\.[^.]+$/;
const ENTRY_MAX_DEPTH = 2;

function readIfPresent(root: string, rel: string): string | null {
  try {
    return readFileSync(join(root, rel), 'utf8');
  } catch {
    return null;
  }
}

/**
 * Entry paths a manifest names outright, mapped to the reason that named them.
 * Reads at most a handful of small files and never throws.
 */
export function manifestEntryPaths(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const add = (p: string, reason: string): void => {
    const clean = p.replace(/^\.\//, '').replace(/\\/g, '/');
    if (clean && !out.has(clean)) out.set(clean, reason);
  };

  // package.json: main / module / bin / exports (exports nests arbitrarily)
  const pkgRaw = readIfPresent(root, 'package.json');
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
      const walk = (v: unknown, label: string): void => {
        if (typeof v === 'string') add(v, `package.json ${label}`);
        else if (v && typeof v === 'object') for (const [k, sub] of Object.entries(v)) walk(sub, `${label}.${k}`);
      };
      walk(pkg['main'], 'main');
      walk(pkg['module'], 'module');
      walk(pkg['bin'], 'bin');
      walk(pkg['exports'], 'exports');
    } catch {
      // malformed manifest — the convention tier still applies
    }
  }

  // pyproject [project.scripts] / [tool.poetry.scripts]: "pkg.module:function"
  const pyproject = readIfPresent(root, 'pyproject.toml');
  if (pyproject) {
    for (const m of pyproject.matchAll(/^\s*[\w.-]+\s*=\s*"([\w.]+):[\w.]+"\s*$/gm)) {
      add(`${m[1]!.replace(/\./g, '/')}.py`, 'pyproject console script');
    }
  }
  const setuppy = readIfPresent(root, 'setup.py');
  if (setuppy) {
    for (const m of setuppy.matchAll(/["'][\w.-]+\s*=\s*([\w.]+):[\w.]+["']/g)) {
      add(`${m[1]!.replace(/\./g, '/')}.py`, 'setup.py console_scripts');
    }
  }

  // Cargo [[bin]] path=, plus the conventional binary locations
  const cargo = readIfPresent(root, 'Cargo.toml');
  if (cargo) {
    for (const m of cargo.matchAll(/^\s*path\s*=\s*"([^"]+)"\s*$/gm)) add(m[1]!, 'Cargo.toml bin path');
    add('src/main.rs', 'Cargo default binary');
  }

  return out;
}

/**
 * Every entry point, deduped by path with the most-trusted tier winning.
 *
 * Deliberately NOT covered: CMake `add_executable`, `.csproj` OutputType, Gradle
 * `application{}`, Maven exec plugin, Dockerfile CMD/ENTRYPOINT, Procfile, Makefile
 * targets, npm scripts. Each needs a bespoke parser for a format nothing else here
 * reads, and the `main`-symbol tier already lands on the same files for the
 * compiled languages among them.
 */
export function detectEntryPoints(
  ctx: AppContext,
  opts?: { pathPrefix?: string | undefined; limit?: number },
): EntryPoint[] {
  const { store, config } = ctx;
  const byPath = new Map<string, EntryPoint>();
  const put = (e: EntryPoint): void => {
    const existing = byPath.get(e.path);
    if (!existing || existing.confidence < e.confidence) byPath.set(e.path, e);
  };

  const indexed = new Set(store.listFiles().map((f) => f.path));

  for (const [path, reason] of manifestEntryPaths(config.root)) {
    // a manifest routinely points at build output (dist/index.js), which is
    // gitignored and therefore not indexed — say so rather than sending a reader there
    const note = indexed.has(path) ? reason : `${reason} — not indexed (build output?)`;
    put({ path, line: null, symbolId: null, tier: 'manifest', reason: note, confidence: TIER_CONFIDENCE.manifest });
  }

  // process entry points straight from the index — no file reads at all
  for (const m of store.mainSymbols()) {
    put({
      path: m.path,
      line: m.startLine,
      symbolId: m.id,
      tier: 'main-symbol',
      reason: `${m.lang} main`,
      confidence: TIER_CONFIDENCE['main-symbol'],
    });
  }

  // engine projects already indexed as assets
  for (const a of store.listAssets()) {
    if (a.kind === 'uproject' || a.kind === 'uplugin' || a.kind === 'project') {
      put({
        path: a.path,
        line: null,
        symbolId: null,
        tier: 'engine',
        reason: `${a.engine} project`,
        confidence: TIER_CONFIDENCE.engine,
      });
    }
  }

  for (const path of indexed) {
    const base = path.slice(path.lastIndexOf('/') + 1);
    if (ENTRY_BASENAME.test(base) && path.split('/').length <= ENTRY_MAX_DEPTH) {
      put({
        path,
        line: null,
        symbolId: null,
        tier: 'convention',
        reason: `basename ${base} at depth <= ${ENTRY_MAX_DEPTH}`,
        confidence: TIER_CONFIDENCE.convention,
      });
    }
  }

  let all = [...byPath.values()];
  if (opts?.pathPrefix) {
    const prefix = opts.pathPrefix.replace(/\/$/, '');
    all = all.filter((e) => e.path === prefix || e.path.startsWith(`${prefix}/`));
  }
  all.sort((a, b) => b.confidence - a.confidence || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return opts?.limit ? all.slice(0, opts.limit) : all;
}

/**
 * Path set for dead-code exclusion: anything execution can enter from outside the
 * index has callers we cannot see.
 */
export function entryPointPathSet(ctx: AppContext): Set<string> {
  return new Set(detectEntryPoints(ctx).map((e) => e.path));
}
