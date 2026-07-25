import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db/store.js';
import { extractAssetRefs } from '../src/engines/registry.js';
import { extractUassetIndex, extractUnrealBinaryAsset } from '../src/engines/unreal.js';
import {
  objectPathOf,
  parsePackage,
  readBlueprintVariables,
  readGraphNodeText,
} from '../src/engines/unreal-uasset.js';
import { Indexer } from '../src/indexer/indexer.js';
import { createServer } from '../src/server.js';

// ---------- synthetic package writer (UE 5.3 editor layout) ----------
// Mirrors the on-disk format the reader targets so the parser can be tested
// without multi-MB real fixtures. Real-project fixtures land separately.

function i32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n, 0);
  return b;
}
function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}
function i64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n), 0);
  return b;
}
function fstr(s: string): Buffer {
  if (s === '') return Buffer.alloc(4);
  const bytes = Buffer.from(s, 'utf8');
  return Buffer.concat([i32(bytes.length + 1), bytes, Buffer.alloc(1)]);
}
function fname(index: number, number = 0): Buffer {
  return Buffer.concat([i32(index), i32(number)]);
}
function engineVersion(): Buffer {
  return Buffer.concat([Buffer.alloc(6), u32(0), fstr('++UE5+Release-5.3')]);
}

interface PkgImport {
  cp: number;
  cn: number;
  outer: number;
  obj: number;
}
interface PkgExport {
  cls: number;
  sup: number;
  outer: number;
  obj: number;
  /** Serialized (tagged-property) payload; placed after the header. */
  data?: Buffer;
}
interface PkgSpec {
  names: string[];
  imports: PkgImport[];
  exports: PkgExport[];
  objectPath?: string;
  assetClass?: string;
  tags?: Array<[string, string]>;
  flags?: number;
  ue4?: number;
  ue5?: number;
  tag?: number;
  /** UE 5.6 layout: legacy -9, SavedHash summary, cell tables, modern property tags. */
  modern?: boolean;
}

function buildSummary(
  spec: PkgSpec,
  o: { nameOffset: number; importOffset: number; exportOffset: number; dependsOffset: number; arOffset: number; total: number },
): Buffer {
  const modern = spec.modern ?? false;
  return Buffer.concat([
    u32(spec.tag ?? 0x9e2a83c1),
    i32(modern ? -9 : -8), // LegacyFileVersion
    i32(864), // LegacyUE3Version
    i32(spec.ue4 ?? 522),
    i32(spec.ue5 ?? (modern ? 1017 : 1009)),
    i32(0), // licensee
    // >= PACKAGE_SAVED_HASH: SavedHash + TotalHeaderSize precede custom versions
    ...(modern ? [Buffer.alloc(20), i32(o.total)] : []),
    i32(0), // custom version count
    ...(modern ? [] : [i32(o.total)]),
    fstr('None'), // FolderName
    u32(spec.flags ?? 0),
    i32(spec.names.length),
    i32(o.nameOffset),
    i32(0),
    i32(0), // soft object paths count+offset
    fstr(''), // LocalizationId
    i32(0),
    i32(0), // gatherable text count+offset
    i32(spec.exports.length),
    i32(o.exportOffset),
    i32(spec.imports.length),
    i32(o.importOffset),
    // >= VERSE_CELLS: cell export/import tables; >= METADATA_SERIALIZATION_OFFSET: MetaDataOffset
    ...(modern ? [i32(0), i32(0), i32(0), i32(0), i32(0)] : []),
    i32(o.dependsOffset),
    i32(0),
    i32(0), // soft package refs
    i32(0), // searchable names offset
    i32(0), // thumbnail table offset
    ...(modern ? [] : [Buffer.alloc(16)]), // Guid (replaced by SavedHash in 5.6)
    Buffer.alloc(16), // PersistentGuid
    i32(0), // generations
    engineVersion(),
    engineVersion(),
    u32(0), // compression flags
    i32(0), // compressed chunks
    u32(0), // package source
    i32(0), // additional packages to cook
    i32(o.arOffset),
    i64(0), // bulk data start
  ]);
}

