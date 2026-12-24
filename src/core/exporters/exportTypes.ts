import type {
  AssetRecord,
  NoteMeta,
  NotebookRecord,
  TagSource,
  ThemeMode,
} from '../../platform/types';

export type ExportFormat = 'markdown' | 'html' | 'docx' | 'png' | 'zip';

export interface ExportAssetSnapshot {
  /** Original reference found in Markdown, e.g. ../assets/img-x.png */
  reference: string;
  /** Canonical vault-relative path, e.g. assets/img-x.png */
  relativePath: string;
  fileName: string;
  assetId: string | null;
  mimeType: string;
  contentHash: string | null;
  sizeBytes: number;
  /** Base64 payload without data: prefix (immutable copy). */
  base64: string;
  dataUri: string;
}

export interface NoteExportSnapshot {
  noteId: string;
  /** Exact Markdown body captured at click/lock time. */
  content: string;
  /** Body SHA-256 (via core/hash with LAN fallback). */
  contentHash: string;
  /** Live SaveCoordinator revision when present, otherwise committed revision. */
  revision: number;
  committedRevision: number;
  /** True when the snapshot came from uncommitted editor/coordinator memory. */
  fromLiveMemory: boolean;
  lockedAt: number;
  meta: NoteMeta;
  notebook: NotebookRecord | null;
  theme: ThemeMode;
  warnings?: readonly string[];
  assets: readonly ExportAssetSnapshot[];
}

export interface ExportArtifact {
  format: Exclude<ExportFormat, 'zip'>;
  fileName: string;
  mimeType: string;
  data: Blob | string;
  /** Present for split PNG long-image exports. */
  parts?: ExportArtifact[];
  warnings: string[];
  revision: number;
  contentHash: string;
}

export interface ExportCommonOptions {
  theme?: ThemeMode;
  authorSeal?: string;
  signal?: AbortSignal;
  /** Extra font/style CSS overrides to inline (still sanitized for external URLs). */
  extraCss?: string;
}

export const INKSTONE_ZIP_FORMAT = 'inkstone-vault-backup' as const;
export const INKSTONE_ZIP_SCHEMA_VERSION = 1 as const;
export const SUPPORTED_ZIP_SCHEMA_VERSIONS: readonly number[] = [1];

export interface ZipManifestNotebook {
  id: string;
  name: string;
  slug: string;
  color?: string;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface ZipManifestTag {
  tag: string;
  source: TagSource;
}

export interface ZipManifestNote {
  id: string;
  notebookId: string;
  title: string;
  filePath: string;
  sha256: string;
  sizeBytes: number;
  isPinned: boolean;
  isTrashed: boolean;
  createdAt: number;
  updatedAt: number;
  committedRevision: number;
  tags: ZipManifestTag[];
  assetPaths: string[];
}

export interface ZipManifestAsset {
  fileName: string;
  path: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  originalRelativePath: string;
}

export interface ZipManifest {
  format: typeof INKSTONE_ZIP_FORMAT;
  schemaVersion: number;
  appVersion?: string;
  exportedAt: number;
  counts: { notebooks: number; notes: number; assets: number };
  notebooks: ZipManifestNotebook[];
  notes: ZipManifestNote[];
  assets: ZipManifestAsset[];
  /** Top-level integrity map: archive path -> sha256 hex. */
  checksums: Record<string, string>;
}

export interface ZipExportLimits {
  maxArchiveBytes: number;
  maxTotalUncompressedBytes: number;
  maxEntryUncompressedBytes: number;
  maxEntries: number;
  maxCompressionRatio: number;
  maxManifestBytes: number;
  minSchemaVersion: number;
  maxSchemaVersion: number;
}

export const DEFAULT_ZIP_LIMITS: ZipExportLimits = {
  maxArchiveBytes: 512 * 1024 * 1024,
  maxTotalUncompressedBytes: 1024 * 1024 * 1024,
  maxEntryUncompressedBytes: 128 * 1024 * 1024,
  maxEntries: 20000,
  maxCompressionRatio: 200,
  maxManifestBytes: 16 * 1024 * 1024,
  minSchemaVersion: 1,
  maxSchemaVersion: 1,
};

export interface ZipExportResult {
  blob: Blob;
  fileName: string;
  manifest: ZipManifest;
  sizeBytes: number;
  sha256: string;
}

export interface ZipPreflightSummary {
  manifest: ZipManifest;
  entryCount: number;
  totalUncompressedBytes: number;
  warnings: string[];
}

export interface ZipImportedNoteResult {
  sourceId: string;
  noteId: string;
  title: string;
  collisionCopy: boolean;
}

export interface ZipImportResult {
  importedNotebooks: number;
  reusedNotebooks: number;
  importedNotes: number;
  collisionCopies: number;
  importedAssets: number;
  notes: ZipImportedNoteResult[];
  warnings: string[];
  durationMs: number;
}

export type ZipImportStage =
  | 'preflight'
  | 'staging'
  | 'assets'
  | 'notebooks'
  | 'notes'
  | 'commit'
  | 'rollback'
  | 'done';

export interface ZipImportOptions {
  limits?: Partial<ZipExportLimits>;
  signal?: AbortSignal;
  onProgress?: (stage: ZipImportStage, fraction: number, detail?: string) => void;
  /** Optional test/integration hook run inside staging before committing into the live vault. */
  stageInterceptor?: (stage: ZipImportStage, context: StagingContext) => Promise<void> | void;
}

export interface StagedAsset {
  manifest: ZipManifestAsset;
  bytes: Uint8Array;
  renamedFileName: string;
  blob: Blob;
  stagingToken: string;
  importedAssetId?: string;
  /** Original filename -> final filename mapping for Markdown rewrite. */
}

export interface StagedNote {
  manifest: ZipManifestNote;
  content: string;
  stagingToken: string;
}

export interface StagingContext {
  assets: StagedAsset[];
  notes: StagedNote[];
  /** Abort the import cleanly (rolls back staging) when called with an error. */
  fail: (reason: string) => never;
}

export type ExportErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'NOTE_NOT_FOUND'
  | 'ZIP_BAD_ARCHIVE'
  | 'ZIP_SLIP'
  | 'ZIP_TOO_LARGE'
  | 'ZIP_BOMB_RATIO'
  | 'ZIP_TOO_MANY_ENTRIES'
  | 'ZIP_MISSING_MANIFEST'
  | 'ZIP_INVALID_MANIFEST'
  | 'ZIP_UNSUPPORTED_VERSION'
  | 'ZIP_CHECKSUM_MISMATCH'
  | 'ZIP_MISSING_ENTRY'
  | 'ZIP_ROLLBACK_FAILED'
  | 'STORAGE_READ_ONLY'
  | 'IMAGE_ENCODE_FAILED'
  | 'EXPORT_ABORTED';

export class ExportError extends Error {
  readonly code: ExportErrorCode;
  readonly details?: Record<string, string | number | boolean>;
  constructor(code: ExportErrorCode, message: string, details?: Record<string, string | number | boolean>) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
    if (details) this.details = details;
  }
}

export function sanitizeDownloadFileName(name: string, fallback = 'export'): string {
  const cleaned = name
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ExportError('EXPORT_ABORTED', 'Export/import operation was aborted');
}

export type { AssetRecord };
