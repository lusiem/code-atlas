/**
 * Reader for uncooked (editor) Unreal Engine package headers: .uasset/.umap.
 *
 * Parses FPackageFileSummary, the FName table, import/export tables, and the
 * asset-registry tag block — enough to know what an asset is (class, parent
 * class), what it references (other assets, C++ classes and functions), and
 * which exports exist (Blueprint functions, graphs). Export property data is
 * deliberately not deserialized here.
 *
 * Targets UE 5.3+; older 5.x parses best-effort because every table is located
 * via summary offsets and per-record strides are computed from neighboring
 * offsets, not hardcoded. Cooked packages (PKG_FilterEditorOnly / unversioned)
 * are rejected with a reason — their layout differs and editor data is
 * stripped anyway. Malformed input yields an error result, never a throw.
 */

const PACKAGE_FILE_TAG = 0x9e2a83c1;
const PACKAGE_FILE_TAG_SWAPPED = 0xc1832a9e;
const PKG_FILTER_EDITOR_ONLY = 0x80000000;

// FileVersionUE4 thresholds (frozen at 522 since UE5; gates kept for old 5.x/4.x best-effort)
const VER_UE4_NAME_HASHES_SERIALIZED = 504;
const VER_UE4_TEMPLATE_INDEX_IN_COOKED_EXPORTS = 508;
const VER_UE4_64BIT_EXPORTMAP_SERIALSIZES = 511;
const VER_UE4_ADDED_PACKAGE_SUMMARY_LOCALIZATION_ID = 516;
const VER_UE4_NON_OUTER_PACKAGE_IMPORT = 520;
const VER_UE4_SERIALIZE_TEXT_IN_PACKAGES = 459;
const VER_UE4_ADD_STRING_ASSET_REFERENCES_MAP = 384;
const VER_UE4_ADDED_SEARCHABLE_NAMES = 510;
const VER_UE4_ADDED_PACKAGE_OWNER = 518;
const VER_UE4_NON_OUTER_PACKAGE_IMPORT_VERSION = 520; // OwnerPersistentGuid removed here
const UE5_PROPERTY_TAG_EXTENSION = 1011; // per-object serialization-control byte
const VER_UE4_ENGINE_VERSION_OBJECT = 336;
const VER_UE4_PACKAGE_SUMMARY_HAS_COMPATIBLE_ENGINE_VERSION = 444;

// FileVersionUE5 thresholds
const UE5_ADD_SOFTOBJECTPATH_LIST = 1008;
const UE5_OPTIONAL_RESOURCES = 1003;
const UE5_PROPERTY_TAG_COMPLETE_TYPE_NAME = 1012;
const UE5_METADATA_SERIALIZATION_OFFSET = 1014; // 5.6: MetaDataOffset in summary
const UE5_VERSE_CELLS = 1015; // 5.6: cell import/export tables in summary
const UE5_PACKAGE_SAVED_HASH = 1016; // 5.6: SavedHash+TotalHeaderSize moved up, Guid removed

const MAX_STRING_BYTES = 1_000_000;
const MAX_TABLE_COUNT = 2_000_000;

export interface UassetName {
  /** Index into the name table. */
  index: number;
  /** FName instance number; 0 = plain, n>0 renders as `Name_{n-1}`. */
  number: number;
}

export interface UassetImport {
  classPackage: string;
  className: string;
  outerIndex: number;
  objectName: string;
}

export interface UassetExport {
  classIndex: number;
  superIndex: number;
  outerIndex: number;
  objectName: string;
  serialSize: number;
  serialOffset: number;
}

export interface UassetSummary {
  fileVersionUE4: number;
  fileVersionUE5: number;
  packageFlags: number;
  nameCount: number;
  nameOffset: number;
  exportCount: number;
  exportOffset: number;
  importCount: number;
  importOffset: number;
  dependsOffset: number;
  assetRegistryDataOffset: number;
  totalHeaderSize: number;
}

export interface UassetPackage {
  summary: UassetSummary;
  names: string[];
  imports: UassetImport[];
  exports: UassetExport[];
  /** Asset-registry tags of the primary asset object (ParentClass, BlueprintType, FiB, …). */
  tags: Map<string, string>;
  /** ObjectClassName of the primary asset-registry object (e.g. "Blueprint", "World"). */
  assetClass: string | null;
}