function buildPackage(spec: PkgSpec): Buffer {
  const namesBuf = Buffer.concat(spec.names.map((n) => Buffer.concat([fstr(n), Buffer.alloc(4)])));
  // import record: 28-byte fixed prefix + PackageName FName + bImportOptional = 40
  const importsBuf = Buffer.concat(
    spec.imports.map((im) =>
      Buffer.concat([fname(im.cp), fname(im.cn), i32(im.outer), fname(im.obj), fname(0), u32(0)]),
    ),
  );
  const dependsBuf = Buffer.alloc(4);
  const tags = spec.tags ?? [];
  const arBuf =
    spec.assetClass === undefined
      ? Buffer.concat([i64(0), i32(0)])
      : Buffer.concat([
          i64(0),
          i32(1),
          fstr(spec.objectPath ?? '/Game/Thing'),
          fstr(spec.assetClass),
          i32(tags.length),
          ...tags.map(([k, v]) => Buffer.concat([fstr(k), fstr(v)])),
        ]);
  const dry = buildSummary(spec, { nameOffset: 0, importOffset: 0, exportOffset: 0, dependsOffset: 0, arOffset: 0, total: 0 });
  const nameOffset = dry.length;
  const importOffset = nameOffset + namesBuf.length;
  const exportOffset = importOffset + importsBuf.length;
  // export record: 44-byte fixed prefix + 20 trailing bytes (stride must be discovered, not assumed)
  const EXPORT_STRIDE = 64;
  const dependsOffset = exportOffset + spec.exports.length * EXPORT_STRIDE;
  const arOffset = dependsOffset + dependsBuf.length;
  const total = arOffset + arBuf.length;
  let dataPos = total;
  const dataBufs: Buffer[] = [];
  const exportsBuf = Buffer.concat(
    spec.exports.map((ex) => {
      const data = ex.data ?? Buffer.alloc(0);
      const rec = Buffer.concat([
        i32(ex.cls), i32(ex.sup), i32(0), i32(ex.outer), fname(ex.obj), u32(0),
        i64(data.length), i64(data.length > 0 ? dataPos : 0), Buffer.alloc(20),
      ]);
      if (data.length > 0) {
        dataBufs.push(data);
        dataPos += data.length;
      }
      return rec;
    }),
  );
  const summary = buildSummary(spec, { nameOffset, importOffset, exportOffset, dependsOffset, arOffset, total });
  return Buffer.concat([summary, namesBuf, importsBuf, exportsBuf, dependsBuf, arBuf, ...dataBufs]);
}

// name-table indices for the BP_Enemy fixture
const N = {
  coreUObject: 0, package: 1, engine: 2, class: 3, actor: 4, function: 5, takeDamage: 6,
  bpBasePkg: 7, bpGenClass: 8, bpBaseC: 9, bpEnemyC: 10, cdo: 11, none: 12, blueprint: 13,
  bpEnemy: 14, attack: 15, onDiedSig: 16, ubergraph: 17, newVariables: 18, arrayProperty: 19,
  structProperty: 20, bpVarDesc: 21, nameProperty: 22, varName: 23, varType: 24,
  edGraphPinType: 25, pinCategory: 26, pinSubCategoryObject: 27, objectProperty: 28,
  health: 29, float: 30, target: 31, object: 32,
  k2CallFunction: 33, k2Event: 34, commentNode: 35, nodeComment: 36, strProperty: 37,
  functionReference: 38, eventReference: 39, memberName: 40, memberParent: 41,
  receiveBeginPlay: 42, memberReference: 43,
} as const;

const ENEMY_NAMES = [
  '/Script/CoreUObject', 'Package', '/Script/Engine', 'Class', 'Actor', 'Function', 'TakeDamage',
  '/Game/Blueprints/BP_Base', 'BlueprintGeneratedClass', 'BP_Base_C', 'BP_Enemy_C',
  'Default__BP_Enemy_C', 'None', 'Blueprint', 'BP_Enemy', 'Attack', 'OnDied__DelegateSignature',
  'ExecuteUbergraph_BP_Enemy', 'NewVariables', 'ArrayProperty', 'StructProperty',
  'BPVariableDescription', 'NameProperty', 'VarName', 'VarType', 'EdGraphPinType', 'PinCategory',
  'PinSubCategoryObject', 'ObjectProperty', 'Health', 'float', 'Target', 'object',
  'K2Node_CallFunction', 'K2Node_Event', 'EdGraphNode_Comment', 'NodeComment', 'StrProperty',
  'FunctionReference', 'EventReference', 'MemberName', 'MemberParent', 'ReceiveBeginPlay',
  'MemberReference',
];

/** Pre-5.4 FPropertyTag: name, type, size, arrayIndex, [extras], hasGuid=0, payload. */
function ptag(nameIdx: number, typeIdx: number, payload: Buffer, extras = Buffer.alloc(0)): Buffer {
  return Buffer.concat([fname(nameIdx), fname(typeIdx), i32(payload.length), i32(0), extras, Buffer.alloc(1), payload]);
}
const structExtras = (structIdx: number) => Buffer.concat([fname(structIdx), Buffer.alloc(16)]);

