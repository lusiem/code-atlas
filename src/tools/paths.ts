/**
 * Path helpers shared by the tools that reason about directory structure.
 * Paths here are always root-relative with forward slashes (the house convention).
 */

/** Directory containing a file; '' for a file at the root. */
export function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

/**
 * The first `depth` segments of a file's directory — the bucket a file rolls up
 * into when the tree is rendered at that depth. `''` when the file sits at the
 * root, so root-level files group together instead of vanishing.
 */
export function dirAtDepth(path: string, depth: number): string {
  const dir = dirOf(path);
  if (dir === '') return '';
  const parts = dir.split('/');
  return parts.slice(0, Math.max(1, depth)).join('/');
}

/** Every ancestor directory of a path, nearest last: ['src', 'src/tools']. */
export function ancestorDirs(path: string): string[] {
  const dir = dirOf(path);
  if (dir === '') return [];
  const parts = dir.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/**
 * Generated/vendored code, by path convention. Ranking it alongside hand-written
 * source is actively misleading: a protobuf output directory has enormous fan-in
 * and tells a reader nothing about the architecture.
 *
 * Convention-based and therefore incomplete — it is used to label and de-rank,
 * never to hide.
 */
const GENERATED_SEGMENT = new RegExp(
  '(^|/)(' +
    [
      'node_modules', 'vendor', 'third_party', 'thirdparty', 'external', 'externals',
      'generated', 'gen', '__generated__', 'autogen', 'auto_generated',
      'dist', 'build', 'out', 'target', 'bin', 'obj',
      'migrations', 'proto', 'protos', 'pb', 'swagger', 'openapi',
      'Intermediate', 'DerivedDataCache', 'Binaries', 'Saved',
    ].join('|') +
    ')(/|$)',
);

const GENERATED_FILE = /\.(pb|generated|g|designer|min)\.[^./]+$|_pb2?\.py$|\.d\.ts$/i;

export function isGeneratedPath(path: string): boolean {
  return GENERATED_SEGMENT.test(path) || GENERATED_FILE.test(path);
}