export type UassetParseResult =
  | { ok: true; pkg: UassetPackage }
  | { ok: false; reason: 'not-uasset' | 'cooked' | 'malformed' };

class ParseError extends Error {}

export class Reader {
  pos = 0;
  constructor(private readonly buf: Buffer) {}

  seek(pos: number): void {
    if (pos < 0 || pos > this.buf.length) throw new ParseError(`seek out of range: ${pos}`);
    this.pos = pos;
  }

  private need(n: number): void {
    if (this.pos + n > this.buf.length) throw new ParseError(`read past end at ${this.pos}+${n}`);
  }

  /** New Reader over the same buffer, positioned at `pos`. */
  at(pos: number): Reader {
    const r = new Reader(this.buf);
    r.seek(pos);
    return r;
  }

  u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }

  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  i64(): number {
    this.need(8);
    const v = this.buf.readBigInt64LE(this.pos);
    this.pos += 8;
    return Number(v);
  }

  skip(n: number): void {
    this.need(n);
    this.pos += n;
  }

  /** Unreal FString: i32 length; >0 ANSI incl. NUL, <0 UTF-16LE char count incl. NUL. */
  fstring(): string {
    const len = this.i32();
    if (len === 0) return '';
    if (len > 0) {
      if (len > MAX_STRING_BYTES) throw new ParseError(`string too long: ${len}`);
      this.need(len);
      const s = this.buf.toString('utf8', this.pos, this.pos + len - 1);
      this.pos += len;
      return s;
    }
    const chars = -len;
    if (chars * 2 > MAX_STRING_BYTES) throw new ParseError(`string too long: ${chars}`);
    this.need(chars * 2);
    const s = this.buf.toString('utf16le', this.pos, this.pos + (chars - 1) * 2);
    this.pos += chars * 2;
    return s;
  }

  fname(): UassetName {
    return { index: this.i32(), number: this.i32() };
  }
}

function resolveName(names: string[], n: UassetName): string {
  const base = names[n.index];
  if (base === undefined) throw new ParseError(`name index out of range: ${n.index}`);
  return n.number > 0 ? `${base}_${n.number - 1}` : base;
}

function checkedCount(n: number, what: string): number {
  if (n < 0 || n > MAX_TABLE_COUNT) throw new ParseError(`implausible ${what} count: ${n}`);
  return n;
}

function readEngineVersion(r: Reader): void {
  r.skip(2 + 2 + 2 + 4); // major, minor, patch, changelist
  r.fstring(); // branch
}