/** 5.4+ FPropertyTypeName node: FName root + recursive inner list. */
function tn(rootIdx: number, ...children: Buffer[]): Buffer {
  return Buffer.concat([fname(rootIdx), i32(children.length), ...children]);
}
/** 5.4+ FPropertyTag: name, type-name tree, size, flags u8 (0), payload — no ArrayIndex. */
function ptagNew(nameIdx: number, typeTree: Buffer, payload: Buffer): Buffer {
  return Buffer.concat([fname(nameIdx), typeTree, i32(payload.length), Buffer.alloc(1), payload]);
}
/** Per-export serialization-control byte (5.4+ versioned objects). */
const CONTROL = Buffer.alloc(1);

/** UBlueprint serial data: NewVariables = [Health: float, Target: BP_Base]. */
function blueprintObjectData(modern: boolean): Buffer {
  // FEdGraphPinType serializes natively: PinCategory, PinSubCategory, PinSubCategoryObject index
  const healthPin = Buffer.concat([fname(N.float), fname(N.none), i32(0)]);
  const targetPin = Buffer.concat([fname(N.object), fname(N.none), i32(-6)]); // import 6: BP_Base_C
  const varTagPair = (nameIdx: number, pin: Buffer): Buffer =>
    modern
      ? Buffer.concat([
          ptagNew(N.varName, tn(N.nameProperty), fname(nameIdx)),
          ptagNew(N.varType, tn(N.structProperty, tn(N.edGraphPinType)), pin),
          fname(N.none),
        ])
      : Buffer.concat([
          ptag(N.varName, N.nameProperty, fname(nameIdx)),
          ptag(N.varType, N.structProperty, pin, structExtras(N.edGraphPinType)),
          fname(N.none),
        ]);
  const el1 = varTagPair(N.health, healthPin);
  const el2 = varTagPair(N.target, targetPin);
  // pre-5.4 arrays of structs carry a redundant inner tag; 5.4+ dropped it
  const innerTag = modern
    ? Buffer.alloc(0)
    : Buffer.concat([
        fname(N.newVariables), fname(N.structProperty), i32(el1.length + el2.length), i32(0),
        structExtras(N.bpVarDesc), Buffer.alloc(1),
      ]);
  const arrayPayload = Buffer.concat([i32(2), innerTag, el1, el2]);
  const arrayTag = modern
    ? ptagNew(N.newVariables, tn(N.arrayProperty, tn(N.structProperty, tn(N.bpVarDesc))), arrayPayload)
    : ptag(N.newVariables, N.arrayProperty, arrayPayload, fname(N.structProperty));
  return Buffer.concat([...(modern ? [CONTROL] : []), arrayTag, fname(N.none)]);
}

/** Graph-node export payloads: a comment bubble, a CallFunction node, an Event node. */
function commentNodeData(text: string, modern: boolean): Buffer {
  const tagBuf = modern
    ? ptagNew(N.nodeComment, tn(N.strProperty), fstr(text))
    : ptag(N.nodeComment, N.strProperty, fstr(text));
  return Buffer.concat([...(modern ? [CONTROL] : []), tagBuf, fname(N.none)]);
}
function memberRefNodeData(refTag: number, memberIdx: number, parentIndex: number, modern: boolean): Buffer {
  const memberRef = modern
    ? Buffer.concat([
        ptagNew(N.memberName, tn(N.nameProperty), fname(memberIdx)),
        ptagNew(N.memberParent, tn(N.objectProperty), i32(parentIndex)),
        fname(N.none),
      ])
    : Buffer.concat([
        ptag(N.memberName, N.nameProperty, fname(memberIdx)),
        ptag(N.memberParent, N.objectProperty, i32(parentIndex)),
        fname(N.none),
      ]);
  const tagBuf = modern
    ? ptagNew(refTag, tn(N.structProperty, tn(N.memberReference)), memberRef)
    : ptag(refTag, N.structProperty, memberRef, structExtras(N.memberReference));
  return Buffer.concat([...(modern ? [CONTROL] : []), tagBuf, fname(N.none)]);
}

/**
 * BP_Enemy: extends BP_Base (native Actor), calls Actor::TakeDamage, has a
 * function Attack, dispatcher OnDied, variables Health/Target, graph nodes
 * (comment + CallFunction + BeginPlay event), plus an ExecuteUbergraph
 * compiler artifact.
 */
