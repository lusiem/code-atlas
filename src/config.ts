import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

const configFileSchema = z
  .object({
    include: z.array(z.string()).default([]),
    exclude: z.array(z.string()).default([]),
    maxFileBytes: z.number().int().positive().default(2_000_000),
    maxAssetFileBytes: z.number().int().positive().default(64_000_000),
    watch: z.boolean().default(true),
    lsp: z
      .object({
        enabled: z.boolean().default(true),
        download: z.boolean().default(true),
        promoteEdges: z.boolean().default(false),
      })
      .partial()
      .default({}),
    embeddings: z
      .object({
        enabled: z.boolean().default(true),
        download: z.boolean().default(true),
        model: z.string().default('code'),
      })
      .partial()
      .default({}),
    history: z
      .object({
        enabled: z.boolean().default(true),
        window: z.string().default('12 months'),
        maxCommits: z.number().int().positive().default(5000),
      })
      .partial()
      .default({}),
    content: z
      .object({ enabled: z.boolean().default(true) })
      .partial()
      .default({}),
  })
  .partial();

export interface AtlasConfig {
  /** Absolute workspace root. */
  root: string;
  /** Extra include globs (on top of language extension detection). Reserved for future use. */
  include: string[];
  /** Extra exclude patterns, .gitignore syntax, relative to root. */
  exclude: string[];
  /** Files larger than this are skipped (generated bundles, minified JS). */
  maxFileBytes: number;
  /** Size cap for binary engine assets (.uasset/.umap), which routinely exceed maxFileBytes. */
  maxAssetFileBytes: number;
  /** Watch the workspace and reindex on change while serving (default true). */
  watch: boolean;
  /**
   * LSP layer: precise answers overlaid on the structural index.
   * promoteEdges (opt-in): background pass that verifies low-confidence call
   * edges against already-running servers, hard-budgeted per pass.
   */
  lsp: { enabled: boolean; download: boolean; promoteEdges: boolean };
  /** Local embedding layer backing semantic_search. model: 'code' | 'fast' | HF id. */
  embeddings: { enabled: boolean; download: boolean; model: string };
  /**
   * Git history cache backing change_coupling and hotspots. Imported in the
   * background at startup; coupling needs a wide window, which is too slow to
   * recompute on a tool-call path.
   */
  history: { enabled: boolean; window: string; maxCommits: number };
  /**
   * Text search over file contents. On by default; the escape hatch is for
   * repos where the extra ~0.3-0.5x index over the corpus is unwelcome.
   */
  content: { enabled: boolean };
  /** Absolute path of the SQLite index. */
  dbPath: string;
  /** Directory holding the index and other per-project state. */
  stateDir: string;
}

export const CONFIG_FILE_NAME = 'code-atlas.json';

export function loadConfig(rootInput: string): AtlasConfig {
  // canonicalize: Windows 8.3 short paths (RUNNER~1) trip a libuv assertion
  // inside fs watching, and symlinked roots would double-report paths
  let root = resolve(rootInput);
  try {
    root = realpathSync.native(root);
  } catch {
    // nonexistent root fails later with a clearer error
  }
  let fileValues: z.infer<typeof configFileSchema> = {};
  const configPath = join(root, CONFIG_FILE_NAME);
  if (existsSync(configPath)) {
    const parsed = configFileSchema.safeParse(JSON.parse(readFileSync(configPath, 'utf8')));
    if (!parsed.success) {
      throw new Error(`Invalid ${CONFIG_FILE_NAME}: ${parsed.error.message}`);
    }
    fileValues = parsed.data;
  }
  const stateDir = join(root, '.code-atlas');
  return {
    root,
    include: fileValues.include ?? [],
    exclude: fileValues.exclude ?? [],
    maxFileBytes: fileValues.maxFileBytes ?? 2_000_000,
    maxAssetFileBytes: fileValues.maxAssetFileBytes ?? 64_000_000,
    watch: fileValues.watch ?? true,
    lsp: {
      enabled: fileValues.lsp?.enabled ?? true,
      download: fileValues.lsp?.download ?? true,
      promoteEdges: fileValues.lsp?.promoteEdges ?? false,
    },
    embeddings: {
      enabled: fileValues.embeddings?.enabled ?? true,
      download: fileValues.embeddings?.download ?? true,
      model: fileValues.embeddings?.model ?? 'code',
    },
    history: {
      enabled: fileValues.history?.enabled ?? true,
      window: fileValues.history?.window ?? '12 months',
      maxCommits: fileValues.history?.maxCommits ?? 5000,
    },
    content: { enabled: fileValues.content?.enabled ?? true },
    stateDir,
    dbPath: join(stateDir, 'index.db'),
  };
}
