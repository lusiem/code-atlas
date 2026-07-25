import type { AppContext } from '../context.js';
import { isGeneratedPath } from '../tools/paths.js';

/**
 * "What are the things that matter here?" — a composite score over the structural
 * graph, deliberately not PageRank.
 *
 * PageRank on a call graph concentrates mass on sinks: `log`, `toString`,
 * `formatSymbolLine`. Those are the least architecturally informative symbols in a
 * codebase, and the resulting scalar cannot be explained to a reader. This blends
 * call fan-in (counted in distinct source FILES, so forty calls from one file do not
 * inflate anything) with type fan-in, module-level import fan-in, exportedness,
 * entry/route membership and doc presence — and every ranked line prints the reasons
 * behind it, which under the provenance rule is what makes it usable.
 *
 * Known failure modes, stated rather than hidden:
 *  - a genuinely ubiquitous helper still outranks a domain aggregate; `path_prefix`
 *    re-ranks within a subtree
 *  - languages whose resolver emits few edges score mostly on imports and exports,
 *    so they sit below Java/TS in a polyglot repo. Not normalised — normalising
 *    would fabricate confidence
 *  - reflection, DI and engine callbacks have no structural fan-in at all
 *  - interfaces outrank their implementations, because everyone imports the interface
 */

const CANDIDATE_KINDS = [
  'class', 'interface', 'struct', 'trait', 'enum', 'function', 'method',
  'type_alias', 'namespace', 'module', 'blueprint_function',
];

/** Kind ordering for deterministic tie-breaks (lower sorts first). */
const KIND_RANK = new Map<string, number>([
  ['class', 0], ['interface', 0], ['struct', 0], ['trait', 0], ['namespace', 0], ['module', 0],
  ['enum', 1], ['type_alias', 1],
  ['function', 2], ['blueprint_function', 2],
  ['method', 3],
]);

/**
 * Above this many occurrences, the resolved-reference aggregate is skipped. It is
 * the only query here that scales with occurrences rather than symbols, and a large
 * C++ tree has millions of them.
 */
const OCCURRENCE_GUARD = 2_000_000;
const MIN_REF_HITS = 3;
const KEEP_RANKED = 400;

export interface RankedSymbol {
  id: number;
  score: number;
  callerFiles: number;
  subtypes: number;
  importerFiles: number;
  refs: number;
  reasons: string[];
}

export interface ImportanceModel {
  ranked: RankedSymbol[];
  refsAvailable: boolean;
  occurrences: number;
  edgeCount: number;
}

export function rankSymbols(
  ctx: AppContext,
  opts: {
    pathPrefix?: string | undefined;
    entryPaths: Set<string>;
    routeHandlerIds: Set<number>;
    excludeGenerated?: boolean;
  },
): ImportanceModel {
  const { store } = ctx;
  const callFanIn = store.callFanInByFile();
  const typeFanIn = store.typeFanIn();
  const importFanIn = store.fileImportFanIn();

  const occurrences = store.occurrenceCount();
  const refsAvailable = occurrences <= OCCURRENCE_GUARD;
  const refCounts = refsAvailable ? store.resolvedRefCounts(MIN_REF_HITS) : new Map<number, number>();

  const files = new Map(store.listFiles().map((f) => [f.id, f]));
  const candidates = store.rankCandidates(CANDIDATE_KINDS, opts.pathPrefix);

  const scored: RankedSymbol[] = [];
  for (const c of candidates) {
    const file = files.get(c.fileId);
    if (!file) continue;
    if (opts.excludeGenerated !== false && isGeneratedPath(file.path)) continue;

    const callerFiles = callFanIn.get(c.id) ?? 0;
    const subtypes = typeFanIn.get(c.id) ?? 0;
    const importerFiles = importFanIn.get(c.fileId) ?? 0;
    const refs = refCounts.get(c.id) ?? 0;
    const isEntry = opts.entryPaths.has(file.path);
    const isRoute = opts.routeHandlerIds.has(c.id);

    const score =
      3.0 * Math.log1p(callerFiles) +
      2.0 * Math.log1p(subtypes) +
      2.0 * Math.log1p(importerFiles) +
      1.0 * Math.log1p(refs) +
      (c.isExported ? 1.5 : 0) +
      (isEntry ? 1.0 : 0) +
      (isRoute ? 1.0 : 0) +
      (c.hasDoc ? 0.5 : 0) -
      (file.isTest ? 2.0 : 0);
    if (score <= 0) continue;

    const reasons: string[] = [];
    if (callerFiles > 0) reasons.push(`called from ${callerFiles} file${callerFiles === 1 ? '' : 's'}`);
    if (subtypes > 0) reasons.push(`${subtypes} subtype${subtypes === 1 ? '' : 's'}`);
    if (importerFiles > 0) reasons.push(`file imported by ${importerFiles}`);
    if (refs > 0) reasons.push(`${refs} refs`);
    if (c.isExported) reasons.push('exported');
    if (isEntry) reasons.push('entry');
    if (isRoute) reasons.push('route handler');
    if (file.isTest) reasons.push('test file');

    scored.push({ id: c.id, score, callerFiles, subtypes, importerFiles, refs, reasons });
  }

  // deterministic ordering: score, then kind, then path/line via the id lookup below
  const kindOf = new Map(candidates.map((c) => [c.id, c.kind]));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ka = KIND_RANK.get(kindOf.get(a.id) ?? '') ?? 9;
    const kb = KIND_RANK.get(kindOf.get(b.id) ?? '') ?? 9;
    return ka - kb || a.id - b.id;
  });

  return {
    ranked: scored.slice(0, KEEP_RANKED),
    refsAvailable,
    occurrences,
    edgeCount: callFanIn.size + typeFanIn.size,
  };
}