function enemyBlueprint(opts: { tags?: boolean; modern?: boolean } = {}): Buffer {
  const modern = opts.modern ?? false;
  const tags = opts.tags ?? true;
  return buildPackage({
    modern,
    names: ENEMY_NAMES,
    imports: [
      { cp: N.coreUObject, cn: N.package, outer: 0, obj: N.engine }, // 1: /Script/Engine
      { cp: N.coreUObject, cn: N.class, outer: -1, obj: N.actor }, // 2: class Actor
      { cp: N.coreUObject, cn: N.function, outer: -2, obj: N.takeDamage }, // 3: Actor.TakeDamage
      { cp: N.coreUObject, cn: N.package, outer: 0, obj: N.bpBasePkg }, // 4: /Game/Blueprints/BP_Base
      { cp: N.coreUObject, cn: N.class, outer: -1, obj: N.bpGenClass }, // 5: class BlueprintGeneratedClass
      { cp: N.engine, cn: N.bpGenClass, outer: -4, obj: N.bpBaseC }, // 6: parent BP class
      { cp: N.coreUObject, cn: N.class, outer: -1, obj: N.blueprint }, // 7: class Blueprint
      { cp: N.coreUObject, cn: N.package, outer: 0, obj: N.coreUObject }, // 8: /Script/CoreUObject
      { cp: N.coreUObject, cn: N.class, outer: -8, obj: N.function }, // 9: class Function
      { cp: N.coreUObject, cn: N.class, outer: -1, obj: N.k2CallFunction }, // 10: class K2Node_CallFunction
      { cp: N.coreUObject, cn: N.class, outer: -1, obj: N.k2Event }, // 11: class K2Node_Event
      { cp: N.coreUObject, cn: N.class, outer: -1, obj: N.commentNode }, // 12: class EdGraphNode_Comment
    ],
    exports: [
      { cls: -5, sup: -6, outer: 0, obj: N.bpEnemyC }, // 1: BP_Enemy_C
      { cls: 1, sup: 0, outer: 0, obj: N.cdo }, // 2: CDO
      { cls: -7, sup: 0, outer: 0, obj: N.bpEnemy, data: blueprintObjectData(modern) }, // 3: UBlueprint
      { cls: -9, sup: 0, outer: 1, obj: N.attack }, // 4: function Attack
      { cls: -9, sup: 0, outer: 1, obj: N.onDiedSig }, // 5: dispatcher signature
      { cls: -9, sup: 0, outer: 1, obj: N.ubergraph }, // 6: compiler artifact
      { cls: -12, sup: 0, outer: 3, obj: N.cdo, data: commentNodeData('Apply damage multiplier here', modern) }, // 7
      { cls: -10, sup: 0, outer: 3, obj: N.cdo, data: memberRefNodeData(N.functionReference, N.takeDamage, -2, modern) }, // 8
      { cls: -11, sup: 0, outer: 3, obj: N.cdo, data: memberRefNodeData(N.eventReference, N.receiveBeginPlay, -2, modern) }, // 9
    ],
    objectPath: '/Game/Blueprints/BP_Enemy',
    assetClass: 'Blueprint',
    tags: tags
      ? [
          ['ParentClass', "BlueprintGeneratedClass'/Game/Blueprints/BP_Base.BP_Base_C'"],
          ['NativeParentClass', "Class'/Script/Engine.Actor'"],
          ['BlueprintType', 'BPTYPE_Normal'],
        ]
      : [],
  });
}

/** Minimal package that just references /Game/Blueprints/BP_Enemy. */
function referencingPackage(assetClass: string): Buffer {
  return buildPackage({
    names: ['/Script/CoreUObject', 'Package', '/Game/Blueprints/BP_Enemy', 'Thing_C'],
    imports: [{ cp: 0, cn: 1, outer: 0, obj: 2 }],
    exports: [{ cls: 0, sup: 0, outer: 0, obj: 3 }],
    assetClass,
  });
}

/** Blueprint whose parent is the native AActor (engine-edge fixture). */
function nativeParentBlueprint(): Buffer {
  return buildPackage({
    names: ['/Script/CoreUObject', 'Package', '/Script/Engine', 'Class', 'Actor', 'BP_Widget_C'],
    imports: [
      { cp: 0, cn: 1, outer: 0, obj: 2 },
      { cp: 0, cn: 3, outer: -1, obj: 4 },
    ],
    exports: [{ cls: -2, sup: 0, outer: 0, obj: 5 }],
    objectPath: '/Game/UI/BP_Widget',
    assetClass: 'Blueprint',
    tags: [
      ['ParentClass', "Class'/Script/Engine.Actor'"],
      ['NativeParentClass', "Class'/Script/Engine.Actor'"],
    ],
  });
}