/** Reads the summary fields up to AssetRegistryDataOffset; later fields are unneeded. */
export function readSummary(r: Reader): UassetSummary | { reason: 'not-uasset' | 'cooked' } {
  const tag = r.u32();
  if (tag !== PACKAGE_FILE_TAG) {
    // swapped tag = cooked-for-other-endian platform; anything else isn't a package
    return { reason: tag === PACKAGE_FILE_TAG_SWAPPED ? 'cooked' : 'not-uasset' };
  }
  const legacyFileVersion = r.i32();
  if (legacyFileVersion > -6 || legacyFileVersion < -9) return { reason: 'not-uasset' };
  r.i32(); // LegacyUE3Version
  const fileVersionUE4 = r.i32();
  const fileVersionUE5 = legacyFileVersion <= -8 ? r.i32() : 0;
  r.i32(); // FileVersionLicenseeUE4
  // unversioned package: saved cooked with EUnversioned — editor data absent
  if (fileVersionUE4 === 0 && fileVersionUE5 === 0) return { reason: 'cooked' };
  let totalHeaderSize: number;
  if (fileVersionUE5 >= UE5_PACKAGE_SAVED_HASH) {
    r.skip(20); // FIoHash SavedHash
    totalHeaderSize = r.i32();
    const customVersionCount = checkedCount(r.i32(), 'custom version');
    r.skip(customVersionCount * 20); // FGuid (16) + i32 version
  } else {
    const customVersionCount = checkedCount(r.i32(), 'custom version');
    r.skip(customVersionCount * 20);
    totalHeaderSize = r.i32();
  }
  r.fstring(); // FolderName
  const packageFlags = r.u32();
  if ((packageFlags & PKG_FILTER_EDITOR_ONLY) !== 0) return { reason: 'cooked' };
  const nameCount = checkedCount(r.i32(), 'name');
  const nameOffset = r.i32();
  if (fileVersionUE5 >= UE5_ADD_SOFTOBJECTPATH_LIST) r.skip(8); // SoftObjectPaths count+offset
  if (fileVersionUE4 >= VER_UE4_ADDED_PACKAGE_SUMMARY_LOCALIZATION_ID) r.fstring(); // LocalizationId
  if (fileVersionUE4 >= VER_UE4_SERIALIZE_TEXT_IN_PACKAGES) r.skip(8); // GatherableTextData count+offset
  const exportCount = checkedCount(r.i32(), 'export');
  const exportOffset = r.i32();
  const importCount = checkedCount(r.i32(), 'import');
  const importOffset = r.i32();
  if (fileVersionUE5 >= UE5_VERSE_CELLS) r.skip(16); // cell export/import count+offset
  if (fileVersionUE5 >= UE5_METADATA_SERIALIZATION_OFFSET) r.skip(4); // MetaDataOffset
  const dependsOffset = r.i32();
  if (fileVersionUE4 >= VER_UE4_ADD_STRING_ASSET_REFERENCES_MAP) r.skip(8); // SoftPackageReferences
  if (fileVersionUE4 >= VER_UE4_ADDED_SEARCHABLE_NAMES) r.skip(4); // SearchableNamesOffset
  r.skip(4); // ThumbnailTableOffset
  if (fileVersionUE5 < UE5_PACKAGE_SAVED_HASH) r.skip(16); // Guid (replaced by SavedHash)
  if (fileVersionUE4 >= VER_UE4_ADDED_PACKAGE_OWNER) r.skip(16); // PersistentGuid
  if (fileVersionUE4 >= VER_UE4_ADDED_PACKAGE_OWNER && fileVersionUE4 < VER_UE4_NON_OUTER_PACKAGE_IMPORT_VERSION) {
    r.skip(16); // OwnerPersistentGuid (UE 4.25-era only)
  }
  const generationCount = checkedCount(r.i32(), 'generation');
  r.skip(generationCount * 8);
  if (fileVersionUE4 >= VER_UE4_ENGINE_VERSION_OBJECT) readEngineVersion(r); // SavedByEngineVersion
  if (fileVersionUE4 >= VER_UE4_PACKAGE_SUMMARY_HAS_COMPATIBLE_ENGINE_VERSION) readEngineVersion(r);
  r.u32(); // CompressionFlags
  const compressedChunkCount = r.i32();
  if (compressedChunkCount !== 0) throw new ParseError('legacy compressed package');
  r.u32(); // PackageSource
  const cookPackageCount = checkedCount(r.i32(), 'AdditionalPackagesToCook');
  for (let i = 0; i < cookPackageCount; i++) r.fstring();
  if (legacyFileVersion > -7) r.i32(); // NumTextureAllocations
  const assetRegistryDataOffset = r.i32();
  return {
    fileVersionUE4,
    fileVersionUE5,
    packageFlags,
    nameCount,
    nameOffset,
    exportCount,
    exportOffset,
    importCount,
    importOffset,
    dependsOffset,
    assetRegistryDataOffset,
    totalHeaderSize,
  };
}

export function readNameTable(r: Reader, s: UassetSummary): string[] {
  r.seek(s.nameOffset);
  const names: string[] = [];
  const withHashes = s.fileVersionUE4 >= VER_UE4_NAME_HASHES_SERIALIZED;
  for (let i = 0; i < s.nameCount; i++) {
    names.push(r.fstring());
    if (withHashes) r.skip(4); // two u16 case-(in)sensitive hashes
  }
  return names;
}

