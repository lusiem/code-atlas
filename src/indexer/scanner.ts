import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ignoreFactory, { type Ignore } from 'ignore';
import type { AtlasConfig } from '../config.js';
import { assetForPath, isBinaryAssetKind, type AssetInfo } from '../engines/detect.js';
import { docFormatForPath } from '../docs.js';
import { languageForPath } from '../languages.js';
import type { DocFormat, LanguageId } from '../types.js';

export interface ScannedFile {
  /** Path relative to root, forward slashes. */
  relPath: string;
  absPath: string;
  lang: LanguageId;
  size: number;
  mtimeMs: number;
}

export interface ScannedAsset {
  relPath: string;
  absPath: string;
  info: AssetInfo;
  size: number;
  mtimeMs: number;
}

export interface ScannedDoc {
  relPath: string;
  absPath: string;
  format: DocFormat;
  size: number;
  mtimeMs: number;
}

/** A file the sweep saw and deliberately did not index, for index_status. */
export interface SkippedFile {
  relPath: string;
  size: number;
  reason: 'too-large';
}

export interface ScanResult {
  files: ScannedFile[];
  assets: ScannedAsset[];
  docs: ScannedDoc[];
  /**
   * Kept separate from indexing errors: a size skip is a decision, not a
   * failure, but it has to be visible — content search makes "why did it not
   * find that string?" a question people actually ask.
   */
  skipped: SkippedFile[];
}

/** Directories that are never worth indexing, regardless of gitignore. */
export const DEFAULT_IGNORES = [
  '.git/',
  '.hg/',
  '.svn/',
  'node_modules/',
  '.code-atlas/',
  // build outputs
  'dist/',
  'build/',
  'out/',
  'target/',
  'obj/',
  '.next/',
  '.nuxt/',
  'coverage/',
  '__pycache__/',
  '.venv/',
  'venv/',
  '.tox/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.pytest_cache/',
  // IDE state
  '.idea/',
  '.vs/',
  '.vscode/',
  // Unity
  'Library/',
  'Temp/',
  'Logs/',
  'UserSettings/',
  // Unreal
  'Intermediate/',
  'Saved/',
  'DerivedDataCache/',
  'Binaries/',
  // Godot
  '.godot/',
  '.import/',
];

interface MatcherFrame {
  /** Directory (relative to root, '' for root) this matcher's patterns are relative to. */
  base: string;
  ig: Ignore;
}

/**
 * Walks the workspace applying .gitignore semantics (including nested .gitignore
 * files) plus built-in and configured excludes. Returns indexable source files.
 */
export function scanWorkspace(config: AtlasConfig): ScanResult {
  const rootIg = ignoreFactory().add(DEFAULT_IGNORES).add(config.exclude);
  const results: ScannedFile[] = [];
  const assets: ScannedAsset[] = [];
  const docs: ScannedDoc[] = [];
  const skipped: SkippedFile[] = [];
  walk(config.root, '', [{ base: '', ig: rootIg }]);
  results.sort((a, b) => (a.relPath < b.relPath ? -1 : 1));
  assets.sort((a, b) => (a.relPath < b.relPath ? -1 : 1));
  return { files: results, assets, docs, skipped };

  function isIgnored(frames: MatcherFrame[], relPath: string, isDir: boolean): boolean {
    const probe = isDir ? `${relPath}/` : relPath;
    for (const frame of frames) {
      const scoped =
        frame.base === '' ? probe : probe.startsWith(`${frame.base}/`) ? probe.slice(frame.base.length + 1) : null;
      if (scoped !== null && scoped !== '' && frame.ig.ignores(scoped)) return true;
    }
    return false;
  }

  function walk(absDir: string, relDir: string, frames: MatcherFrame[]): void {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return; // unreadable dir: skip
    }

    let localFrames = frames;
    if (entries.some((e) => e.isFile() && e.name === '.gitignore')) {
      try {
        const patterns = readFileSync(join(absDir, '.gitignore'), 'utf8');
        localFrames = [...frames, { base: relDir, ig: ignoreFactory().add(patterns) }];
      } catch {
        // unreadable .gitignore: proceed without it
      }
    }

    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (isIgnored(localFrames, rel, true)) continue;
        walk(join(absDir, entry.name), rel, localFrames);
      } else if (entry.isFile()) {
        const lang = languageForPath(entry.name);
        const asset = assetForPath(entry.name);
        // a doc format only counts when nothing better claims the file
        const doc = lang || asset ? undefined : docFormatForPath(entry.name);
        if (!lang && !asset && !doc) continue;
        if (isIgnored(localFrames, rel, false)) continue;
        const abs = join(absDir, entry.name);
        let stat;
        try {
          stat = statSync(abs);
        } catch {
          continue;
        }
        if ((lang || doc) && stat.size > config.maxFileBytes) {
          // used to be a bare `continue`: no row, no error, nothing in
          // index_status to explain the absence
          skipped.push({ relPath: rel, size: stat.size, reason: 'too-large' });
        }
        if (lang && stat.size <= config.maxFileBytes) {
          results.push({
            relPath: rel,
            absPath: abs,
            lang: lang.id,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        }
        if (doc && stat.size <= config.maxFileBytes) {
          docs.push({ relPath: rel, absPath: abs, format: doc, size: stat.size, mtimeMs: stat.mtimeMs });
        }
        const assetCap = asset && isBinaryAssetKind(asset.kind) ? config.maxAssetFileBytes : config.maxFileBytes;
        if (asset && stat.size <= assetCap) {
          assets.push({ relPath: rel, absPath: abs, info: asset, size: stat.size, mtimeMs: stat.mtimeMs });
        }
      }
    }
  }
}
