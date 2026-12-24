import JSZip from 'jszip';
import { getStorageAdapter } from '../../platform';
import { blobToUint8Array, createUuid, INBOX_NOTEBOOK_ID, parseNoteBody, tempPathForFile } from '../../platform/storageShared';
import type {
  AssetRecord,
  CommitNoteIndexPayload,
  NoteMeta,
  NoteTagRecord,
  NotebookRecord,
  PendingWriteRecord,
  StorageAdapter,
  TagSource,
} from '../../platform/types';
import { collectTagRecords, parseFrontmatter } from '../frontmatter';
import { sha256Hex } from '../hash';
import { getSaveCoordinator } from '../saveCoordinator';
import { decodeDataUri, extensionForMime, extractLocalAssetReferences, normalizeAssetFileName, rewriteLocalAssetReferences, toSafeBlob } from './exportAssets';
import {
  DEFAULT_ZIP_LIMITS,
  ExportError,
  INKSTONE_ZIP_FORMAT,
  INKSTONE_ZIP_SCHEMA_VERSION,
  SUPPORTED_ZIP_SCHEMA_VERSIONS,
  throwIfAborted,
  type StagedAsset,
  type StagedNote,
  type StagingContext,
  type ZipExportLimits,
  type ZipExportResult,
  type ZipImportOptions,
  type ZipImportResult,
  type ZipImportStage,
  type ZipManifest,
  type ZipManifestAsset,
  type ZipManifestNotebook,
  type ZipManifestNote,
  type ZipManifestTag,
  type ZipPreflightSummary,
} from './exportTypes';

export interface ZipBackupOptions {
  storageAdapter?: StorageAdapter;
  coordinator?: Pick<import('../../platform/types').SaveCoordinator, 'getLiveSnapshot'> | null;
  now?: () => number;
  signal?: AbortSignal;
}

export interface ZipPreflightOptions {
  limits?: Partial<ZipExportLimits>;
  signal?: AbortSignal;
}

export type ZipBinaryInput = Blob | Uint8Array | ArrayBuffer;

type ImportOptions = ZipImportOptions & { storageAdapter?: StorageAdapter };

const HASH_RE = /^[a-f0-9]{64}$/i;
const MANIFEST_FILE = 'manifest.json';
const CREATED_NOTE_ASSET_PREFIX = '../../assets/';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasDisallowedControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31)) return true;
  }
  return false;
}

function isBoundedText(value: unknown, maxLength: number, allowEmpty = false): value is string {
  return typeof value === 'string' && value.length <= maxLength && (allowEmpty || value.trim().length > 0) && !hasDisallowedControl(value);
}

function invalidManifest(message: string): never {
  throw new ExportError('ZIP_INVALID_MANIFEST', message);
}

function zipSlip(): never {
  throw new ExportError('ZIP_SLIP', '备份包含不安全的文件路径，已拒绝导入');
}

/** Validates both the literal ZIP path and percent-decoded forms before any extraction. */
function assertSafeArchivePath(rawPath: string): void {
  if (!rawPath || rawPath.includes('\u0000')) zipSlip();
  let path = rawPath;
  if (path.endsWith('/')) path = path.slice(0, -1);
  if (!path) zipSlip();
  const check = (candidate: string): void => {
    if (candidate.includes('\\') || candidate.startsWith('/') || /^[a-zA-Z]:/.test(candidate) || candidate.includes('\u0000')) {
      zipSlip();
    }
    const parts = candidate.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..')) zipSlip();
  };
  check(path);
  let decoded = path;
  for (let round = 0; round < 3; round++) {
    let next = decoded;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      // Malformed percent escapes cannot hide a decoded traversal segment.
    }
    if (next === decoded) break;
    decoded = next;
    check(decoded);
  }
}

function resolveLimits(partial?: Partial<ZipExportLimits>): ZipExportLimits {
  const merged: ZipExportLimits = { ...DEFAULT_ZIP_LIMITS, ...(partial ?? {}) };
  for (const [key, value] of Object.entries(merged) as Array<[keyof ZipExportLimits, number]>) {
    if (!isFiniteNumber(value) || value < 0) {
      throw new ExportError('ZIP_INVALID_MANIFEST', `无效的 ZIP 安全限额: ${key}`);
    }
  }
  return merged;
}

async function binaryInputToBytes(input: ZipBinaryInput): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  try {
    return await blobToUint8Array(input);
  } catch {
    throw new ExportError('ZIP_BAD_ARCHIVE', '无法读取 ZIP 文件数据');
  }
}

/**
 * Reads entry names from the central directory verbatim. JSZip resolves traversal
 * names while loading (and exposes unsafeOriginalName only for files), so checking
 * the original bytes first also protects directory entries and duplicate names.
 */
function readCentralDirectoryNames(bytes: Uint8Array): string[] | null {
  if (bytes.byteLength < 22) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  let eocd = -1;
  for (let offset = bytes.byteLength - 22; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength === bytes.byteLength) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) return null;
  const totalEntries = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) return null;
  if (centralOffset + centralSize > bytes.byteLength) return null;
  const decoder = new TextDecoder('utf-8');
  const names: string[] = [];
  let position = centralOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (position + 46 > bytes.byteLength || view.getUint32(position, true) !== 0x02014b50) return null;
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    const nameStart = position + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > bytes.byteLength) return null;
    names.push(decoder.decode(bytes.subarray(nameStart, nameEnd)));
    position = nameEnd + extraLength + commentLength;
  }
  if (position > centralOffset + centralSize) return null;
  return names;
}

interface InternalZipStream {
  on(event: 'data', listener: (chunk: Uint8Array) => void): InternalZipStream;
  on(event: 'end', listener: () => void): InternalZipStream;
  on(event: 'error', listener: (error: unknown) => void): InternalZipStream;
  pause(): InternalZipStream;
  resume(): InternalZipStream;
}

interface InternalZipEntry {
  name: string;
  dir: boolean;
  unsafeOriginalName?: string;
  _data?: {
    compressedSize?: unknown;
    uncompressedSize?: unknown;
    compressedContent?: { byteLength?: unknown };
  };
  internalStream(type: 'uint8array'): InternalZipStream;
}