export function readImportTable(r: Reader, s: UassetSummary, names: string[]): UassetImport[] {
  if (s.importCount === 0) return [];
  // Fixed field prefix; per-version trailing fields (PackageName FName, bImportOptional)
  // are skipped via the record stride. The import table directly precedes the export
  // table in the header, so the stride falls out of the two offsets.
  const prefix = 8 + 8 + 4 + 8; // ClassPackage, ClassName, OuterIndex, ObjectName
  let stride = prefix;
  if (s.fileVersionUE4 >= VER_UE4_NON_OUTER_PACKAGE_IMPORT) stride += 8;
  if (s.fileVersionUE5 >= UE5_OPTIONAL_RESOURCES) stride += 4;
  if (s.exportOffset > s.importOffset) {
    const span = s.exportOffset - s.importOffset;
    if (span % s.importCount === 0 && span / s.importCount >= prefix) stride = span / s.importCount;
  }
  const imports: UassetImport[] = [];
  for (let i = 0; i < s.importCount; i++) {
    r.seek(s.importOffset + i * stride);
    imports.push({
      classPackage: resolveName(names, r.fname()),
      className: resolveName(names, r.fname()),
      outerIndex: r.i32(),
      objectName: resolveName(names, r.fname()),
    });
  }
  return imports;
}

export function readExportTable(r: Reader, s: UassetSummary, names: string[]): UassetExport[] {
  if (s.exportCount === 0) return [];
  const bigSerial = s.fileVersionUE4 >= VER_UE4_64BIT_EXPORTMAP_SERIALSIZES;
  const hasTemplate = s.fileVersionUE4 >= VER_UE4_TEMPLATE_INDEX_IN_COOKED_EXPORTS;
  // ClassIndex, SuperIndex, [TemplateIndex], OuterIndex, ObjectName, ObjectFlags, SerialSize, SerialOffset
  const prefix = 4 + 4 + (hasTemplate ? 4 : 0) + 4 + 8 + 4 + (bigSerial ? 16 : 8);
  // The depends map directly follows the export table, giving the exact stride
  // regardless of which trailing per-version fields this file carries.
  let stride = prefix;
  if (s.dependsOffset > s.exportOffset) {
    const span = s.dependsOffset - s.exportOffset;
    if (span % s.exportCount === 0 && span / s.exportCount >= prefix) stride = span / s.exportCount;
  }
  const exports: UassetExport[] = [];
  for (let i = 0; i < s.exportCount; i++) {
    r.seek(s.exportOffset + i * stride);
    const classIndex = r.i32();
    const superIndex = r.i32();
    if (hasTemplate) r.i32();
    const outerIndex = r.i32();
    const objectName = resolveName(names, r.fname());
    r.u32(); // ObjectFlags
    const serialSize = bigSerial ? r.i64() : r.i32();
    const serialOffset = bigSerial ? r.i64() : r.i32();
    exports.push({ classIndex, superIndex, outerIndex, objectName, serialSize, serialOffset });
  }
  return exports;
}

/**
 * Editor asset-registry block: i64 DependencyDataOffset, object count, then per
 * object its path, class name, and key/value tag pairs. Returns the first
 * (primary) object's class and tags; failures here degrade to empty rather
 * than failing the whole package.
 */
export function readAssetRegistryTags(
  r: Reader,
  s: UassetSummary,
): { assetClass: string | null; tags: Map<string, string> } {
  const empty = { assetClass: null, tags: new Map<string, string>() };
  if (s.assetRegistryDataOffset <= 0) return empty;
  try {
    r.seek(s.assetRegistryDataOffset);
    r.i64(); // DependencyDataOffset
    const objectCount = checkedCount(r.i32(), 'asset registry object');
    if (objectCount === 0) return empty;
    r.fstring(); // ObjectPath
    const assetClass = r.fstring();
    const tagCount = checkedCount(r.i32(), 'asset registry tag');
    const tags = new Map<string, string>();
    for (let i = 0; i < tagCount; i++) {
      const key = r.fstring();
      tags.set(key, r.fstring());
    }
    return { assetClass, tags };
  } catch {
    return empty;
  }
}

/**
 * Dotted object path for an FPackageIndex (negative = import, positive =
 * export, 0 = none), walking outers up to the root package.
 */
