/** Canonical language identifiers. Must match grammars/tree-sitter-<id>.wasm filenames. */
export type LanguageId =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'python'
  | 'c'
  | 'cpp'
  | 'rust'
  | 'go'
  | 'java'
  | 'kotlin'
  | 'c_sharp'
  | 'gdscript'
  | 'php'
  | 'ruby'
  | 'lua'
  | 'solidity'
  | 'zig'
  | 'nix'
  | 'swift'
  | 'scala'
  | 'dart'
  | 'terraform'
  | 'pascal'
  | 'vue'
  | 'svelte';

/**
 * Languages a `files` row may carry: real grammars plus synthetic entries for
 * non-source files that still contribute symbols (Unreal Blueprint assets).
 * Synthetic entries must NOT appear in LANGUAGES — the scanner/extractor never
 * routes them; their rows are written by the asset pipeline.
 */
/**
 * Formats indexed for their text only — no parser, no symbols. Kept out of
 * `LANGUAGES` on purpose: `languageForPath` routes into the extractor path,
 * which bails when no extractor exists and would write no file row at all.
 */
export type DocFormat =
  | 'markdown' | 'restructuredtext' | 'plaintext'
  | 'json' | 'yaml' | 'toml' | 'ini' | 'xml'
  | 'sql' | 'shell' | 'powershell' | 'dockerfile' | 'makefile' | 'cmake'
  | 'html' | 'css' | 'proto' | 'graphql' | 'gradle' | 'msbuild' | 'starlark'
  | 'env' | 'config';

export type FileLang = LanguageId | 'uasset' | DocFormat;

/** `doc` rows carry text for search_content and nothing else. */
export type FileKind = 'code' | 'doc';

export type SymbolKind =
  | 'function'
  | 'method'
  | 'constructor'
  | 'class'
  | 'interface'
  | 'trait'
  | 'struct'
  | 'enum'
  | 'enum_member'
  | 'type_alias'
  | 'variable'
  | 'constant'
  | 'property'
  | 'field'
  | 'namespace'
  | 'module'
  | 'signal'
  | 'macro'
  | 'impl'
  // Unreal Blueprint members (synthetic 'uasset' files)
  | 'blueprint_function'
  | 'event_dispatcher';

/** How a type relates to a base named in its declaration. */
export type BaseKind = 'extends' | 'implements';

export interface SymbolBase {
  name: string;
  kind: BaseKind;
}

/**
 * Position convention everywhere in this codebase and the database:
 * lines are 1-based (matches editors and `path:line` links), columns are 0-based.
 */
export interface ExtractedSymbol {
  name: string;
  kind: SymbolKind;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  /** Declaration header without the body, single-line collapsed. */
  signature: string | null;
  docComment: string | null;
  /** Index into the extraction's symbols array of the enclosing symbol, or null. */
  parentIndex: number | null;
  isExported: boolean;
  /** Names this type declares as bases (extends/implements), unresolved. */
  bases: SymbolBase[];
}

export interface ExtractedImport {
  /** Raw module specifier as written: './util', 'react', 'os.path'. */
  specifier: string;
  /** Names bound by the import; empty for namespace/side-effect imports. */
  names: string[];
  startLine: number;
}

export type OccurrenceRole = 'ref' | 'call' | 'write' | 'import';

export type EdgeKind = 'calls' | 'imports' | 'extends' | 'implements' | 'overrides' | 'attaches';

export type EdgeProvenance = 'index' | 'lsp' | 'engine';

export interface ExtractedOccurrence {
  name: string;
  role: OccurrenceRole;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

export interface FileExtraction {
  symbols: ExtractedSymbol[];
  imports: ExtractedImport[];
  occurrences: ExtractedOccurrence[];
}

/** Web frameworks with route extraction. Open set — stored as TEXT. */
export type FrameworkId =
  | 'express' | 'fastify' | 'nestjs' | 'fastapi' | 'flask' | 'django'
  // file-convention routing (extracted from paths, not source — see frameworks/fileroutes.ts)
  | 'nextjs' | 'sveltekit' | 'nuxt' | 'remix';

export interface ExtractedRoute {
  framework: FrameworkId;
  /** HTTP verb uppercased, or USE (mounts/middleware), ANY, WS. */
  method: string;
  /** Path as written in source, including :params / <converters> / {params}. */
  path: string;
  /** Router/controller prefix joined when derivable in-file, else null. */
  fullPath: string | null;
  /** 1-based line of the route declaration. */
  startLine: number;
  /**
   * Line of the handler definition when the handler is positional (a decorated
   * function/method) — resolved to a symbol id at insert time. Null for
   * anonymous/inline or by-name handlers.
   */
  handlerLine: number | null;
  /** Raw handler name when known but not positional (Express fn refs, Django dotted). */
  handlerName: string | null;
  /** JSON: middleware, blueprint/router variable, mounts — framework-specific. */
  detail: string | null;
}

/** A route row as returned from the database. */
export interface RouteRow {
  id: number;
  framework: FrameworkId;
  method: string;
  path: string;
  fullPath: string | null;
  filePath: string;
  startLine: number;
  handlerSymbolId: number | null;
  handlerName: string | null;
  detail: string | null;
}

/** A symbol row as stored/returned from the database. */
export interface SymbolRow {
  id: number;
  fileId: number;
  path: string;
  lang: FileLang;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  signature: string | null;
  docComment: string | null;
  parentSymbolId: number | null;
  isExported: boolean;
}
