import { createHash } from 'node:crypto';
import type { AssetRefInsert } from '../db/store.js';
import type { ExtractedChunk } from '../embeddings/chunker.js';
import type { ExtractedSymbol, FileExtraction } from '../types.js';
import type { AssetKind } from './detect.js';
import {
  classNameOf,
  objectPathOf,
  parsePackage,
  readBlueprintVariables,
  readGraphNodeText,
  type BlueprintGraphText,
  type UassetPackage,
} from './unreal-uasset.js';

/**
 * Unreal wave 1: the module dependency graph. .uproject/.uplugin are JSON
 * (module + plugin lists); *.Build.cs declares module deps in AddRange calls.
 * Reflection macros (UCLASS/UPROPERTY/…) are served by search_reflection,
 * which scans indexed C++ headers on demand.
 *
 * Wave 2 (below, extractUnrealBinaryAsset): binary .uasset/.umap headers via
 * unreal-uasset.ts — asset class, parent class, and references to other
 * assets, C++ classes, and C++ functions.
 */

const ADDRANGE_RE =
  /(Public|Private)DependencyModuleNames\s*\.\s*AddRange\s*\(\s*new\s+string\[\]\s*\{([^}]*)\}/g;
const ADD_SINGLE_RE = /(Public|Private)DependencyModuleNames\s*\.\s*Add\s*\(\s*"([^"]+)"/g;
const STRING_RE = /"([^"]+)"/g;

