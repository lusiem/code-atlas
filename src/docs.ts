import type { DocFormat } from './types.js';

/**
 * Text-only formats: indexed so their *contents* are searchable, never parsed.
 *
 * Deliberately not part of `LANGUAGES`. `languageForPath` feeds the extractor
 * path, which bails when no extractor exists (`indexer.ts`) and would write no
 * file row at all — the file would silently vanish rather than become
 * searchable. Keeping them separate also keeps them out of `LANG_VALUES`, so no
 * tool's `lang` enum offers `markdown` and `ast_query` never claims it can parse
 * one.
 *
 * The point of indexing these is the question no other tool can answer: where a
 * config key, an env var, an error message or a TODO actually lives. On most
 * repos that means package.json, CI workflows, migrations and the README, none
 * of which were visible to any tool before.
 */
const BY_EXTENSION = new Map<string, DocFormat>(
  Object.entries({
    '.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown',
    '.rst': 'restructuredtext', '.txt': 'plaintext',
    '.json': 'json', '.jsonc': 'json', '.json5': 'json',
    '.yaml': 'yaml', '.yml': 'yaml',
    '.toml': 'toml',
    '.ini': 'ini', '.cfg': 'ini', '.conf': 'ini', '.properties': 'ini',
    '.xml': 'xml', '.plist': 'xml', '.csproj': 'msbuild', '.props': 'msbuild', '.targets': 'msbuild',
    '.sql': 'sql',
    '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
    '.ps1': 'powershell', '.psm1': 'powershell',
    '.html': 'html', '.htm': 'html',
    '.css': 'css', '.scss': 'css', '.sass': 'css', '.less': 'css',
    '.proto': 'proto', '.graphql': 'graphql', '.gql': 'graphql',
    '.gradle': 'gradle', '.cmake': 'cmake', '.bzl': 'starlark',
    '.env': 'env',
  } satisfies Record<string, DocFormat>),
);

const BY_BASENAME = new Map<string, DocFormat>(
  Object.entries({
    dockerfile: 'dockerfile',
    makefile: 'makefile',
    gnumakefile: 'makefile',
    'cmakelists.txt': 'cmake',
    procfile: 'config',
    jenkinsfile: 'config',
    gemfile: 'config',
    rakefile: 'config',
    codeowners: 'config',
    'requirements.txt': 'config',
    'go.mod': 'config',
    '.gitattributes': 'config',
    '.editorconfig': 'config',
  } satisfies Record<string, DocFormat>),
);

/**
 * Never indexed for content. These matter more than the include list: a lock
 * file is megabytes of churn with no search value, and it would dominate the
 * candidate set for any query that happens to mention a dependency name.
 */
const NEVER_INDEX = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json',
  'cargo.lock', 'poetry.lock', 'composer.lock', 'gemfile.lock', 'go.sum',
  'pubspec.lock', 'packages.lock.json', 'paket.lock', 'flake.lock',
]);

/**
 * A file whose lines are this long on average is minified, generated, or a data
 * blob. Its content is indexed as one enormous distinct-token set that inflates
 * the index and matches almost any query, and no human is reading line 1 of it.
 * Applies to code as well as docs — a bundled `.js` is the same problem.
 */
const MAX_AVG_LINE_BYTES = 400;

export function docFormatForPath(path: string): DocFormat | undefined {
  const base = (path.split('/').pop() ?? path).toLowerCase();
  if (NEVER_INDEX.has(base)) return undefined;
  const byName = BY_BASENAME.get(base);
  if (byName) return byName;
  // Dockerfile.prod, .env.local, docker-compose.override.yml
  if (base.startsWith('dockerfile')) return 'dockerfile';
  if (base.startsWith('.env')) return 'env';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined; // no extension, or a dotfile we do not know
  return BY_EXTENSION.get(base.slice(dot));
}

/** True when a file should be excluded from content search (not from parsing). */
export function isUnsearchableBlob(source: string): boolean {
  if (source.length === 0) return false;
  let newlines = 1;
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) newlines++;
  return source.length / newlines > MAX_AVG_LINE_BYTES;
}

/** Content search skips lock files by name even when the extension is indexable. */
export function isNeverIndexed(path: string): boolean {
  return NEVER_INDEX.has((path.split('/').pop() ?? path).toLowerCase());
}
