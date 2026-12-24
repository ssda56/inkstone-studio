import Dexie, { type Table } from 'dexie';
import type {
  AssetBlobRecord,
  AssetRecord,
  DiagnosticLogRecord,
  NotebookRecord,
  NoteAssetRecord,
  NoteContentRecord,
  NoteMeta,
  NoteTagRecord,
  PendingWriteRecord,
  RecoveryDraft,
  SettingRecord,
  SnapshotRecord,
} from './types';

export const INKSTONE_DB_NAME = 'inkstone_mobile_vault';

export class InkstoneDatabase extends Dexie {
  notebooks!: Table<NotebookRecord, string>;
  notes!: Table<NoteMeta, string>;
  note_contents!: Table<NoteContentRecord, string>;
  note_tags!: Table<NoteTagRecord, string>;
  recovery_drafts!: Table<RecoveryDraft, string>;
  pending_writes!: Table<PendingWriteRecord, string>;
  snapshots!: Table<SnapshotRecord, string>;
  assets!: Table<AssetRecord, string>;
  note_assets!: Table<NoteAssetRecord, string>;
  asset_blobs!: Table<AssetBlobRecord, string>;
  settings!: Table<SettingRecord, string>;
  diagnostic_logs!: Table<DiagnosticLogRecord, number>;

  constructor(name: string = INKSTONE_DB_NAME) {
    super(name);
    this.version(1).stores({
      notebooks: 'id, &slug, sortOrder, updatedAt',
      notes: 'id, notebookId, &filePath, isPinned, isTrashed, updatedAt',
      note_contents: 'noteId, updatedAt',
      note_tags: 'id, noteId, tag, source',
      recovery_drafts: 'noteId, revision, updatedAt',
      pending_writes: 'noteId, stage, startedAt',
      snapshots: 'id, noteId, [noteId+createdAt], reason, createdAt',
      assets: 'id, &fileName, &relativePath, contentHash, createdAt',
      note_assets: 'id, noteId, assetId, updatedAt',
      asset_blobs: 'assetId',
      settings: 'key, updatedAt',
      diagnostic_logs: '++id, level, source, createdAt',
    });
  }
}

export const db = new InkstoneDatabase();

export interface DatabaseOpenResult {
  ok: boolean;
  readOnlySafeMode: boolean;
  errorMessage?: string;
}

/**
 * Opens IndexedDB safely. NEVER deletes or wipes the database on migration error;
 * callers must enter read-only safe mode and guide users to export backups instead.
 */
export async function safeOpenDatabase(instance: InkstoneDatabase = db): Promise<DatabaseOpenResult> {
  try {
    await instance.open();
    return { ok: true, readOnlySafeMode: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, readOnlySafeMode: true, errorMessage: message };
  }
}