// ---------- parser unit tests ----------

describe('uasset package reader', () => {
  const buf = enemyBlueprint();

  it('parses summary, names, imports, exports, and registry tags', () => {
    const result = parsePackage(buf);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const pkg = result.pkg;
    expect(pkg.summary.fileVersionUE4).toBe(522);
    expect(pkg.summary.fileVersionUE5).toBe(1009);
    expect(pkg.names).toContain('TakeDamage');
    expect(pkg.imports).toHaveLength(12);
    expect(pkg.imports[1]).toMatchObject({ className: 'Class', objectName: 'Actor' });
    expect(pkg.exports).toHaveLength(9);
    expect(pkg.exports[0]).toMatchObject({ objectName: 'BP_Enemy_C', superIndex: -6 });
    expect(pkg.assetClass).toBe('Blueprint');
    expect(pkg.tags.get('BlueprintType')).toBe('BPTYPE_Normal');
  });

  it('reads comments and member references from graph-node exports', () => {
    const result = parsePackage(buf);
    if (!result.ok) throw new Error('parse failed');
    const gt = readGraphNodeText(buf, result.pkg);
    expect(gt.comments).toEqual(['Apply damage multiplier here']);
    expect(gt.memberRefs).toContainEqual({
      node: 'K2Node_CallFunction',
      ref: 'FunctionReference',
      name: 'TakeDamage',
      parent: '/Script/Engine.Actor',
    });
    expect(gt.memberRefs).toContainEqual(
      expect.objectContaining({ ref: 'EventReference', name: 'ReceiveBeginPlay' }),
    );
  });

  it('reads member variables from the UBlueprint NewVariables property', () => {
    const result = parsePackage(buf);
    if (!result.ok) throw new Error('parse failed');
    expect(readBlueprintVariables(buf, result.pkg)).toEqual([
      { name: 'Health', type: 'float' },
      { name: 'Target', type: 'BP_Base' }, // PinSubCategoryObject with the _C suffix stripped
    ]);
  });

  it('resolves FPackageIndex object paths through outer chains', () => {
    const result = parsePackage(buf);
    if (!result.ok) throw new Error('parse failed');
    expect(objectPathOf(result.pkg, -2)).toBe('/Script/Engine.Actor');
    expect(objectPathOf(result.pkg, -3)).toBe('/Script/Engine.Actor.TakeDamage');
    expect(objectPathOf(result.pkg, -6)).toBe('/Game/Blueprints/BP_Base.BP_Base_C');
    expect(objectPathOf(result.pkg, 1)).toBe('BP_Enemy_C');
    expect(objectPathOf(result.pkg, 0)).toBeNull();
  });

  it('rejects non-package and cooked input with reasons', () => {
    expect(parsePackage(Buffer.from('not a uasset at all, just text'))).toMatchObject({
      ok: false,
      reason: 'not-uasset',
    });
    const swapped = Buffer.from(buf);
    swapped.writeUInt32LE(0xc1832a9e, 0);
    expect(parsePackage(swapped)).toMatchObject({ ok: false, reason: 'cooked' });
    expect(parsePackage(buildPackage({ names: [], imports: [], exports: [], flags: 0x80000000 }))).toMatchObject(
      { ok: false, reason: 'cooked' }, // PKG_FilterEditorOnly
    );
    expect(parsePackage(buildPackage({ names: [], imports: [], exports: [], ue4: 0, ue5: 0 }))).toMatchObject(
      { ok: false, reason: 'cooked' }, // unversioned
    );
  });

  it('never throws on truncated or corrupt buffers', () => {
    const full = parsePackage(buf);
    if (!full.ok) throw new Error('parse failed');
    // the reader needs every byte up through the last export record's 44-byte
    // prefix (trailing per-version fields are skipped); beyond that, truncation
    // only cuts the asset-registry block, which degrades to empty tags
    const hardFloor = full.pkg.summary.exportOffset + (full.pkg.exports.length - 1) * 64 + 44;
    for (let len = 0; len <= buf.length; len += 7) {
      const r = parsePackage(buf.subarray(0, len));
      if (len < hardFloor) expect(r.ok).toBe(false);
    }
    for (let seed = 0; seed < 20; seed++) {
      const junk = Buffer.alloc(4096);
      for (let i = 0; i < junk.length; i++) junk[i] = (i * 31 + seed * 17) & 0xff;
      junk.writeUInt32LE(0x9e2a83c1, 0); // valid tag, garbage body
      expect(parsePackage(junk).ok).toBe(false);
    }
  });
});