export function objectPathOf(pkg: UassetPackage, packageIndex: number): string | null {
  const parts: string[] = [];
  let index = packageIndex;
  for (let depth = 0; depth < 64; depth++) {
    if (index === 0) break;
    if (index < 0) {
      const imp = pkg.imports[-index - 1];
      if (!imp) return null;
      parts.unshift(imp.objectName);
      index = imp.outerIndex;
    } else {
      const exp = pkg.exports[index - 1];
      if (!exp) return null;
      parts.unshift(exp.objectName);
      index = exp.outerIndex;
    }
  }
  return parts.length > 0 ? parts.join('.') : null;
}

/** Name of the class an import/export was serialized as (e.g. 'Function', 'Blueprint'). */
export function classNameOf(pkg: UassetPackage, packageIndex: number): string | null {
  if (packageIndex < 0) return pkg.imports[-packageIndex - 1]?.objectName ?? null;
  if (packageIndex > 0) return pkg.exports[packageIndex - 1]?.objectName ?? null;
  return null;
}

// ---------- tagged-property reading (bounded: UBlueprint.NewVariables only) ----------
//
// Editor exports use self-describing FPropertyTag serialization, so variable
// names/types are recoverable without reflection data. Only the UBlueprint
// export is walked, and any inconsistency degrades to "no variables" rather
// than failing the package. UE 5.4 changed the tag layout (recursive
// FPropertyTypeName); both formats are attempted, the 5.4+ one best-effort.

interface PropertyTag {
  name: string;
  type: string;
  size: number;
  payloadStart: number;
  payloadEnd: number;
}

/** FPropertyTypeName (UE 5.4+): FName plus a recursive inner-type list. Returns the root name. */
function readPropertyTypeName(r: Reader, names: string[], depth: number): string {
  if (depth > 8) throw new ParseError('type name too deep');
  const root = resolveName(names, r.fname());
  const innerCount = r.i32();
  if (innerCount < 0 || innerCount > 8) throw new ParseError(`implausible inner type count: ${innerCount}`);
  for (let i = 0; i < innerCount; i++) readPropertyTypeName(r, names, depth + 1);
  return root;
}

/** Reads one FPropertyTag at r.pos; null at the 'None' terminator. */
export function readPropertyTag(r: Reader, pkg: UassetPackage, end: number): PropertyTag | null {
  const names = pkg.names;
  const name = resolveName(names, r.fname());
  if (name === 'None') return null;
  const modernTag = pkg.summary.fileVersionUE5 >= UE5_PROPERTY_TAG_COMPLETE_TYPE_NAME;
  if (modernTag) {
    // 5.4+: Name, FPropertyTypeName tree, Size, EPropertyTagFlags u8, then
    // flag-gated extras. ArrayIndex only exists behind HasArrayIndex (0x01).
    const type = readPropertyTypeName(r, names, 0);
    const size = r.i32();
    if (size < 0) throw new ParseError(`negative property size for ${name}`);
    const flags = r.u8();
    if (flags & 0x01) r.i32(); // HasArrayIndex
    if (flags & 0x02) r.skip(16); // HasPropertyGuid
    // HasPropertyExtensions (0x04) carries unknown-length data — offsets
    // untrustworthy past this point, so bail (degrades to partial data)
    if (flags & 0x04) throw new ParseError(`property extensions on ${name}`);
    if ((flags & ~0x3f) !== 0) throw new ParseError(`unknown property tag flags: ${flags}`);
    const payloadStart = r.pos;
    const payloadEnd = payloadStart + size;
    if (payloadEnd > end) throw new ParseError(`property ${name} overruns its container`);
    return { name, type, size, payloadStart, payloadEnd };
  }
  const type = resolveName(names, r.fname());
  const size = r.i32();
  r.i32(); // ArrayIndex
  if (size < 0) throw new ParseError(`negative property size for ${name}`);
  {
    switch (type) {
      case 'StructProperty':
        r.fname(); // struct type
        r.skip(16); // struct guid
        break;
      case 'BoolProperty':
        r.skip(1); // value lives in the tag
        break;
      case 'ByteProperty':
      case 'EnumProperty':
      case 'ArrayProperty':
      case 'SetProperty':
        r.fname(); // enum/inner type
        break;
      case 'MapProperty':
        r.fname();
        r.fname();
        break;
    }
    if (r.u8() === 1) r.skip(16); // HasPropertyGuid + guid
  }
  const payloadStart = r.pos;
  const payloadEnd = payloadStart + size;
  if (payloadEnd > end) throw new ParseError(`property ${name} overruns its container`);
  return { name, type, size, payloadStart, payloadEnd };
}

