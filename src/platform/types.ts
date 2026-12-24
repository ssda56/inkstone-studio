export type ThemeMode = 'cobalt' | 'jade';
export type TagSource = 'yaml' | 'inline' | 'both';
export type SaveStage = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';
export type PendingWriteStage = 'prepared' | 'temp_written' | 'file_swapped';
export type SnapshotReason = 'auto' | 'manual' | 'pre-restore';
export type DiagnosticLevel = 'info' | 'warn' | 'error';
export type DiagnosticSource = 'editor' | 'saver' | 'storage' | 'native' | 'export' | 'window';

export interface NotebookRecord {
  id: string;
  name: string;
  slug: string;
  color?: string;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface NoteMeta {
  id: string;
  notebookId: string;
  title: string;
  excerpt: string;
  filePath: string;
  contentHash: string;
  committedRevision: number;
  plainText: string;
  wordCount: number;
  readingMinutes: number;
  isPinned: boolean;
  isTrashed: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface NoteContentRecord {
  noteId: string;
  content: string;
  contentHash: string;
  updatedAt: number;
}

export interface NoteTagRecord {
  id: string; // `${noteId}::${tag}`
  noteId: string;
  tag: string;
  source: TagSource;
}

export interface RecoveryDraft {
  noteId: string;
  content: string;
  contentHash: string;
  baseHash: string;
  revision: number;
  updatedAt: number;
}

export interface PendingWriteRecord {
  noteId: string;
  targetRevision: number;
  targetHash: string;
  baseHash: string;
  tempPath: string;
  stage: PendingWriteStage;
  startedAt: number;
}

export interface SnapshotRecord {
  id: string;
  noteId: string;
  content: string;
  contentHash: string;
  assetRefsJson: string;
  reason: SnapshotReason;
  createdAt: number;
}

export interface AssetRecord {
  id: string;
  fileName: string;
  relativePath: string;
  contentHash: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: number;
}

export interface NoteAssetRecord {
  id: string; // `${noteId}::${assetId}`
  noteId: string;
  assetId: string;
  updatedAt: number;
}

export interface AssetBlobRecord {
  assetId: string;
  data: Blob;
  mimeType: string;
  /** Cross-runtime byte mirror for environments whose structured clone drops Blob wrappers. */
  bytes?: ArrayBuffer;
}

export interface SettingRecord {
  key: string;
  valueJson: string;
  updatedAt: number;
}

export interface DiagnosticLogRecord {
  id?: number;
  level: DiagnosticLevel;
  source: DiagnosticSource;
  message: string;
  stack?: string;
  createdAt: number;
}

export interface NoteQueryFilter {
  notebookId?: string;
  tag?: string;
  includeTrashed?: boolean;
  onlyTrashed?: boolean;
}

export interface SaveNoteResult {
  noteId: string;
  committedRevision: number;
  contentHash: string;
  skippedNoop: boolean;
  snapshotCreated: boolean;
}

export interface CommitNoteIndexPayload {
  note: NoteMeta;
  tags: NoteTagRecord[];
  assetIds: string[];
  snapshot?: SnapshotRecord;
  maxAutoSnapshots?: number;
}

export interface StartupRecoveryItem {
  noteId: string;
  action: 'index_repaired' | 'draft_recovered' | 'draft_deduplicated' | 'conflict_needs_user';
}

export interface StartupRecoveryReport {
  items: StartupRecoveryItem[];
}

export interface SaveCoordinator {
  notifyChange(noteId: string, content: string, baseHash: string): number;
  flush(noteId: string, reason: 'auto' | 'manual' | 'switch' | 'background'): Promise<SaveNoteResult>;
  applyExternalMutation(
    noteId: string,
    mutator: (current: string) => string,
    reason: 'replace' | 'tags' | 'restore',
  ): Promise<SaveNoteResult>;
  getLiveSnapshot(noteId: string): { content: string; revision: number } | null;
  recoverOnStartup(): Promise<StartupRecoveryReport>;
}

export interface StartupRecoveryOptions {
  onAutoRecoverDraft?: (noteId: string, draft: RecoveryDraft, meta: NoteMeta) => Promise<void>;
  onConflictDraft?: (noteId: string, draft: RecoveryDraft, meta: NoteMeta, copyNoteId?: string) => Promise<void>;
}

export interface StorageAdapter {
  readonly mode: 'capacitor' | 'web';
  readonly isReadOnly?: boolean;

  listNotebooks(): Promise<NotebookRecord[]>;
  createNotebook(name: string, color?: string): Promise<NotebookRecord>;
  renameNotebook(id: string, name: string): Promise<void>;
  deleteNotebook(id: string, moveNotesToInbox: boolean): Promise<void>;

  listNotes(filter?: NoteQueryFilter): Promise<NoteMeta[]>;
  readNoteContent(noteId: string): Promise<string>;
  createNote(notebookId: string, initialContent?: string): Promise<NoteMeta>;
  writeTempAndSwap(noteId: string, filePath: string, content: string, expectedHash: string): Promise<void>;
  commitNoteIndexTx(payload: CommitNoteIndexPayload): Promise<void>;
  moveNote(noteId: string, targetNotebookId: string): Promise<void>;
  trashNote(noteId: string): Promise<void>;
  restoreNote(noteId: string): Promise<void>;
  permanentlyDeleteNote(noteId: string): Promise<void>;

  putPendingWrite(record: PendingWriteRecord): Promise<void>;
  listPendingWrites(): Promise<PendingWriteRecord[]>;
  clearPendingWrite(noteId: string): Promise<void>;
  saveRecoveryDraft(draft: RecoveryDraft): Promise<void>;
  getRecoveryDraft(noteId: string): Promise<RecoveryDraft | null>;
  listAllRecoveryDrafts(): Promise<RecoveryDraft[]>;
  clearRecoveryDraftIfRevision(noteId: string, maxRevision: number): Promise<void>;
  listSnapshots(noteId: string): Promise<SnapshotRecord[]>;

  saveImageAsset(noteId: string, file: Blob, ext: string): Promise<AssetRecord>;
  resolveAssetUrl(relativePath: string): Promise<string>;
  gcUnreferencedAssets(candidateAssetIds: string[]): Promise<number>;

  // Optional extensions for callers that need direct pin/tag/backup/recovery management.
  setNotePinned?(noteId: string, isPinned: boolean): Promise<void>;
  setNoteTags?(noteId: string, tags: NoteTagRecord[]): Promise<void>;
  getSnapshot?(snapshotId: string): Promise<SnapshotRecord | null>;
  saveSnapshot?(noteId: string, content: string, reason: SnapshotReason): Promise<SnapshotRecord>;
  deleteSnapshot?(snapshotId: string): Promise<void>;
  getAssetByRelativePath?(relativePath: string): Promise<AssetRecord | null>;
  readAssetBlob?(assetId: string): Promise<Blob | null>;
  listAssets?(): Promise<AssetRecord[]>;
  listAllSnapshots?(): Promise<SnapshotRecord[]>;
  cleanupTempFile?(tempPath: string): Promise<void>;
  runStorageRecoveryCheck?(options?: StartupRecoveryOptions): Promise<StartupRecoveryReport>;
}

export interface NativeBridge {
  readonly isNative: boolean;
  syncSystemBars(theme: ThemeMode): Promise<void>;
  shareFile(payload: { fileName: string; mimeType: string; data: Blob | string }): Promise<void>;
  saveBackupToExternal(payload: { fileName: string; data: Blob }): Promise<void>;
  hapticLight(): Promise<void>;
  onKeyboardChange(cb: (info: { visible: boolean; height: number }) => void): () => void;
  onBackButton(cb: () => boolean): () => void;
  onAppBackground(cb: () => void): () => void;
}