interface StreamBudget {
  totalBytes: number;
}

function actualCompressedBytes(entry: InternalZipEntry): number | null {
  const value = entry._data?.compressedContent?.byteLength;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Streams one entry through JSZip's chunked internalStream and enforces the
 * byte budgets on actual uncompressed bytes. The central-directory sizes are
 * never used to decide that an entry is safe: a forged smaller header must not
 * let the whole payload be buffered first. On the first over-budget chunk the
 * stream is paused before rejecting, so no later chunks are accumulated.
 */
function readZipEntryStream(
  entry: InternalZipEntry,
  entryLimit: number,
  budget: StreamBudget,
  limits: ZipExportLimits,
  label: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    let totalBytes = budget.totalBytes;
    let settled = false;
    let stream: InternalZipStream | undefined;
    const pauseQuietly = (): void => {
      try { stream?.pause(); } catch { /* stream already closed */ }
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      pauseQuietly();
      chunks.length = 0;
      reject(error);
    };
    try {
      const opened = entry.internalStream('uint8array');
      stream = opened;
      opened.on('data', (chunk: Uint8Array) => {
        if (settled) return;
        const length = chunk?.byteLength ?? 0;
        if (entryBytes + length > entryLimit) {
          fail(new ExportError('ZIP_TOO_LARGE', 'ZIP 单个条目解压后超过大小上限'));
          return;
        }
        if (totalBytes + length > limits.maxTotalUncompressedBytes) {
          fail(new ExportError('ZIP_TOO_LARGE', 'ZIP 解压总量超过安全上限'));
          return;
        }
        if (signal?.aborted) {
          fail(new ExportError('EXPORT_ABORTED', 'Export/import operation was aborted'));
          return;
        }
        entryBytes += length;
        totalBytes += length;
        if (length > 0) chunks.push(chunk);
      });
      opened.on('error', (error: unknown) => {
        fail(new ExportError('ZIP_BAD_ARCHIVE', '无法流式解压备份条目 ' + label + ': ' + errorMessage(error)));
      });
      opened.on('end', () => {
        if (settled) return;
        settled = true;
        if (signal?.aborted) {
          chunks.length = 0;
          reject(new ExportError('EXPORT_ABORTED', 'Export/import operation was aborted'));
          return;
        }
        if (entryBytes > 0) {
          const compressedBytes = actualCompressedBytes(entry);
          if (compressedBytes === null || compressedBytes === 0 || entryBytes / compressedBytes > limits.maxCompressionRatio) {
            chunks.length = 0;
            reject(new ExportError('ZIP_BOMB_RATIO', 'ZIP 压缩比异常，已拒绝解压'));
            return;
          }
        }
        budget.totalBytes = totalBytes;
        const content = new Uint8Array(entryBytes);
        let offset = 0;
        for (const chunk of chunks) {
          content.set(chunk, offset);
          offset += chunk.byteLength;
        }
        chunks.length = 0;
        resolve(content);
      });
      opened.resume();
    } catch (error) {
      fail(new ExportError('ZIP_BAD_ARCHIVE', '无法读取备份条目 ' + label + ': ' + errorMessage(error)));
    }
  });
}

interface InspectedArchive {
  manifest: ZipManifest;
  noteBytes: Map<string, Uint8Array>;
  assetBytes: Map<string, Uint8Array>;
  entryCount: number;
  totalUncompressedBytes: number;
  warnings: string[];
}

function isTagSource(value: unknown): value is TagSource {
  return value === 'yaml' || value === 'inline' || value === 'both';
}

