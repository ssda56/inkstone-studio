import Dexie, { type Table, type Transaction } from 'dexie';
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
export const INKSTONE_DB_VERSION = 1;
export const INKSTONE_TABLE_NAMES = [
  'notebooks',
  'notes',
  'note_contents',
  'note_tags',
  'recovery_drafts',
  'pending_writes',
  'snapshots',
  'assets',
  'note_assets',
  'asset_blobs',
  'settings',
  'diagnostic_logs',
] as const;

export const INKSTONE_SCHEMA_V1: Record<string, string> = {
  notebooks: 'id, &slug, sortOrder, updatedAt',
  notes: 'id, notebookId, &filePath, isPinned, isTrashed, updatedAt, [notebookId+isTrashed], [isTrashed+updatedAt]',
  note_contents: 'noteId, updatedAt',
  note_tags: 'id, noteId, tag, source, [noteId+tag]',
  recovery_drafts: 'noteId, revision, updatedAt',
  pending_writes: 'noteId, stage, startedAt',
  snapshots: 'id, noteId, [noteId+createdAt], reason, createdAt',
  assets: 'id, &fileName, &relativePath, contentHash, createdAt',
  note_assets: 'id, noteId, assetId, updatedAt, [noteId+assetId]',
  asset_blobs: 'assetId',
  settings: 'key, updatedAt',
  diagnostic_logs: '++id, level, source, createdAt',
};

type MigrationFn = (tx: Transaction) => Promise<void> | void;
/**
 * Explicit forward migrations keyed by target schema version.
 * Every future bump MUST add an entry here AND register db.version(n).stores(...).upgrade(...).
 * Destructive resets (Dexie.delete / clear-all) are strictly forbidden.
 */
export const INKSTONE_FORWARD_MIGRATIONS: Record<number, MigrationFn> = {};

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
    this.version(1)
      .stores(INKSTONE_SCHEMA_V1)
      .upgrade(async (tx) => {
        const migrate = INKSTONE_FORWARD_MIGRATIONS[1];
        if (migrate) await migrate(tx);
      });
  }
}

export const db = new InkstoneDatabase();
let activeDatabase: InkstoneDatabase = db;
const readOnlySafeModeReasons = new WeakMap<InkstoneDatabase, string>();

export function getActiveDatabase(): InkstoneDatabase {
  return activeDatabase;
}

export function setActiveDatabase(instance: InkstoneDatabase): void {
  activeDatabase = instance;
}

export function markDatabaseReadOnlySafeMode(instance: InkstoneDatabase, reason: string): void {
  readOnlySafeModeReasons.set(instance, reason);
}

export function isDatabaseInSafeMode(instance: InkstoneDatabase = activeDatabase): boolean {
  return readOnlySafeModeReasons.has(instance);
}

export function getDatabaseSafeModeReason(instance: InkstoneDatabase = activeDatabase): string | undefined {
  return readOnlySafeModeReasons.get(instance);
}

export function assertDatabaseWritable(instance: InkstoneDatabase = activeDatabase): void {
  const reason = readOnlySafeModeReasons.get(instance);
  if (reason !== undefined) {
    throw new Error(`Database is in read-only safe mode: ${reason || 'migration/open failure'}`);
  }
}

export interface DatabaseOpenResult {
  ok: boolean;
  readOnlySafeMode: boolean;
  errorMessage?: string;
}

/**
 * Checks that all 12 architecture tables and their expected indexes exist after open.
 */
export function verifySchemaCompatibility(instance: InkstoneDatabase): void {
  const actualNames = instance.tables.map((t) => t.name).sort();
  const expectedNames = [...INKSTONE_TABLE_NAMES].sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    throw new Error(`Schema table mismatch: expected 12 tables, found ${actualNames.join(',')}`);
  }
  for (const table of instance.tables) {
    const expectedSpec = INKSTONE_SCHEMA_V1[table.name];
    if (!expectedSpec) continue;
    const expectedIndexes = expectedSpec
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const normalizeIndexName = (name: string) => name.replace(/^\+\+/, '').replace(/^&/, '');
    const actualIndexes = new Set([
      normalizeIndexName(table.schema.primKey.name),
      ...table.schema.indexes.map((idx) => normalizeIndexName(idx.name)),
    ]);
    for (const indexName of expectedIndexes) {
      const normalizedIndexName = normalizeIndexName(indexName);
      if (!actualIndexes.has(normalizedIndexName)) {
        throw new Error(`Missing index ${indexName} on table ${table.name}`);
      }
    }
  }
}

/**
 * Opens IndexedDB safely and runs schema compatibility checks.
 * NEVER calls Dexie.delete() or wipes tables on migration failure;
 * marks this database instance read-only safe mode so write paths refuse to mutate data.
 */
export async function safeOpenDatabase(instance: InkstoneDatabase = activeDatabase): Promise<DatabaseOpenResult> {
  try {
    await instance.open();
    verifySchemaCompatibility(instance);
    readOnlySafeModeReasons.delete(instance);
    return { ok: true, readOnlySafeMode: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    markDatabaseReadOnlySafeMode(instance, message.slice(0, 200));
    return { ok: false, readOnlySafeMode: true, errorMessage: message };
  }
}