// layout fixes below were validated against a real UE 5.6 project (1763/1764
// assets parsing); this block keeps the 5.6 shape covered synthetically
describe('uasset package reader (UE 5.6 layout)', () => {
  const buf = enemyBlueprint({ modern: true });

  it('parses the SavedHash summary, cell tables, and modern property tags', () => {
    const result = parsePackage(buf);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pkg.summary.fileVersionUE5).toBe(1017);
    expect(result.pkg.exports).toHaveLength(9);
    expect(result.pkg.tags.get('BlueprintType')).toBe('BPTYPE_Normal');
    expect(readBlueprintVariables(buf, result.pkg)).toEqual([
      { name: 'Health', type: 'float' },
      { name: 'Target', type: 'BP_Base' },
    ]);
    const gt = readGraphNodeText(buf, result.pkg);
    expect(gt.comments).toEqual(['Apply damage multiplier here']);
    expect(gt.memberRefs).toContainEqual(
      expect.objectContaining({ ref: 'FunctionReference', name: 'TakeDamage' }),
    );
  });

  it('extracts the same symbols as the pre-5.4 layout', () => {
    const { extraction } = extractUassetIndex('uasset', 'Content/BP_Enemy.uasset', buf);
    const kinds = extraction!.symbols.map((s) => `${s.kind}:${s.name}`);
    expect(kinds).toContain('blueprint_function:Attack');
    expect(kinds).toContain('event_dispatcher:OnDied');
    expect(kinds).toContain('variable:Health');
  });

  it('never throws on truncation of the 5.6 layout', () => {
    for (let len = 0; len <= buf.length; len += 11) parsePackage(buf.subarray(0, len));
  });
});

// ---------- ref extraction ----------

describe('extractUnrealBinaryAsset', () => {
  it('emits asset class, parent class, asset/class/function refs', () => {
    const refs = extractUnrealBinaryAsset('uasset', enemyBlueprint());
    expect(refs).toContainEqual({ targetKind: 'asset_class', target: 'Blueprint', detail: 'BPTYPE_Normal' });
    expect(refs).toContainEqual({
      targetKind: 'parent_class',
      target: '/Game/Blueprints/BP_Base.BP_Base_C',
      detail: 'Actor',
    });
    expect(refs).toContainEqual({ targetKind: 'asset', target: '/Game/Blueprints/BP_Base', detail: null });
    expect(refs).toContainEqual({ targetKind: 'class', target: 'Actor', detail: '/Script/Engine' });
    expect(refs).toContainEqual({ targetKind: 'call_function', target: 'TakeDamage', detail: '/Script/Engine.Actor' });
    expect(refs).toContainEqual({
      targetKind: 'handles_event',
      target: 'ReceiveBeginPlay',
      detail: '/Script/Engine.Actor',
    });
    // module packages are not asset refs
    expect(refs.filter((r) => r.targetKind === 'asset' && r.target.startsWith('/Script/'))).toHaveLength(0);
  });

  it('falls back to the export super chain when registry tags are missing', () => {
    const refs = extractUnrealBinaryAsset('uasset', enemyBlueprint({ tags: false }));
    expect(refs).toContainEqual({
      targetKind: 'parent_class',
      target: '/Game/Blueprints/BP_Base.BP_Base_C',
      detail: null,
    });
  });

  it('records parse failures as a parse_error ref', () => {
    expect(extractUnrealBinaryAsset('uasset', Buffer.from('garbage'))).toEqual([
      { targetKind: 'parse_error', target: 'not-uasset', detail: null },
    ]);
  });

  it('receives Buffer sources routed by the engine registry', () => {
    const refs = extractAssetRefs({ kind: 'uasset', engine: 'unreal' }, 'Content/BP.uasset', enemyBlueprint());
    expect(refs.some((r) => r.targetKind === 'asset_class')).toBe(true);
  });
});