export interface BlueprintVariable {
  name: string;
  /** Human-readable pin type when recoverable ('float', 'BP_Item', …). */
  type: string | null;
}

/**
 * Position r at an export's first property tag. Since UE 5.4 each versioned
 * object's data opens with an EClassSerializationControlExtension byte (plus
 * an override-operation byte when flagged).
 */
export function seekExportProps(r: Reader, pkg: UassetPackage, serialOffset: number): void {
  r.seek(serialOffset);
  if (pkg.summary.fileVersionUE5 >= UE5_PROPERTY_TAG_EXTENSION) {
    const control = r.u8();
    if (control & 0x03) r.u8(); // EOverriddenPropertyOperation
  }
}

/**
 * FEdGraphPinType payload → display type. The struct serializes NATIVELY (not
 * tagged): FName PinCategory, FName PinSubCategory, FPackageIndex
 * PinSubCategoryObject, then version-fragile trailing fields we don't touch.
 * Category 'mcdelegate' marks an event dispatcher declared as a variable.
 */
function readPinType(r: Reader, pkg: UassetPackage, end: number): string | null {
  if (end - r.pos < 8) return null;
  const category = resolveName(pkg.names, r.fname());
  let subObject: string | null = null;
  if (end - r.pos >= 12) {
    r.fname(); // PinSubCategory
    const idx = r.i32();
    if (idx !== 0) subObject = objectPathOf(pkg, idx)?.split('.').pop() ?? null;
  }
  if (category === 'mcdelegate' || category === 'delegate') return category;
  if (subObject) return subObject.replace(/_C$/, '');
  return category;
}

/**
 * Blueprint member variables from the UBlueprint export's NewVariables array.
 * Best-effort by design: returns [] whenever the walk cannot be trusted.
 */
export function readBlueprintVariables(buf: Buffer, pkg: UassetPackage): BlueprintVariable[] {
  const bp = pkg.exports.find((e) => (classNameOf(pkg, e.classIndex) ?? '').endsWith('Blueprint'));
  if (!bp || bp.serialSize <= 0) return [];
  const end = bp.serialOffset + bp.serialSize;
  if (bp.serialOffset <= 0 || end > buf.length) return [];
  try {
    const r = new Reader(buf);
    seekExportProps(r, pkg, bp.serialOffset);
    for (let guard = 0; guard < 4096; guard++) {
      const tag = readPropertyTag(r, pkg, end);
      if (!tag) return [];
      if (tag.name === 'NewVariables' && tag.type === 'ArrayProperty') {
        return readNewVariables(r, pkg, tag.payloadEnd);
      }
      r.seek(tag.payloadEnd);
    }
  } catch {
    // fall through: unparseable property data is not an error, just no variables
  }
  return [];
}

function readNewVariables(r: Reader, pkg: UassetPackage, end: number): BlueprintVariable[] {
  const count = r.i32();
  if (count < 0 || count > 10_000) return [];
  // pre-5.4 arrays-of-structs carry a redundant inner tag (it held the struct
  // name); the 5.4+ complete-type-name format dropped it — elements follow the
  // count directly
  if (pkg.summary.fileVersionUE5 < UE5_PROPERTY_TAG_COMPLETE_TYPE_NAME) {
    readPropertyTag(r, pkg, end);
  }
  const vars: BlueprintVariable[] = [];
  for (let i = 0; i < count; i++) {
    let name: string | null = null;
    let type: string | null = null;
    for (let guard = 0; guard < 256; guard++) {
      const tag = readPropertyTag(r, pkg, end);
      if (!tag) break; // 'None' terminates each FBPVariableDescription
      if (tag.name === 'VarName' && tag.type === 'NameProperty') {
        name = resolveName(pkg.names, r.fname());
      } else if (tag.name === 'VarType' && tag.type === 'StructProperty') {
        try {
          type = readPinType(r.at(tag.payloadStart), pkg, tag.payloadEnd);
        } catch {
          // type stays unknown; the variable name is still worth keeping
        }
      }
      r.seek(tag.payloadEnd);
    }
    if (name) vars.push({ name, type });
  }
  return vars;
}