function validateManifest(raw: unknown, limits: ZipExportLimits): ZipManifest {
  if (!isRecord(raw)) invalidManifest('备份清单根节点格式不正确');
  if (raw.format !== INKSTONE_ZIP_FORMAT) invalidManifest('不是砚台整库备份格式');
  if (typeof raw.schemaVersion !== 'number' || !Number.isSafeInteger(raw.schemaVersion)) invalidManifest('备份清单缺少有效的 schemaVersion');
  if (
    !SUPPORTED_ZIP_SCHEMA_VERSIONS.includes(raw.schemaVersion)
    || raw.schemaVersion < limits.minSchemaVersion
    || raw.schemaVersion > limits.maxSchemaVersion
  ) {
    throw new ExportError('ZIP_UNSUPPORTED_VERSION', `不支持的备份版本: ${raw.schemaVersion}`);
  }
  if (!isFiniteNumber(raw.exportedAt)) invalidManifest('备份导出时间无效');
  if (raw.appVersion !== undefined && !isBoundedText(raw.appVersion, 128, true)) invalidManifest('备份应用版本无效');
  if (!isRecord(raw.counts)) invalidManifest('备份 counts 无效');
  if (!Array.isArray(raw.notebooks) || !Array.isArray(raw.notes) || !Array.isArray(raw.assets)) {
    invalidManifest('备份清单缺少必要数组');
  }
  if (raw.notebooks.length > limits.maxEntries || raw.notes.length > limits.maxEntries || raw.assets.length > limits.maxEntries) {
    invalidManifest('备份清单条目数量超出限制');
  }
  const counts = raw.counts;
  if (
    counts.notebooks !== raw.notebooks.length
    || counts.notes !== raw.notes.length
    || counts.assets !== raw.assets.length
  ) {
    invalidManifest('备份清单 counts 与内容不一致');
  }

  const notebookIds = new Set<string>();
  const notebooks: ZipManifestNotebook[] = [];
  for (const item of raw.notebooks) {
    if (!isRecord(item)) invalidManifest('笔记本记录格式不正确');
    if (!isBoundedText(item.id, 512) || !isBoundedText(item.name, 512) || !isBoundedText(item.slug, 512)) invalidManifest('笔记本标识无效');
    if (item.color !== undefined && !isBoundedText(item.color, 64, true)) invalidManifest('笔记本颜色无效');
    if (!isFiniteNumber(item.sortOrder) || !isFiniteNumber(item.createdAt) || !isFiniteNumber(item.updatedAt)) invalidManifest('笔记本时间或排序无效');
    if (notebookIds.has(item.id)) invalidManifest('备份包含重复的笔记本 ID');
    notebookIds.add(item.id);
    notebooks.push({
      id: item.id,
      name: item.name,
      slug: item.slug,
      ...(item.color !== undefined ? { color: item.color } : {}),
      sortOrder: item.sortOrder,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
  }

  const assetPaths = new Set<string>();
  const assetFileNames = new Set<string>();
  const assets: ZipManifestAsset[] = [];
  const checksums = new Map<string, string>();
  const declaredPaths = new Set<string>([MANIFEST_FILE]);
  for (const item of raw.assets) {
    if (!isRecord(item)) invalidManifest('图片记录格式不正确');
    if (!isBoundedText(item.fileName, 255)) invalidManifest('图片文件名无效');
    const normalized = normalizeAssetFileName(item.fileName);
    if (normalized !== item.fileName || item.fileName === '.' || item.fileName === '..') invalidManifest('图片文件名不安全');
    if (item.path !== `assets/${item.fileName}`) invalidManifest('图片路径与文件名不一致');
    assertSafeArchivePath(item.path);
    if (typeof item.sha256 !== 'string' || !HASH_RE.test(item.sha256)) invalidManifest('图片哈希格式无效');
    if (!isNonNegativeInteger(item.sizeBytes)) invalidManifest('图片大小无效');
    if (!isBoundedText(item.mimeType, 200)) invalidManifest('图片 MIME 类型无效');
    if (!isBoundedText(item.originalRelativePath, 1024)) invalidManifest('图片原始路径无效');
    if (assetPaths.has(item.path) || assetFileNames.has(item.fileName) || declaredPaths.has(item.path)) invalidManifest('备份包含重复的图片条目');
    assetPaths.add(item.path);
    assetFileNames.add(item.fileName);
    declaredPaths.add(item.path);
    assets.push({
      fileName: item.fileName,
      path: item.path,
      sha256: item.sha256.toLowerCase(),
      sizeBytes: item.sizeBytes,
      mimeType: item.mimeType,
      originalRelativePath: item.originalRelativePath,
    });
  }

  const noteIds = new Set<string>();
  const notePaths = new Set<string>();
  const notes: ZipManifestNote[] = [];
  for (const item of raw.notes) {
    if (!isRecord(item)) invalidManifest('文稿记录格式不正确');
    if (!isBoundedText(item.id, 512) || noteIds.has(item.id)) invalidManifest('文稿 ID 无效或重复');
    if (!isBoundedText(item.notebookId, 512) || !notebookIds.has(item.notebookId)) invalidManifest('文稿引用了不存在的笔记本');
    if (!isBoundedText(item.title, 1024)) invalidManifest('文稿标题无效');
    if (typeof item.filePath !== 'string' || item.filePath.length > 1024) invalidManifest('文稿路径无效');
    assertSafeArchivePath(item.filePath);
    if (!item.filePath.startsWith('notebooks/') || !item.filePath.endsWith('.md')) invalidManifest('文稿路径不在 notebooks 目录');
    if (notePaths.has(item.filePath) || declaredPaths.has(item.filePath)) invalidManifest('备份包含重复的文稿路径');
    if (typeof item.sha256 !== 'string' || !HASH_RE.test(item.sha256)) invalidManifest('文稿哈希格式无效');
    if (!isNonNegativeInteger(item.sizeBytes)) invalidManifest('文稿大小无效');
    if (typeof item.isPinned !== 'boolean' || typeof item.isTrashed !== 'boolean') invalidManifest('文稿置顶/回收站标记无效');
    if (!isFiniteNumber(item.createdAt) || !isFiniteNumber(item.updatedAt)) invalidManifest('文稿时间无效');
    if (!isNonNegativeInteger(item.committedRevision)) invalidManifest('文稿版本号无效');
    if (!Array.isArray(item.tags) || !Array.isArray(item.assetPaths)) invalidManifest('文稿标签或图片引用无效');
    const tags: ZipManifestTag[] = [];
    for (const tag of item.tags) {
      if (!isRecord(tag) || !isBoundedText(tag.tag, 256) || !isTagSource(tag.source)) invalidManifest('文稿标签格式无效');
      tags.push({ tag: tag.tag, source: tag.source });
    }
    const noteAssetPaths: string[] = [];
    for (const assetPath of item.assetPaths) {
      if (typeof assetPath !== 'string' || !assetPaths.has(assetPath)) invalidManifest('文稿引用了清单中不存在的图片');
      noteAssetPaths.push(assetPath);
    }
    noteIds.add(item.id);
    notePaths.add(item.filePath);
    declaredPaths.add(item.filePath);
    notes.push({
      id: item.id,
      notebookId: item.notebookId,
      title: item.title,
      filePath: item.filePath,
      sha256: item.sha256.toLowerCase(),
      sizeBytes: item.sizeBytes,
      isPinned: item.isPinned,
      isTrashed: item.isTrashed,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      committedRevision: item.committedRevision,
      tags,
      assetPaths: noteAssetPaths,
    });
  }

  if (!isRecord(raw.checksums)) invalidManifest('备份缺少校验和表');
  for (const [entryPath, digest] of Object.entries(raw.checksums)) {
    if (typeof digest !== 'string' || !HASH_RE.test(digest)) invalidManifest('备份校验和格式无效');
    if (entryPath !== MANIFEST_FILE) {
      assertSafeArchivePath(entryPath);
      if (!declaredPaths.has(entryPath)) invalidManifest('校验和表包含未声明的文件');
    }
    checksums.set(entryPath, digest.toLowerCase());
  }
  const checksumRecord: Record<string, string> = {};
  for (const note of notes) {
    const digest = checksums.get(note.filePath);
    if (!digest || digest !== note.sha256) invalidManifest('文稿校验和缺失或不一致');
    checksumRecord[note.filePath] = digest;
  }
  for (const asset of assets) {
    const digest = checksums.get(asset.path);
    if (!digest || digest !== asset.sha256) invalidManifest('图片校验和缺失或不一致');
    checksumRecord[asset.path] = digest;
  }
  if (checksums.size !== notes.length + assets.length) invalidManifest('校验和表与备份条目不一致');

  return {
    format: INKSTONE_ZIP_FORMAT,
    schemaVersion: raw.schemaVersion,
    ...(raw.appVersion !== undefined ? { appVersion: raw.appVersion } : {}),
    exportedAt: raw.exportedAt,
    counts: { notebooks: notebooks.length, notes: notes.length, assets: assets.length },
    notebooks,
    notes,
    assets,
    checksums: checksumRecord,
  };
}

async function inspectArchive(input: ZipBinaryInput, limits: ZipExportLimits, signal?: AbortSignal): Promise<InspectedArchive> {
  throwIfAborted(signal);
  if (input instanceof Blob && input.size > limits.maxArchiveBytes) {
    throw new ExportError('ZIP_TOO_LARGE', 'ZIP 压缩包超过大小上限');
  }
  const bytes = await binaryInputToBytes(input);
  throwIfAborted(signal);
  if (bytes.byteLength > limits.maxArchiveBytes) {
    throw new ExportError('ZIP_TOO_LARGE', 'ZIP 压缩包超过大小上限');
  }
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new ExportError('ZIP_BAD_ARCHIVE', '所选文件不是有效的 ZIP 备份');
  }

  const rawNames = readCentralDirectoryNames(bytes);
  if (rawNames) {
    if (rawNames.length > limits.maxEntries) throw new ExportError('ZIP_TOO_MANY_ENTRIES', 'ZIP 条目数量超过安全上限');
    if (new Set(rawNames).size !== rawNames.length) throw new ExportError('ZIP_BAD_ARCHIVE', 'ZIP 包含重复条目');
    for (const rawName of rawNames) assertSafeArchivePath(rawName);
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new ExportError('ZIP_BAD_ARCHIVE', '所选文件不是有效的 ZIP 备份');
  }
  throwIfAborted(signal);
  const entries = Object.keys(zip.files).map((name) => zip.files[name] as unknown as InternalZipEntry);
  if (entries.length > limits.maxEntries) throw new ExportError('ZIP_TOO_MANY_ENTRIES', 'ZIP 条目数量超过安全上限');
  if (rawNames && rawNames.length !== entries.length) throw new ExportError('ZIP_BAD_ARCHIVE', 'ZIP 目录条目不一致');
  for (const entry of entries) {
    if (entry.dir) {
      assertSafeArchivePath(entry.name);
    } else {
      assertSafeArchivePath(entry.unsafeOriginalName ?? entry.name);
    }
  }

  // Central-directory sizes are advisory only: they allow cheap early refusal
  // (including for archives that turn out not to contain a manifest), but every
  // entry we accept is read again through readZipEntryStream and accounted from
  // the real decompressed chunks, so a forged smaller header cannot bypass it.
  let declaredTotalBytes = 0;
  const declaredSizes: Array<{ entry: InternalZipEntry; uncompressed: number; compressed: number }> = [];
  for (const entry of entries) {
    if (entry.dir) continue;
    const uncompressed = entry._data?.uncompressedSize;
    const compressed = entry._data?.compressedSize;
    if (typeof uncompressed !== 'number' || !Number.isSafeInteger(uncompressed) || uncompressed < 0
      || typeof compressed !== 'number' || !Number.isSafeInteger(compressed) || compressed < 0) {
      throw new ExportError('ZIP_BAD_ARCHIVE', 'ZIP 条目缺少有效的大小元数据');
    }
    if (uncompressed > limits.maxEntryUncompressedBytes) throw new ExportError('ZIP_TOO_LARGE', 'ZIP 单个条目解压后超过大小上限');
    declaredTotalBytes += uncompressed;
    if (declaredTotalBytes > limits.maxTotalUncompressedBytes) throw new ExportError('ZIP_TOO_LARGE', 'ZIP 解压总量超过安全上限');
    declaredSizes.push({ entry, uncompressed, compressed });
  }
  for (const item of declaredSizes) {
    if (item.uncompressed === 0) continue;
    if (item.compressed === 0 || item.uncompressed / item.compressed > limits.maxCompressionRatio) {
      throw new ExportError('ZIP_BOMB_RATIO', 'ZIP 压缩比异常，已拒绝解压');
    }
  }

  const fileMap = new Map<string, InternalZipEntry>();
  for (const entry of entries) {
    if (!entry.dir) fileMap.set(entry.name, entry);
  }
  const manifestEntry = fileMap.get(MANIFEST_FILE);
  if (!manifestEntry) throw new ExportError('ZIP_MISSING_MANIFEST', '备份缺少 manifest.json');
  // Read the manifest stream under its own budget as well; the declared size is
  // never allowed to justify buffering an unbounded payload.
  const streamBudget: StreamBudget = { totalBytes: 0 };
  const manifestBytes = await readZipEntryStream(
    manifestEntry,
    limits.maxManifestBytes,
    streamBudget,
    limits,
    MANIFEST_FILE,
    signal,
  );
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
  } catch {
    invalidManifest('备份清单不是有效的 UTF-8 JSON');
  }
  const manifest = validateManifest(parsedManifest, limits);
  throwIfAborted(signal);

  const allowedFiles = new Set<string>([MANIFEST_FILE]);
  for (const note of manifest.notes) allowedFiles.add(note.filePath);
  for (const asset of manifest.assets) allowedFiles.add(asset.path);
  for (const entryName of fileMap.keys()) {
    if (!allowedFiles.has(entryName)) invalidManifest('备份包含未在清单中声明的文件');
  }

  const noteBytes = new Map<string, Uint8Array>();
  const assetBytes = new Map<string, Uint8Array>();
  const verifyEntry = async (entryPath: string, declaredSha: string, declaredSize: number): Promise<Uint8Array> => {
    const entry = fileMap.get(entryPath);
    if (!entry) throw new ExportError('ZIP_MISSING_ENTRY', `备份缺少清单中声明的文件: ${entryPath}`);
    const content = await readZipEntryStream(
      entry,
      limits.maxEntryUncompressedBytes,
      streamBudget,
      limits,
      entryPath,
      signal,
    );
    if (content.byteLength !== declaredSize) throw new ExportError('ZIP_CHECKSUM_MISMATCH', `备份文件大小与清单不一致: ${entryPath}`);
    const digest = await sha256Hex(content);
    const tableDigest = manifest.checksums[entryPath];
    if (!tableDigest || digest !== declaredSha || digest !== tableDigest) {
      throw new ExportError('ZIP_CHECKSUM_MISMATCH', `备份文件校验不一致: ${entryPath}`);
    }
    return content;
  };
  for (const asset of manifest.assets) {
    throwIfAborted(signal);
    assetBytes.set(asset.path, await verifyEntry(asset.path, asset.sha256, asset.sizeBytes));
  }
  for (const note of manifest.notes) {
    throwIfAborted(signal);
    noteBytes.set(note.filePath, await verifyEntry(note.filePath, note.sha256, note.sizeBytes));
  }
  return { manifest, noteBytes, assetBytes, entryCount: entries.length, totalUncompressedBytes: streamBudget.totalBytes, warnings: [] };
}