describe('blueprint symbol extraction', () => {
  it('emits container, functions, dispatchers, and variables as symbols', () => {
    const { extraction } = extractUassetIndex('uasset', 'Content/Blueprints/BP_Enemy.uasset', enemyBlueprint());
    expect(extraction).not.toBeNull();
    const syms = extraction!.symbols;
    expect(syms[0]).toMatchObject({
      name: 'BP_Enemy',
      kind: 'class',
      signature: 'Blueprint BP_Enemy : BP_Base',
      bases: [{ name: 'BP_Base', kind: 'extends' }],
    });
    expect(syms).toContainEqual(
      expect.objectContaining({ name: 'Attack', kind: 'blueprint_function', parentIndex: 0 }),
    );
    expect(syms).toContainEqual(expect.objectContaining({ name: 'OnDied', kind: 'event_dispatcher' }));
    expect(syms).toContainEqual(
      expect.objectContaining({ name: 'Health', kind: 'variable', signature: 'variable Health: float (BP_Enemy)' }),
    );
    expect(syms).toContainEqual(expect.objectContaining({ name: 'Target', kind: 'variable' }));
    // compiler artifacts and raw dispatcher signatures stay out of search
    expect(syms.some((s) => s.name.startsWith('ExecuteUbergraph'))).toBe(false);
    expect(syms.some((s) => s.name.includes('__DelegateSignature'))).toBe(false);
    // graph text lands on the container doc for FTS
    expect(syms[0]!.docComment).toContain('Apply damage multiplier here');
    expect(syms[0]!.docComment).toContain('handles events: ReceiveBeginPlay');
  });

  it('emits one embeddable chunk per synthetic symbol', () => {
    const { extraction, chunks } = extractUassetIndex('uasset', 'Content/BP_Enemy.uasset', enemyBlueprint());
    expect(chunks).toHaveLength(extraction!.symbols.length);
    expect(chunks[0]!.content).toContain('Apply damage multiplier here');
  });

  it('produces no extraction for non-Blueprint packages and .umap', () => {
    expect(extractUassetIndex('uasset', 'Content/T.uasset', referencingPackage('Texture2D')).extraction).toBeNull();
    expect(extractUassetIndex('umap', 'Content/L.umap', referencingPackage('World')).extraction).toBeNull();
  });
});

// ---------- end-to-end: index a synthetic unreal project ----------