export function extractUnrealAsset(kind: AssetKind, source: string): AssetRefInsert[] {
  if (kind === 'uproject' || kind === 'uplugin') {
    try {
      const json = JSON.parse(source) as {
        Modules?: Array<{ Name?: string; Type?: string }>;
        Plugins?: Array<{ Name?: string; Enabled?: boolean }>;
      };
      const refs: AssetRefInsert[] = [];
      for (const m of json.Modules ?? []) {
        if (m.Name) refs.push({ targetKind: 'module', target: m.Name, detail: m.Type ?? null });
      }
      for (const p of json.Plugins ?? []) {
        if (p.Name && p.Enabled !== false) {
          refs.push({ targetKind: 'plugin', target: p.Name, detail: null });
        }
      }
      return refs;
    } catch {
      return [];
    }
  }

  // buildcs: module dependency declarations
  const refs: AssetRefInsert[] = [];
  const seen = new Set<string>();
  for (const block of source.matchAll(ADDRANGE_RE)) {
    const visibility = block[1]!.toLowerCase();
    for (const s of block[2]!.matchAll(STRING_RE)) {
      const key = `${s[1]}:${visibility}`;
      if (!seen.has(key)) {
        seen.add(key);
        refs.push({ targetKind: 'module', target: s[1]!, detail: visibility });
      }
    }
  }
  for (const single of source.matchAll(ADD_SINGLE_RE)) {
    const key = `${single[2]}:${single[1]!.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push({ targetKind: 'module', target: single[2]!, detail: single[1]!.toLowerCase() });
    }
  }
  return refs;
}

/** Strip the A/U/F/… class-name prefix Unreal uses in native paths, if present. */
function shortNativeClass(path: string): string | null {
  const name = path.split('.').pop();
  return name || null;
}

export interface UassetIndexResult {
  refs: AssetRefInsert[];
  /**
   * Synthetic symbols (Blueprint container + functions/dispatchers/variables)
   * for a `files` row with lang 'uasset'. Null for non-Blueprint assets and
   * parse failures — no symbol row should exist then.
   */
  extraction: FileExtraction | null;
  /** Embeddable chunks keyed to extraction.symbols (semantic_search coverage). */
  chunks: ExtractedChunk[];
}

/**
 * Binary .uasset/.umap → asset_refs + Blueprint symbols. Parse failures are
 * recorded as a single `parse_error` ref so the asset row persists (preventing
 * re-parse every sweep) and the reason stays queryable.
 */
export function extractUassetIndex(kind: AssetKind, relPath: string, buf: Buffer): UassetIndexResult {
  const result = parsePackage(buf);
  if (!result.ok) {
    return {
      refs: [{ targetKind: 'parse_error', target: result.reason, detail: null }],
      extraction: null,
      chunks: [],
    };
  }
  const pkg = result.pkg;
  const graphText = kind === 'uasset' ? readGraphNodeText(buf, pkg) : { comments: [], memberRefs: [] };
  const extraction = kind === 'uasset' ? blueprintExtraction(relPath, buf, pkg, graphText) : null;
  return {
    refs: refsFromPackage(pkg, graphText),
    extraction,
    chunks: extraction ? uassetChunks(extraction) : [],
  };
}

/** Refs-only view, used by the engine registry and tests. */
export function extractUnrealBinaryAsset(kind: AssetKind, buf: Buffer): AssetRefInsert[] {
  return extractUassetIndex(kind, '', buf).refs;
}

function refsFromPackage(pkg: UassetPackage, graphText: BlueprintGraphText): AssetRefInsert[] {
  const refs: AssetRefInsert[] = [];
  const seen = new Set<string>();
  const push = (targetKind: string, target: string, detail: string | null) => {
    const key = `${targetKind}:${target}`;
    if (target && !seen.has(key)) {
      seen.add(key);
      refs.push({ targetKind, target, detail });
    }
  };

  // 5.6+ stores the class as a full path (/Script/Engine.Blueprint); normalize
  const assetClass = pkg.assetClass?.split('.').pop() ?? null;
  if (assetClass) push('asset_class', assetClass, pkg.tags.get('BlueprintType') ?? null);

  // graph nodes name their targets precisely: calls (BP or C++) and handled events
  for (const m of graphText.memberRefs) {
    if (m.ref === 'FunctionReference') push('call_function', m.name, m.parent);
    else if (m.ref === 'EventReference') push('handles_event', m.name, m.parent);
  }

  const parentClass = pkg.tags.get('ParentClass') ?? blueprintParentFromExports(pkg);
  if (parentClass) {
    const native = pkg.tags.get('NativeParentClass') ?? null;
    push('parent_class', stripClassWrapper(parentClass), native ? shortNativeClass(stripClassWrapper(native)) : null);
  }

  for (const imp of pkg.imports) {
    if (imp.className === 'Package') {
      // /Script/ packages are C++ modules (their classes are emitted below);
      // anything else (/Game/, plugin mounts) is a referenced content package.
      if (!imp.objectName.startsWith('/Script/') && imp.objectName.startsWith('/')) {
        push('asset', imp.objectName, null);
      }
      continue;
    }
    const outerPath = objectPathOf(pkg, imp.outerIndex);
    if (imp.className === 'Class' || imp.className === 'ScriptStruct' || imp.className === 'Enum') {
      if (outerPath?.startsWith('/Script/')) push('class', imp.objectName, outerPath);
    } else if (imp.className === 'Function') {
      // C++ UFUNCTION referenced by a CallFunction node; outer is the owning class path
      if (outerPath && !outerPath.startsWith('/Game/')) push('call_function', imp.objectName, outerPath);
    }
  }
  return refs;
}

/** `Class'/Script/Engine.Actor'` (asset-registry tag form) → `/Script/Engine.Actor`. */
function stripClassWrapper(value: string): string {
  const m = /'([^']+)'/.exec(value);
  return m ? m[1]! : value;
}

/** Compiler-generated function exports that would only be noise in search results. */
function isCompilerArtifact(name: string): boolean {
  return name.startsWith('ExecuteUbergraph') || name.startsWith('__') || name.startsWith('BndEvt__');
}

/** Container doc: graph comments and referenced members, FTS-indexed via symbols_fts. */
function containerDoc(relPath: string, assetClass: string, graphText: BlueprintGraphText): string {
  const parts = [`Unreal ${assetClass} asset — open ${relPath} in Unreal Editor`];
  if (graphText.comments.length > 0) {
    parts.push('graph comments:', ...graphText.comments.map((c) => `  ${c}`));
  }
  const byRef = new Map<string, Set<string>>();
  for (const m of graphText.memberRefs) {
    let set = byRef.get(m.ref);
    if (!set) byRef.set(m.ref, (set = new Set()));
    set.add(m.name);
  }
  const label: Record<string, string> = {
    FunctionReference: 'calls',
    VariableReference: 'variables used',
    EventReference: 'handles events',
    DelegateReference: 'delegates',
  };
  for (const [ref, names] of byRef) {
    parts.push(`${label[ref] ?? ref}: ${[...names].join(', ')}`);
  }
  const doc = parts.join('\n');
  return doc.length > 12_000 ? `${doc.slice(0, 12_000)}\n…` : doc;
}

/** One chunk per synthetic symbol so semantic_search covers Blueprints. */
function uassetChunks(extraction: FileExtraction): ExtractedChunk[] {
  return extraction.symbols.map((sym, i) => {
    const content = [sym.signature ?? sym.name, sym.docComment ?? ''].filter(Boolean).join('\n');
    return { symbolIndex: i, textHash: createHash('sha1').update(content).digest('hex'), content };
  });
}

/**
 * Synthetic FileExtraction for a Blueprint-classed package: a container symbol
 * for the asset plus its functions, event dispatchers, and member variables.
 * Line numbers are sequential anchors — there is no meaningful position inside
 * a binary asset; the signature carries the human-readable identity instead.
 */
function blueprintExtraction(
  relPath: string,
  buf: Buffer,
  pkg: UassetPackage,
  graphText: BlueprintGraphText,
): FileExtraction | null {
  const assetClass = pkg.assetClass?.split('.').pop();
  if (!assetClass?.includes('Blueprint')) return null;
  const assetName = (relPath.split('/').pop() ?? relPath).replace(/\.uasset$/i, '');

  const parentPath = pkg.tags.has('ParentClass') ? stripClassWrapper(pkg.tags.get('ParentClass')!) : null;
  const parentShort = parentPath ? (parentPath.split('.').pop() ?? null) : null;
  const parentDisplay = parentShort?.replace(/_C$/, '') ?? null;

  const symbols: ExtractedSymbol[] = [];
  let line = 1;
  const add = (
    name: string,
    kind: ExtractedSymbol['kind'],
    signature: string,
    parentIndex: number | null,
    docComment: string | null = null,
    bases: ExtractedSymbol['bases'] = [],
  ) => {
    symbols.push({
      name,
      kind,
      startLine: line,
      startCol: 0,
      endLine: line,
      endCol: 0,
      signature,
      docComment,
      parentIndex,
      isExported: true,
      bases,
    });
    line++;
  };

  add(
    assetName,
    'class',
    `${assetClass} ${assetName}${parentDisplay ? ` : ${parentDisplay}` : ''}`,
    null,
    containerDoc(relPath, assetClass, graphText),
    parentDisplay ? [{ name: parentDisplay, kind: 'extends' }] : [],
  );

  const dispatchers = new Set<string>();
  for (const exp of pkg.exports) {
    if (classNameOf(pkg, exp.classIndex) !== 'Function') continue;
    if (isCompilerArtifact(exp.objectName)) continue;
    if (exp.objectName.endsWith('__DelegateSignature')) {
      const name = exp.objectName.slice(0, -'__DelegateSignature'.length);
      dispatchers.add(name);
      add(name, 'event_dispatcher', `event dispatcher ${name} (${assetName})`, 0);
    } else {
      add(exp.objectName, 'blueprint_function', `Blueprint function ${exp.objectName} (${assetName})`, 0);
    }
  }

  for (const v of readBlueprintVariables(buf, pkg)) {
    // dispatchers declare as variables with an mcdelegate pin; their signature
    // function export usually also exists — don't emit twice
    if (v.type === 'mcdelegate' || v.type === 'delegate') {
      if (!dispatchers.has(v.name)) {
        dispatchers.add(v.name);
        add(v.name, 'event_dispatcher', `event dispatcher ${v.name} (${assetName})`, 0);
      }
    } else {
      add(v.name, 'variable', `variable ${v.name}${v.type ? `: ${v.type}` : ''} (${assetName})`, 0);
    }
  }

  return { symbols, imports: [], occurrences: [] };
}

/** Fallback when the ParentClass registry tag is missing: BlueprintGeneratedClass export's super chain. */
function blueprintParentFromExports(pkg: UassetPackage): string | null {
  for (const exp of pkg.exports) {
    if (exp.superIndex === 0) continue;
    const classPath = objectPathOf(pkg, exp.classIndex);
    if (classPath?.endsWith('BlueprintGeneratedClass')) {
      const superPath = objectPathOf(pkg, exp.superIndex);
      if (superPath) return superPath.startsWith('/') ? superPath : `/${superPath}`;
    }
  }
  return null;
}