export async function preflightZipBackup(input: ZipBinaryInput, options: ZipPreflightOptions = {}): Promise<ZipPreflightSummary> {
  const limits = resolveLimits(options.limits);
  const archive = await inspectArchive(input, limits, options.signal);
  return {
    manifest: archive.manifest,
    entryCount: archive.entryCount,
    totalUncompressedBytes: archive.totalUncompressedBytes,
    warnings: [...archive.warnings],
  };
}

interface ExportAssetBundle {
  record: AssetRecord;
  archiveName: string;
  bytes: Uint8Array;
  mimeType: string;
}

async function readExportAssetBytes(adapter: StorageAdapter, asset: AssetRecord): Promise<{ bytes: Uint8Array; mimeType: string }> {
  if (adapter.readAssetBlob) {
    try {
      const blob = await adapter.readAssetBlob(asset.id);
      if (blob) {
        const bytes = new Uint8Array(await blobToUint8Array(blob));
        return { bytes, mimeType: (blob.type || asset.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase() };
      }
    } catch {
      // Fall back to resolveAssetUrl below.
    }
  }
  try {
    const url = await adapter.resolveAssetUrl(asset.relativePath);
    const decoded = decodeDataUri(url);
    if (decoded) return { bytes: decoded.bytes, mimeType: decoded.mimeType || asset.mimeType || 'application/octet-stream' };
    if (url.startsWith('blob:') && typeof fetch === 'function') {
      const response = await fetch(url);
      if (response.ok) {
        return {
          bytes: new Uint8Array(await response.arrayBuffer()),
          mimeType: response.headers.get('content-type') || asset.mimeType || 'application/octet-stream',
        };
      }
    }
  } catch {
    // Reported as a missing asset below.
  }
  throw new ExportError('ZIP_MISSING_ENTRY', `图片资源不可读: ${asset.fileName}`);
}

async function collectExportAssetRecords(adapter: StorageAdapter, noteContents: readonly string[]): Promise<AssetRecord[]> {
  if (adapter.listAssets) return adapter.listAssets();
  const lookup = adapter.getAssetByRelativePath;
  if (!lookup) return [];
  const found = new Map<string, AssetRecord>();
  for (const content of noteContents) {
    for (const ref of extractLocalAssetReferences(content)) {
      let record: AssetRecord | null = null;
      try {
        record = (await lookup.call(adapter, ref.relativePath)) ?? (await lookup.call(adapter, ref.fileName));
      } catch {
        record = null;
      }
      if (record) found.set(record.id, record);
    }
  }
  return Array.from(found.values());
}

function resolveExportCoordinator(options: ZipBackupOptions): Pick<import('../../platform/types').SaveCoordinator, 'getLiveSnapshot'> | null {
  if (options.coordinator !== undefined) return options.coordinator;
  try {
    return getSaveCoordinator();
  } catch {
    return null;
  }
}

export async function exportZipBackup(options: ZipBackupOptions = {}): Promise<ZipExportResult> {
  const adapter = options.storageAdapter ?? getStorageAdapter();
  const coordinator = resolveExportCoordinator(options);
  const now = options.now ?? Date.now;
  throwIfAborted(options.signal);
  const [rawNotebooks, rawNotes] = await Promise.all([
    adapter.listNotebooks(),
    adapter.listNotes({ includeTrashed: true }),
  ]);
  throwIfAborted(options.signal);
  // Capture live editor bodies synchronously before the first persistence await.
  const liveBodies = new Map<string, { content: string; revision: number }>();
  for (const note of rawNotes) {
    const live = coordinator?.getLiveSnapshot(note.id);
    if (live) liveBodies.set(note.id, { content: live.content, revision: live.revision });
  }
  const frozenNotes = await Promise.all(rawNotes.map(async (meta) => ({
    meta,
    content: liveBodies.get(meta.id)?.content ?? await adapter.readNoteContent(meta.id),
  })));
  throwIfAborted(options.signal);
  const notebooks: NotebookRecord[] = [...rawNotebooks].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
  const assets = [...await collectExportAssetRecords(adapter, frozenNotes.map((item) => item.content))]
    .sort((a, b) => a.fileName.localeCompare(b.fileName) || a.id.localeCompare(b.id));
  const usedAssetNames = new Set<string>();
  const assetBundles: ExportAssetBundle[] = [];
  const originalToArchiveAsset = new Map<string, string>();
  for (let index = 0; index < assets.length; index++) {
    throwIfAborted(options.signal);
    const record = assets[index];
    let archiveName = normalizeAssetFileName(record.fileName);
    if (!archiveName || archiveName !== record.fileName || archivedNameUnavailable(archiveName, usedAssetNames)) {
      const ext = extensionForMime(record.mimeType, record.fileName);
      let counter = index + 1;
      do {
        archiveName = `asset-${String(counter).padStart(4, '0')}.${ext}`;
        counter++;
      } while (archivedNameUnavailable(archiveName, usedAssetNames));
    }
    usedAssetNames.add(archiveName);
    const loaded = await readExportAssetBytes(adapter, record);
    const mimeType = (loaded.mimeType.split(';')[0].trim().toLowerCase()) || record.mimeType || 'application/octet-stream';
    assetBundles.push({ record, archiveName, bytes: new Uint8Array(loaded.bytes), mimeType });
    originalToArchiveAsset.set(record.fileName, archiveName);
  }
  throwIfAborted(options.signal);

  const usedNotePaths = new Set<string>();
  const manifestNotebooks: ZipManifestNotebook[] = notebooks.map((notebook) => ({
    id: notebook.id,
    name: notebook.name,
    slug: notebook.slug,
    ...(notebook.color !== undefined ? { color: notebook.color } : {}),
    sortOrder: notebook.sortOrder,
    createdAt: notebook.createdAt,
    updatedAt: notebook.updatedAt,
  }));
  const manifestNotes: ZipManifestNote[] = [];
  const notePayloads: Array<{ path: string; bytes: Uint8Array; sha256: string }> = [];
  const checksums: Record<string, string> = {};
  for (let index = 0; index < frozenNotes.length; index++) {
    throwIfAborted(options.signal);
    const { meta, content } = frozenNotes[index];
    let notePath = meta.filePath;
    let pathOk = false;
    try {
      assertSafeArchivePath(notePath);
      pathOk = notePath.startsWith('notebooks/') && notePath.endsWith('.md') && !usedNotePaths.has(notePath);
    } catch {
      pathOk = false;
    }
    if (!pathOk) {
      const nb = notebooks.find((item) => item.id === meta.notebookId);
      const safeSlug = (nb?.slug ?? 'notebook').replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '') || 'notebook';
      let counter = index + 1;
      do {
        notePath = `notebooks/${safeSlug}/note-${counter}.md`;
        counter++;
      } while (usedNotePaths.has(notePath));
    }
    usedNotePaths.add(notePath);
    const depth = notePath.split('/').length - 1;
    const prefix = '../'.repeat(depth) + 'assets/';
    const referencedAssets = new Set<string>();
    const archivedContent = rewriteLocalAssetReferences(
      content,
      originalToArchiveAsset,
      (fileName) => prefix + fileName,
      (_originalFileName, archivedName) => referencedAssets.add(`assets/${archivedName}`),
    );
    const bytes = new TextEncoder().encode(archivedContent);
    const sha256 = await sha256Hex(bytes);
    const live = liveBodies.get(meta.id);
    manifestNotes.push({
      id: meta.id,
      notebookId: meta.notebookId,
      title: meta.title,
      filePath: notePath,
      sha256,
      sizeBytes: bytes.byteLength,
      isPinned: meta.isPinned,
      isTrashed: meta.isTrashed,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      committedRevision: live ? Math.max(meta.committedRevision, live.revision) : meta.committedRevision,
      tags: collectTagRecords(meta.id, content).map((tag) => ({ tag: tag.tag, source: tag.source })),
      assetPaths: Array.from(referencedAssets).sort(),
    });
    notePayloads.push({ path: notePath, bytes, sha256 });
    checksums[notePath] = sha256;
  }

  const manifestAssets: ZipManifestAsset[] = [];
  const assetPayloads: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const bundle of assetBundles) {
    const sha256 = await sha256Hex(bundle.bytes);
    const path = `assets/${bundle.archiveName}`;
    manifestAssets.push({
      fileName: bundle.archiveName,
      path,
      sha256,
      sizeBytes: bundle.bytes.byteLength,
      mimeType: bundle.mimeType,
      originalRelativePath: bundle.record.relativePath,
    });
    assetPayloads.push({ path, bytes: bundle.bytes });
    checksums[path] = sha256;
  }
  const exportedAt = now();
  const manifest: ZipManifest = {
    format: INKSTONE_ZIP_FORMAT,
    schemaVersion: INKSTONE_ZIP_SCHEMA_VERSION,
    appVersion: '0.1.0',
    exportedAt,
    counts: { notebooks: manifestNotebooks.length, notes: manifestNotes.length, assets: manifestAssets.length },
    notebooks: manifestNotebooks,
    notes: manifestNotes,
    assets: manifestAssets,
    checksums,
  };
  const zip = new JSZip();
  zip.file(MANIFEST_FILE, JSON.stringify(manifest, null, 2), { createFolders: false });
  for (const payload of notePayloads) zip.file(payload.path, payload.bytes, { binary: true, createFolders: false });
  for (const payload of assetPayloads) zip.file(payload.path, payload.bytes, { binary: true, createFolders: false });
  let bytes: Uint8Array;
  try {
    bytes = await zip.generateAsync({ type: 'uint8array', compression: 'STORE', mimeType: 'application/zip' });
  } catch (error) {
    throw new ExportError('ZIP_BAD_ARCHIVE', `生成 ZIP 备份失败: ${errorMessage(error)}`);
  }
  throwIfAborted(options.signal);
  const iso = new Date(exportedAt).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return {
    blob: toSafeBlob(bytes, 'application/zip'),
    fileName: `inkstone-vault-${iso}.zip`,
    manifest,
    sizeBytes: bytes.byteLength,
    sha256: await sha256Hex(bytes),
  };
}