describe('unreal .uasset end-to-end', () => {
  let root: string;
  let client: Client;
  let store: Store;
  let indexer: Indexer;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'atlas-uasset-'));
    writeFileSync(join(root, 'Game.uproject'), JSON.stringify({ Modules: [{ Name: 'Game', Type: 'Runtime' }] }));
    mkdirSync(join(root, 'Content', 'Blueprints'), { recursive: true });
    mkdirSync(join(root, 'Content', 'Maps'), { recursive: true });
    writeFileSync(join(root, 'Content', 'Blueprints', 'BP_Enemy.uasset'), enemyBlueprint());
    writeFileSync(join(root, 'Content', 'Blueprints', 'BP_Child.uasset'), referencingPackage('Blueprint'));
    writeFileSync(join(root, 'Content', 'Maps', 'TestLevel.umap'), referencingPackage('World'));
    const cookedFlag = buildPackage({ names: [], imports: [], exports: [], flags: 0x80000000 });
    writeFileSync(join(root, 'Content', 'Cooked.uasset'), cookedFlag);
    mkdirSync(join(root, 'Content', 'UI'), { recursive: true });
    writeFileSync(join(root, 'Content', 'UI', 'BP_Widget.uasset'), nativeParentBlueprint());
    mkdirSync(join(root, 'Source', 'Game'), { recursive: true });
    writeFileSync(
      join(root, 'Source', 'Game', 'MyActor.h'),
      'class AActor {\npublic:\n  void TakeDamage();\n};\n',
    );

    const config = loadConfig(root);
    store = new Store(':memory:');
    indexer = new Indexer(config, store);
    await indexer.run();
    const server = createServer({ config, store, indexer });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(() => {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function callText(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ type: string; text: string }>;
    return content.map((c) => c.text).join('\n');
  }

  it('indexes .uasset/.umap as unreal assets with refs', () => {
    const asset = store.getAssetByPath('Content/Blueprints/BP_Enemy.uasset');
    expect(asset).toMatchObject({ engine: 'unreal', kind: 'uasset' });
    const refs = store.refsForAsset(asset!.id);
    expect(refs.some((r) => r.targetKind === 'parent_class')).toBe(true);
    expect(store.getAssetByPath('Content/Maps/TestLevel.umap')).toMatchObject({ kind: 'umap' });
  });

  it('records cooked assets with a parse_error ref instead of failing', () => {
    const cooked = store.getAssetByPath('Content/Cooked.uasset');
    expect(cooked).toBeDefined();
    expect(store.refsForAsset(cooked!.id)).toEqual([{ targetKind: 'parse_error', target: 'cooked', detail: null }]);
  });

  it('find_asset_references maps workspace paths onto the /Game/ mount', async () => {
    const out = await callText('find_asset_references', { target: 'Content/Blueprints/BP_Enemy.uasset' });
    expect(out).toContain('Content/Blueprints/BP_Child.uasset (unreal uasset)  asset: /Game/Blueprints/BP_Enemy');
    expect(out).toContain('Content/Maps/TestLevel.umap (unreal umap)  asset: /Game/Blueprints/BP_Enemy');
    // /Game/ path form works directly too
    const direct = await callText('find_asset_references', { target: '/Game/Blueprints/BP_Enemy' });
    expect(direct).toContain('BP_Child.uasset');
  });

  it('surfaces uasset counts in project_overview', async () => {
    const overview = await callText('project_overview');
    expect(overview).toMatch(/unreal: .*4 uasset.*1 umap|unreal: .*1 umap.*4 uasset/);
  });

  it('does not re-index unchanged binary assets on a second sweep', async () => {
    const before = store.getAssetByPath('Content/Blueprints/BP_Enemy.uasset')!.id;
    await indexer.run();
    // replaceAsset would delete + reinsert under a fresh id
    expect(store.getAssetByPath('Content/Blueprints/BP_Enemy.uasset')!.id).toBe(before);
  });

  it('finds blueprint functions, dispatchers, and variables via search_symbols', async () => {
    const fn = await callText('search_symbols', { query: 'Attack', kind: 'blueprint_function' });
    expect(fn).toContain('Content/Blueprints/BP_Enemy.uasset');

    const disp = await callText('search_symbols', { query: 'OnDied', kind: 'event_dispatcher' });
    expect(disp).toContain('BP_Enemy.uasset');

    const vars = await callText('search_symbols', { query: 'Health', kind: 'variable', lang: 'uasset' });
    expect(vars).toContain('BP_Enemy.uasset');

    const byAsset = await callText('search_symbols', { query: 'BP_Enemy' });
    expect(byAsset).toContain('class BP_Enemy');
  });

  it('renders a blueprint outline instead of binary garbage', async () => {
    const outline = await callText('get_file_outline', { path: 'Content/Blueprints/BP_Enemy.uasset' });
    expect(outline).toContain('BP_Enemy');
    expect(outline).toContain('Attack');
    expect(outline).toContain('OnDied');

    const rows = store.searchSymbols('OnDied', { limit: 5, offset: 0 });
    const info = await callText('get_symbol_info', { symbol_id: rows[0]!.id, include_source: true });
    expect(info).toContain('binary asset');
    expect(info).not.toMatch(/�/); // no mojibake from reading the binary as text
  });

  it('links blueprints into the C++ graph with engine-provenance edges', async () => {
    const sub = await callText('type_hierarchy', { name: 'AActor', direction: 'sub' });
    expect(sub).toContain('BP_Widget');

    const callers = await callText('call_hierarchy', { name: 'TakeDamage', direction: 'in' });
    expect(callers).toContain('BP_Enemy');
  });

  it('full-text searches graph comments via the container doc', async () => {
    const hits = await callText('search_symbols', { query: 'damage multiplier' });
    expect(hits).toContain('BP_Enemy');
  });

  it('answers "who handles this event" through handles_event refs', async () => {
    const out = await callText('find_asset_references', { target: 'ReceiveBeginPlay' });
    expect(out).toContain('BP_Enemy.uasset');
    expect(out).toContain('handles_event');
  });

  it('keeps synthetic file rows across sweeps and drops them with the asset', async () => {
    await indexer.run();
    await indexer.run();
    expect(store.getFileByPath('Content/Blueprints/BP_Enemy.uasset')).toBeDefined();

    rmSync(join(root, 'Content', 'Blueprints', 'BP_Child.uasset'));
    await indexer.applyChanges(['Content/Blueprints/BP_Child.uasset']);
    expect(store.getAssetByPath('Content/Blueprints/BP_Child.uasset')).toBeUndefined();
    expect(store.getFileByPath('Content/Blueprints/BP_Child.uasset')).toBeUndefined();
  });
});

describe('maxAssetFileBytes cap', () => {
  it('skips binary assets over the configured cap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-uasset-cap-'));
    try {
      writeFileSync(join(root, 'code-atlas.json'), JSON.stringify({ maxAssetFileBytes: 64 }));
      writeFileSync(join(root, 'Big.uasset'), enemyBlueprint());
      const store = new Store(':memory:');
      const indexer = new Indexer(loadConfig(root), store);
      await indexer.run();
      expect(store.getAssetByPath('Big.uasset')).toBeUndefined();
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