// ---------- graph-node text (Wave C: full-text search over Blueprint graphs) ----------

export interface BlueprintMemberRef {
  /** Node class, e.g. 'K2Node_CallFunction'. */
  node: string;
  /** Which reference property carried it: FunctionReference, VariableReference, … */
  ref: string;
  name: string;
  /** Dotted object path of the owning class when recorded. */
  parent: string | null;
}

export interface BlueprintGraphText {
  /** Node/bubble comments (EdGraphNode_Comment and per-node NodeComment). */
  comments: string[];
  memberRefs: BlueprintMemberRef[];
}

const MEMBER_REF_TAGS = new Set([
  'FunctionReference',
  'VariableReference',
  'EventReference',
  'DelegateReference',
]);

function readMemberReference(
  r: Reader,
  pkg: UassetPackage,
  end: number,
): { name: string; parent: string | null } | null {
  let name: string | null = null;
  let parent: string | null = null;
  for (let guard = 0; guard < 64 && r.pos < end; guard++) {
    const tag = readPropertyTag(r, pkg, end);
    if (!tag) break;
    if (tag.name === 'MemberName' && tag.type === 'NameProperty') {
      name = resolveName(pkg.names, r.fname());
    } else if (tag.name === 'MemberParent' && tag.type === 'ObjectProperty' && tag.size >= 4) {
      parent = objectPathOf(pkg, r.i32());
    }
    r.seek(tag.payloadEnd);
  }
  return name ? { name, parent } : null;
}

/**
 * Comments and member references (called functions, read/written variables,
 * handled events) from K2Node/comment-node exports. Pin default values use
 * custom (non-tagged) serialization and are not extracted. Per-node failures
 * are skipped; this never fails the package.
 */
export function readGraphNodeText(buf: Buffer, pkg: UassetPackage): BlueprintGraphText {
  const comments: string[] = [];
  const memberRefs: BlueprintMemberRef[] = [];
  for (const exp of pkg.exports) {
    const cls = classNameOf(pkg, exp.classIndex) ?? '';
    if (!cls.startsWith('K2Node') && cls !== 'EdGraphNode_Comment') continue;
    if (exp.serialSize <= 0 || exp.serialOffset <= 0) continue;
    const end = exp.serialOffset + exp.serialSize;
    if (end > buf.length) continue;
    try {
      const r = new Reader(buf);
      seekExportProps(r, pkg, exp.serialOffset);
      for (let guard = 0; guard < 512; guard++) {
        const tag = readPropertyTag(r, pkg, end);
        if (!tag) break;
        if (tag.name === 'NodeComment' && tag.type === 'StrProperty') {
          const c = r.at(tag.payloadStart).fstring().trim();
          if (c) comments.push(c);
        } else if (tag.type === 'StructProperty' && MEMBER_REF_TAGS.has(tag.name)) {
          const m = readMemberReference(r.at(tag.payloadStart), pkg, tag.payloadEnd);
          if (m) memberRefs.push({ node: cls, ref: tag.name, name: m.name, parent: m.parent });
        }
        r.seek(tag.payloadEnd);
      }
    } catch {
      // unparseable node: its text is lost, the rest of the package is not
    }
  }
  return { comments, memberRefs };
}

export function parsePackage(buf: Buffer): UassetParseResult {
  try {
    const r = new Reader(buf);
    const summary = readSummary(r);
    if ('reason' in summary) return { ok: false, reason: summary.reason };
    const names = readNameTable(new Reader(buf), summary);
    const imports = readImportTable(new Reader(buf), summary, names);
    const exports = readExportTable(new Reader(buf), summary, names);
    const { assetClass, tags } = readAssetRegistryTags(new Reader(buf), summary);
    return { ok: true, pkg: { summary, names, imports, exports, tags, assetClass } };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}