function archivedNameUnavailable(name: string, used: Set<string>): boolean {
  return used.has(name);
}

function normalizeTitleKey(title: string): string {
  return title.normalize('NFC').trim().toLowerCase();
}

function nextCollisionTitle(baseTitle: string, usedTitles: Set<string>): string {
  let counter = 1;
  for (;;) {
    const suffix = counter === 1 ? '（副本）' : `（副本 ${counter}）`;
    const candidate = `${baseTitle}${suffix}`;
    if (!usedTitles.has(normalizeTitleKey(candidate))) return candidate;
    counter++;
  }
}

function applyCollisionTitle(content: string, newTitle: string): string {
  const parsed = parseFrontmatter(content);
  const head = content.slice(0, parsed.bodyOffset);
  const body = content.slice(parsed.bodyOffset);
  const heading = /^#[ \t]+.*$/m;
  if (heading.test(body)) return head + body.replace(heading, `# ${newTitle}`);
  return `${head}# ${newTitle}\n\n${body}`;
}

function importedAssetIdsForContent(content: string, assets: readonly StagedAsset[]): string[] {
  const referencedFiles = new Set(extractLocalAssetReferences(content).map((ref) => ref.fileName));
  const ids = new Set<string>();
  for (const asset of assets) {
    if (!asset.importedAssetId) continue;
    if (referencedFiles.has(asset.renamedFileName) || referencedFiles.has(asset.manifest.fileName)) {
      ids.add(asset.importedAssetId);
    }
  }
  return Array.from(ids);
}

