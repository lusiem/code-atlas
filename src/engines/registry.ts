import type { AssetRefInsert } from '../db/store.js';
import { type AssetInfo, isBinaryAssetKind } from './detect.js';
import { extractGodotAsset } from './godot.js';
import { extractUnityAsset } from './unity.js';
import { extractUnrealAsset, extractUnrealBinaryAsset } from './unreal.js';

/**
 * Index-time ref extraction for one asset file. Unknown engines yield nothing.
 * Binary asset kinds arrive as Buffers; everything else as utf8 text.
 */
export function extractAssetRefs(info: AssetInfo, relPath: string, source: string | Buffer): AssetRefInsert[] {
  if (isBinaryAssetKind(info.kind)) {
    return Buffer.isBuffer(source) ? extractUnrealBinaryAsset(info.kind, source) : [];
  }
  const text = typeof source === 'string' ? source : source.toString('utf8');
  switch (info.engine) {
    case 'godot':
      return extractGodotAsset(info.kind, text);
    case 'unity':
      return extractUnityAsset(info.kind, relPath, text);
    case 'unreal':
      return extractUnrealAsset(info.kind, text);
  }
}