interface CreatedNoteRecord {
  id: string;
  tempPath?: string;
  deleted: boolean;
}

async function rollbackImport(
  adapter: StorageAdapter,
  noteRecords: readonly CreatedNoteRecord[],
  createdNotebooks: readonly NotebookRecord[],
): Promise<string[]> {
  const problems: string[] = [];
  for (const record of [...noteRecords].reverse()) {
    if (record.deleted) continue;
    if (record.tempPath && adapter.cleanupTempFile) {
      try { await adapter.cleanupTempFile(record.tempPath); } catch { /* deletion below is authoritative */ }
    }
    try { await adapter.clearPendingWrite(record.id); } catch { /* permanent delete also removes pending rows */ }
    let deleted = false;
    let lastError = '';
    for (let attempt = 0; attempt < 3 && !deleted; attempt++) {
      try {
        await adapter.permanentlyDeleteNote(record.id);
        deleted = true;
      } catch (error) {
        lastError = errorMessage(error);
        if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    if (!deleted) problems.push(`note:${record.id.slice(0, 8)}:${lastError}`);
  }
  for (const notebook of [...createdNotebooks].reverse()) {
    let deleted = false;
    let lastError = '';
    for (let attempt = 0; attempt < 3 && !deleted; attempt++) {
      try {
        await adapter.deleteNotebook(notebook.id, false);
        deleted = true;
      } catch (error) {
        lastError = errorMessage(error);
        if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    if (!deleted) problems.push(`notebook:${notebook.id.slice(0, 8)}:${lastError}`);
  }
  return problems;
}

function stageToken(): string {
  return createUuid().replace(/-/g, '').slice(0, 12);
}

export async function importZipBackup(input: ZipBinaryInput, options: ImportOptions = {}): Promise<ZipImportResult> {
  const started = Date.now();
  const adapter = options.storageAdapter ?? getStorageAdapter();
  const limits = resolveLimits(options.limits);
  const report = (stage: ZipImportStage, fraction: number, detail?: string): void => {
    try {
      options.onProgress?.(stage, fraction, detail);
    } catch {
      // Progress is best-effort UI telemetry. A throwing observer must never
      // abort staging, skip rollback cleanup, or turn a committed import into
      // a partial one through the failure path.
    }
  };
  throwIfAborted(options.signal);
  if (adapter.isReadOnly) throw new ExportError('STORAGE_READ_ONLY', '存储处于只读安全模式，无法恢复备份');
  report('preflight', 0.05, '校验 ZIP 版本、路径、大小与 SHA-256');
  const archive = await inspectArchive(input, limits, options.signal);
  throwIfAborted(options.signal);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const stagedAssets: StagedAsset[] = archive.manifest.assets.map((manifest) => {
    const bytes = new Uint8Array(archive.assetBytes.get(manifest.path) ?? new Uint8Array());
    return {
      manifest,
      bytes,
      renamedFileName: manifest.fileName,
      blob: toSafeBlob(bytes, manifest.mimeType),
      stagingToken: stageToken(),
    };
  });
  const stagedNotes: StagedNote[] = archive.manifest.notes.map((manifest) => {
    const bytes = archive.noteBytes.get(manifest.filePath);
    if (!bytes) throw new ExportError('ZIP_MISSING_ENTRY', `备份缺少文稿: ${manifest.filePath}`);
    let content: string;
    try {
      content = decoder.decode(bytes);
    } catch {
      throw new ExportError('ZIP_BAD_ARCHIVE', `文稿不是有效的 UTF-8 文本: ${manifest.filePath}`);
    }
    return { manifest, content, stagingToken: stageToken() };
  });
  const fail = (reason: string): never => {
    throw new ExportError('ZIP_BAD_ARCHIVE', reason);
  };
  const stagingContext: StagingContext = { assets: stagedAssets, notes: stagedNotes, fail };
  const enterStage = async (stage: ZipImportStage): Promise<void> => {
    throwIfAborted(options.signal);
    if (options.stageInterceptor) await options.stageInterceptor(stage, stagingContext);
    throwIfAborted(options.signal);
  };
  const noteRecords: CreatedNoteRecord[] = [];
  const createdNotebooks: NotebookRecord[] = [];
  const importedNotes: ZipImportResult['notes'] = [];
  const warnings: string[] = [];
  let importedNotebooks = 0;
  let reusedNotebooks = 0;
  let collisionCopies = 0;

  try {
    report('staging', 0.15, '在内存中暂存备份内容');
    await enterStage('staging');

    report('assets', 0.3, '写入图片资源');
    await enterStage('assets');
    throwIfAborted(options.signal);
    const anchor = await adapter.createNote(INBOX_NOTEBOOK_ID, '');
    const anchorRecord: CreatedNoteRecord = { id: anchor.id, deleted: false };
    noteRecords.push(anchorRecord);
    for (const staged of stagedAssets) {
      throwIfAborted(options.signal);
      const restored = await adapter.saveImageAsset(anchor.id, staged.blob, extensionForMime(staged.manifest.mimeType, staged.manifest.fileName));
      staged.importedAssetId = restored.id;
      staged.renamedFileName = restored.fileName;
    }
    const assetNameMap = new Map<string, string>();
    for (const staged of stagedAssets) assetNameMap.set(staged.manifest.fileName, staged.renamedFileName);
    for (const staged of stagedNotes) {
      staged.content = rewriteLocalAssetReferences(staged.content, assetNameMap, (fileName) => CREATED_NOTE_ASSET_PREFIX + fileName);
    }

    report('notebooks', 0.5, '准备笔记本映射');
    await enterStage('notebooks');
    const existingNotebooks = await adapter.listNotebooks();
    const notebookMap = new Map<string, string>();
    for (const source of archive.manifest.notebooks) {
      throwIfAborted(options.signal);
      const existing = existingNotebooks.find((item) => item.id === source.id)
        ?? existingNotebooks.find((item) => item.name.trim() === source.name.trim());
      if (existing) {
        notebookMap.set(source.id, existing.id);
        reusedNotebooks++;
      } else {
        const created = source.color
          ? await adapter.createNotebook(source.name, source.color)
          : await adapter.createNotebook(source.name);
        notebookMap.set(source.id, created.id);
        createdNotebooks.push(created);
        importedNotebooks++;
      }
    }

    report('notes', 0.65, '逐篇写入文稿');
    await enterStage('notes');
    const existingNotes = await adapter.listNotes({ includeTrashed: true });
    const existingIds = new Set(existingNotes.map((note) => note.id));
    const usedTitles = new Set(existingNotes.map((note) => normalizeTitleKey(note.title)));
    const allAssetIds = new Set<string>();
    for (const staged of stagedAssets) if (staged.importedAssetId) allAssetIds.add(staged.importedAssetId);
    const referencedIds = new Set<string>();
    for (const staged of stagedNotes) {
      for (const id of importedAssetIdsForContent(staged.content, stagedAssets)) referencedIds.add(id);
    }
    const orphanAssetIds = Array.from(allAssetIds).filter((id) => !referencedIds.has(id));
    let firstCommitted = false;

    for (const staged of stagedNotes) {
      throwIfAborted(options.signal);
      const manifestNote = staged.manifest;
      const baseTitle = manifestNote.title.trim();
      const collisionCopy = existingIds.has(manifestNote.id) || usedTitles.has(normalizeTitleKey(baseTitle));
      const title = collisionCopy ? nextCollisionTitle(baseTitle, usedTitles) : baseTitle;
      const content = collisionCopy ? applyCollisionTitle(staged.content, title) : staged.content;
      const targetNotebookId = notebookMap.get(manifestNote.notebookId);
      if (!targetNotebookId) throw new ExportError('ZIP_INVALID_MANIFEST', '文稿没有可用的目标笔记本');
      const created = await adapter.createNote(targetNotebookId, '');
      const record: CreatedNoteRecord = { id: created.id, deleted: false };
      noteRecords.push(record);
      const targetHash = await sha256Hex(content);
      const revision = Math.max(created.committedRevision, manifestNote.committedRevision);
      const tempPath = tempPathForFile(created.filePath, stageToken());
      record.tempPath = tempPath;
      const pending: PendingWriteRecord = {
        noteId: created.id,
        targetRevision: revision,
        targetHash,
        baseHash: created.contentHash,
        tempPath,
        stage: 'prepared',
        startedAt: Date.now(),
      };
      await adapter.putPendingWrite(pending);
      await adapter.writeTempAndSwap(created.id, created.filePath, content, targetHash);
      const parsed = parseNoteBody(content, title);
      const finalMeta: NoteMeta = {
        ...created,
        notebookId: targetNotebookId,
        title: collisionCopy ? parsed.title : (parsed.title || title),
        excerpt: parsed.excerpt,
        filePath: created.filePath,
        contentHash: targetHash,
        committedRevision: revision,
        plainText: parsed.plainText,
        wordCount: parsed.wordCount,
        readingMinutes: parsed.readingMinutes,
        isPinned: manifestNote.isPinned,
        isTrashed: manifestNote.isTrashed,
        createdAt: manifestNote.createdAt,
        updatedAt: manifestNote.updatedAt,
      };
      const tags: NoteTagRecord[] = manifestNote.tags.map((tag) => ({
        id: `${created.id}::${tag.tag}`,
        noteId: created.id,
        tag: tag.tag,
        source: tag.source,
      }));
      const assetIds = importedAssetIdsForContent(content, stagedAssets);
      if (!firstCommitted) {
        for (const id of orphanAssetIds) if (!assetIds.includes(id)) assetIds.push(id);
      }
      const commitPayload: CommitNoteIndexPayload = {
        note: finalMeta,
        tags,
        assetIds,
      };
      await adapter.commitNoteIndexTx(commitPayload);
      await adapter.clearPendingWrite(created.id);
      firstCommitted = true;
      usedTitles.add(normalizeTitleKey(finalMeta.title));
      if (collisionCopy) collisionCopies++;
      importedNotes.push({ sourceId: manifestNote.id, noteId: created.id, title: finalMeta.title, collisionCopy });
    }

    report('commit', 0.9, '提交索引并清理恢复锚点');
    await enterStage('commit');
    throwIfAborted(options.signal);
    if (stagedNotes.length === 0 && stagedAssets.length > 0) {
      warnings.push('备份仅包含图片资源，已保留恢复锚点文稿');
    } else {
      await adapter.permanentlyDeleteNote(anchor.id);
      anchorRecord.deleted = true;
    }
    report('done', 1);
    return {
      importedNotebooks,
      reusedNotebooks,
      importedNotes: importedNotes.length,
      collisionCopies,
      importedAssets: stagedAssets.length,
      notes: importedNotes,
      warnings,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    report('rollback', 0.95, '恢复失败，正在回滚本次写入');
    const rollbackProblems = await rollbackImport(adapter, noteRecords, createdNotebooks);
    if (rollbackProblems.length > 0) {
      throw new ExportError('ZIP_ROLLBACK_FAILED', '备份恢复失败，且回滚未能完整完成，请先导出当前文库并检查存储状态', {
        rollbackFailures: rollbackProblems.length,
      });
    }
    if (error instanceof ExportError) throw error;
    throw new ExportError('ZIP_BAD_ARCHIVE', `备份恢复失败，已完整回滚：${errorMessage(error)}`);
  }
}
