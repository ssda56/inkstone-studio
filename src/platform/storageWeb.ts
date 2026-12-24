import Dexie from 'dexie';
import { sha256Hex } from '../core/hash';
import { db as defaultDb, type InkstoneDatabase } from './db';
import {
  applyCommitIndexTx,
  blobToUint8Array,
  collectUnreferencedAssetsInTx,
  createUuid,
  ensureInboxNotebook,
  guardWritable,
  INBOX_NOTEBOOK_ID,
  isSafeRelativeVaultPath,
  parseNoteBody,
  NoteContentReadError,
  pendingForSwap,
  resolveAssetIdsForContent,
  runStartupRecoveryForAdapter,
  slugifyNotebookName,
  tempPathForFile,
  VAULT_ROOT,
} from './storageShared';
import type {
  AssetRecord,
  CommitNoteIndexPayload,
  NoteAssetRecord,
  NoteMeta,
  NoteTagRecord,
  NotebookRecord,
  NoteQueryFilter,
  PendingWriteRecord,
  RecoveryDraft,
  SnapshotRecord,
  SnapshotReason,
  StartupRecoveryOptions,
  StartupRecoveryReport,
  StorageAdapter,
} from './types';

const WEB_TEMP_PREFIX = '__web_temp__:';

export function buildNoteFilePath(notebookSlug: string, noteId: string): string {
  return `notebooks/${notebookSlug}/${noteId}.md`;
}

export function buildAssetMarkdownRef(noteFilePath: string, fileName: string): string {
  const depth = noteFilePath.split('/').length - 1;
  const prefix = Array.from({ length: depth }, () => '..').join('/') || '.';
  return `${prefix}/assets/${fileName}`;
}

function normalizeMimeForExt(ext: string, file: Blob): { cleanExt: string; mimeType: string } {
  const cleanExt = ext.trim().toLowerCase().replace(/^\./, '').replace(/[^a-z0-9]/g, '') || 'png';
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
  };
  return { cleanExt: cleanExt === 'jpeg' ? 'jpg' : cleanExt, mimeType: file.type || map[cleanExt] || 'image/png' };
}

export class WebStorageAdapter implements StorageAdapter {
  readonly mode = 'web' as const;
  private readonly db: InkstoneDatabase;
  private extraReadOnly: boolean;

  constructor(dbInstance: InkstoneDatabase = defaultDb, options?: { readOnly?: boolean }) {
    this.db = dbInstance;
    this.extraReadOnly = options?.readOnly ?? false;
  }

  get isReadOnly(): boolean {
    return this.extraReadOnly;
  }

  setReadOnly(value: boolean): void {
    this.extraReadOnly = value;
  }

  private ensureWritable(): void {
    guardWritable(this.db, this.extraReadOnly);
  }

  private async readTempRecord(tempPath: string): Promise<string | null> {
    const key = `${WEB_TEMP_PREFIX}${tempPath}`;
    const record = await this.db.note_contents.get(key);
    return record ? record.content : null;
  }

  private async writeTempRecord(tempPath: string, content: string, contentHash: string): Promise<void> {
    const key = `${WEB_TEMP_PREFIX}${tempPath}`;
    await this.db.note_contents.put({ noteId: key, content, contentHash, updatedAt: Date.now() });
  }

  async listNotebooks(): Promise<NotebookRecord[]> {
    await ensureInboxNotebook(this.db);
    return this.db.notebooks.orderBy('sortOrder').toArray();
  }

  async createNotebook(name: string, color?: string): Promise<NotebookRecord> {
    this.ensureWritable();
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Notebook name cannot be empty');
    const id = createUuid();
    const baseSlug = slugifyNotebookName(trimmed, id);
    let slug = baseSlug;
    let counter = 1;
    while (await this.db.notebooks.where('slug').equals(slug).first()) {
      slug = `${baseSlug}-${id.slice(0, 4)}${counter > 1 ? String(counter) : ''}`;
      counter++;
    }
    const maxOrder = (await this.db.notebooks.orderBy('sortOrder').last())?.sortOrder ?? 0;
    const now = Date.now();
    const record: NotebookRecord = {
      id,
      name: trimmed,
      slug,
      ...(color ? { color } : {}),
      sortOrder: maxOrder + 1,
      createdAt: now,
      updatedAt: now,
    };
    await this.db.notebooks.add(record);
    return record;
  }

  async renameNotebook(id: string, name: string): Promise<void> {
    this.ensureWritable();
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Notebook name cannot be empty');
    await this.db.notebooks.update(id, { name: trimmed, updatedAt: Date.now() });
  }

  async deleteNotebook(id: string, moveNotesToInbox: boolean): Promise<void> {
    this.ensureWritable();
    if (id === INBOX_NOTEBOOK_ID) throw new Error('Inbox notebook cannot be deleted');
    await ensureInboxNotebook(this.db);
    const notes = await this.db.notes.where('notebookId').equals(id).toArray();
    if (moveNotesToInbox) {
      for (const note of notes) {
        await this.moveNote(note.id, INBOX_NOTEBOOK_ID);
      }
    } else {
      for (const note of notes) {
        await this.permanentlyDeleteNote(note.id);
      }
    }
    await this.db.notebooks.delete(id);
  }

  async listNotes(filter?: NoteQueryFilter): Promise<NoteMeta[]> {
    const notes: NoteMeta[] = await this.db.notes.toArray();
    let result = notes.filter((n) => {
      if (filter?.onlyTrashed) return n.isTrashed;
      if (filter?.notebookId && n.notebookId !== filter.notebookId) return false;
      if (!filter?.includeTrashed && n.isTrashed) return false;
      return true;
    });
    if (filter?.tag) {
      const tag = filter.tag.trim().toLowerCase().replace(/^#/, '');
      const tagRows = await this.db.note_tags.where('tag').equals(tag).toArray();
      const noteIds = new Set(tagRows.map((t) => t.noteId));
      result = result.filter((n) => noteIds.has(n.id));
    }
    return result.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  async readNoteContent(noteId: string): Promise<string> {
    const record = await this.db.note_contents.get(noteId).catch((cause) => { throw new NoteContentReadError(noteId, cause); });
    if (typeof record?.content === 'string') {
      if (!record.content && record.contentHash !== await sha256Hex('')) throw new NoteContentReadError(noteId);
      return record.content;
    }
    if (!(await this.db.notes.get(noteId))) throw new Error(`Note not found: ${noteId}`);
    throw new NoteContentReadError(noteId);
  }

  async createNote(notebookId: string, initialContent = ''): Promise<NoteMeta> {
    this.ensureWritable();
    await ensureInboxNotebook(this.db);
    const targetNotebook = (await this.db.notebooks.get(notebookId)) ?? (await this.db.notebooks.get(INBOX_NOTEBOOK_ID))!;
    const id = createUuid();
    const now = Date.now();
    const filePath = buildNoteFilePath(targetNotebook.slug, id);
    const parsed = parseNoteBody(initialContent);
    const contentHash = await sha256Hex(initialContent);
    const meta: NoteMeta = {
      id,
      notebookId: targetNotebook.id,
      title: parsed.title,
      excerpt: parsed.excerpt,
      filePath,
      contentHash,
      committedRevision: 0,
      plainText: parsed.plainText,
      wordCount: parsed.wordCount,
      readingMinutes: parsed.readingMinutes,
      isPinned: false,
      isTrashed: false,
      createdAt: now,
      updatedAt: now,
    };
    const assetIds = await resolveAssetIdsForContent(this.db, initialContent);
    await this.db.transaction('rw', [this.db.notes, this.db.note_contents, this.db.note_tags, this.db.note_assets, this.db.snapshots, this.db.pending_writes], async () => {
      await this.db.notes.add(meta);
      await this.writeTempAndSwap(id, filePath, initialContent, contentHash);
      await this.commitNoteIndexTx({
        note: meta,
        tags: parsed.inlineTags.map((tag) => ({ id: `${id}::${tag}`, noteId: id, tag, source: 'inline' as const })),
        assetIds,
      });
    });
    return meta;
  }

  async writeTempAndSwap(noteId: string, filePath: string, content: string, expectedHash: string): Promise<void> {
    this.ensureWritable();
    if (!isSafeRelativeVaultPath(filePath)) throw new Error(`Unsafe note filePath: ${filePath}`);
    const pending = await pendingForSwap(this.db, noteId, filePath, expectedHash);
    const tempPath = pending?.tempPath ?? tempPathForFile(filePath, createUuid().slice(0, 12));
    // Stage temp record in note_contents under a non-canonical temp key, read back and verify SHA-256 before swap.
    await this.writeTempRecord(tempPath, content, expectedHash);
    const staged = await this.readTempRecord(tempPath);
    if (staged === null || (await Dexie.waitFor(sha256Hex(staged))) !== expectedHash) {
      throw new Error('Temp content hash verification failed');
    }
    if (pending) await this.db.pending_writes.update(noteId, { stage: 'temp_written' });
    await this.db.transaction('rw', [this.db.note_contents, this.db.pending_writes], async () => {
      await this.db.note_contents.put({ noteId, content, contentHash: expectedHash, updatedAt: Date.now() });
      if (pending) await this.db.pending_writes.update(noteId, { stage: 'file_swapped' });
      await this.db.note_contents.delete(`${WEB_TEMP_PREFIX}${tempPath}`);
    });
  }

  async commitNoteIndexTx(payload: CommitNoteIndexPayload): Promise<void> {
    this.ensureWritable();
    await applyCommitIndexTx(this.db, payload);
  }

  async moveNote(noteId: string, targetNotebookId: string): Promise<void> {
    this.ensureWritable();
    const meta = await this.db.notes.get(noteId);
    if (!meta) throw new Error(`Note not found: ${noteId}`);
    const notebook = await this.db.notebooks.get(targetNotebookId);
    if (!notebook) throw new Error(`Notebook not found: ${targetNotebookId}`);
    const nextFilePath = buildNoteFilePath(notebook.slug, noteId);
    await this.db.notes.update(noteId, { notebookId: notebook.id, filePath: nextFilePath, updatedAt: Date.now() });
  }

  async trashNote(noteId: string): Promise<void> {
    this.ensureWritable();
    await this.db.notes.update(noteId, { isTrashed: true, isPinned: false, updatedAt: Date.now() });
  }

  async restoreNote(noteId: string): Promise<void> {
    this.ensureWritable();
    await this.db.notes.update(noteId, { isTrashed: false, updatedAt: Date.now() });
  }

  async permanentlyDeleteNote(noteId: string): Promise<void> {
    this.ensureWritable();
    const links = await this.db.note_assets.where('noteId').equals(noteId).toArray();
    const candidateIds = links.map((l) => l.assetId);
    await this.db.transaction('rw', [this.db.notes, this.db.note_contents, this.db.note_tags, this.db.note_assets, this.db.recovery_drafts, this.db.pending_writes, this.db.snapshots], async () => {
      await this.db.notes.delete(noteId);
      await this.db.note_contents.delete(noteId);
      await this.db.note_tags.where('noteId').equals(noteId).delete();
      await this.db.note_assets.where('noteId').equals(noteId).delete();
      await this.db.recovery_drafts.delete(noteId);
      await this.db.pending_writes.delete(noteId);
      await this.db.snapshots.where('noteId').equals(noteId).delete();
    });
    await this.gcUnreferencedAssets(candidateIds);
  }

  async putPendingWrite(record: PendingWriteRecord): Promise<void> {
    this.ensureWritable();
    await this.db.pending_writes.put({ ...record });
  }

  async listPendingWrites(): Promise<PendingWriteRecord[]> {
    return this.db.pending_writes.orderBy('startedAt').toArray();
  }

  async clearPendingWrite(noteId: string): Promise<void> {
    this.ensureWritable();
    await this.db.pending_writes.delete(noteId);
  }

  async saveRecoveryDraft(draft: RecoveryDraft): Promise<void> {
    this.ensureWritable();
    await this.db.recovery_drafts.put({ ...draft });
  }

  async getRecoveryDraft(noteId: string): Promise<RecoveryDraft | null> {
    return (await this.db.recovery_drafts.get(noteId)) ?? null;
  }

  async listAllRecoveryDrafts(): Promise<RecoveryDraft[]> {
    return this.db.recovery_drafts.orderBy('updatedAt').toArray();
  }

  async clearRecoveryDraftIfRevision(noteId: string, maxRevision: number): Promise<void> {
    this.ensureWritable();
    await this.db.transaction('rw', [this.db.recovery_drafts], async () => {
      const existing = await this.db.recovery_drafts.get(noteId);
      if (existing && existing.revision <= maxRevision) {
        await this.db.recovery_drafts.delete(noteId);
      }
    });
  }

  async listSnapshots(noteId: string): Promise<SnapshotRecord[]> {
    const rows = await this.db.snapshots.where('noteId').equals(noteId).toArray();
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  async getSnapshot(snapshotId: string): Promise<SnapshotRecord | null> {
    return (await this.db.snapshots.get(snapshotId)) ?? null;
  }

  async saveSnapshot(noteId: string, content: string, reason: SnapshotReason): Promise<SnapshotRecord> {
    this.ensureWritable();
    const contentHash = await sha256Hex(content);
    const assetIds = await resolveAssetIdsForContent(this.db, content);
    const snap: SnapshotRecord = {
      id: createUuid(),
      noteId,
      content,
      contentHash,
      assetRefsJson: JSON.stringify(assetIds),
      reason,
      createdAt: Date.now(),
    };
    await this.db.snapshots.add(snap);
    if (reason === 'auto') {
      const all = await this.listSnapshots(noteId);
      const autos = all.filter((s) => s.reason === 'auto');
      if (autos.length > 10) {
        await this.db.snapshots.bulkDelete(autos.slice(10).map((s) => s.id));
      }
    }
    return snap;
  }

  async deleteSnapshot(snapshotId: string): Promise<void> {
    this.ensureWritable();
    await this.db.snapshots.delete(snapshotId);
  }

  async setNotePinned(noteId: string, isPinned: boolean): Promise<void> {
    this.ensureWritable();
    await this.db.notes.update(noteId, { isPinned, updatedAt: Date.now() });
  }

  async setNoteTags(noteId: string, tags: NoteTagRecord[]): Promise<void> {
    this.ensureWritable();
    await this.db.transaction('rw', [this.db.note_tags], async () => {
      await this.db.note_tags.where('noteId').equals(noteId).delete();
      if (tags.length > 0) await this.db.note_tags.bulkPut(tags.map((t) => ({ ...t, id: `${noteId}::${t.tag}` })));
    });
  }

  async saveImageAsset(noteId: string, file: Blob, ext: string): Promise<AssetRecord> {
    this.ensureWritable();
    const bytes = new Uint8Array(await blobToUint8Array(file));
    const contentHash = await sha256Hex(bytes);
    const existing = await this.db.assets.where('contentHash').equals(contentHash).first();
    const { cleanExt, mimeType } = normalizeMimeForExt(ext, file);
    if (existing) {
      await this.linkAssetToNote(existing.id, noteId);
      return existing;
    }
    const id = createUuid();
    const fileName = `img-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${id.slice(0, 6)}.${cleanExt}`;
    const relativePath = `assets/${fileName}`;
    const record: AssetRecord = {
      id,
      fileName,
      relativePath,
      contentHash,
      mimeType,
      sizeBytes: bytes.byteLength,
      createdAt: Date.now(),
    };
    await this.db.transaction('rw', [this.db.assets, this.db.asset_blobs, this.db.note_assets], async () => {
      await this.db.assets.add(record);
      await this.db.asset_blobs.put({ assetId: id, data: new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: mimeType }), mimeType, bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer });
      await this.db.note_assets.put({ id: `${noteId}::${id}`, noteId, assetId: id, updatedAt: Date.now() });
    });
    return record;
  }

  private async linkAssetToNote(assetId: string, noteId: string): Promise<void> {
    const linkId = `${noteId}::${assetId}`;
    const existing = await this.db.note_assets.get(linkId);
    if (existing) {
      await this.db.note_assets.update(linkId, { updatedAt: Date.now() });
    } else {
      const link: NoteAssetRecord = { id: linkId, noteId, assetId, updatedAt: Date.now() };
      await this.db.note_assets.put(link);
    }
  }

  async linkAssetToExistingNote(noteId: string, assetId: string): Promise<void> {
    this.ensureWritable();
    await this.linkAssetToNote(assetId, noteId);
  }

  async resolveAssetUrl(relativePath: string): Promise<string> {
    const asset = await this.findAssetByPath(relativePath);
    if (!asset) throw new Error('Asset not found');
    const blobRecord = await this.db.asset_blobs.get(asset.id);
    if (!blobRecord) throw new Error('Asset blob not found');
    const bytes = await readStoredAssetBytes(blobRecord);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:${blobRecord.mimeType};base64,${btoa(binary)}`;
  }

  async readAssetBlob(assetId: string): Promise<Blob | null> {
    const rec = await this.db.asset_blobs.get(assetId);
    if (!rec) return null;
    const bytes = await readStoredAssetBytes(rec);
    const copy = new Uint8Array(bytes);
    return new Blob([copy.buffer as ArrayBuffer], { type: rec.mimeType });
  }

  async getAssetByRelativePath(relativePath: string): Promise<AssetRecord | null> {
    return this.findAssetByPath(relativePath);
  }

  private async findAssetByPath(relativePath: string): Promise<AssetRecord | null> {
    const fileName = relativePath.split('/').pop() ?? relativePath;
    if (!fileName) return null;
    return (await this.db.assets.where('fileName').equals(fileName).first()) ?? null;
  }

  async listAssets(): Promise<AssetRecord[]> {
    return this.db.assets.toArray();
  }

  async listAllSnapshots(): Promise<SnapshotRecord[]> {
    return this.db.snapshots.toArray();
  }

  async gcUnreferencedAssets(candidateAssetIds: string[]): Promise<number> {
    this.ensureWritable();
    const removed = await this.db.transaction('rw', [this.db.assets, this.db.asset_blobs, this.db.note_assets, this.db.snapshots], () =>
      collectUnreferencedAssetsInTx(this.db, candidateAssetIds),
    );
    return removed.length;
  }

  async cleanupTempFile(tempPath: string): Promise<void> {
    await this.db.note_contents.delete(`${WEB_TEMP_PREFIX}${tempPath}`).catch(() => undefined);
  }

  async runStorageRecoveryCheck(options?: StartupRecoveryOptions): Promise<StartupRecoveryReport> {
    this.ensureWritable();
    return runStartupRecoveryForAdapter(
      this.db,
      {
        readDiskContent: async (noteId) => {
          const rec = await this.db.note_contents.get(noteId);
          return rec ? rec.content : null;
        },
        cleanupTempFile: (tempPath) => this.cleanupTempFile(tempPath),
        listLeftoverTempPaths: async () => {
          const allContents = await this.db.note_contents.toArray();
          return allContents
            .map((r) => r.noteId)
            .filter((id) => id.startsWith(WEB_TEMP_PREFIX))
            .map((id) => id.slice(WEB_TEMP_PREFIX.length));
        },
        readTempContent: (tempPath: string) => this.readTempRecord(tempPath),
        writeContentForIndexRepair: async (noteId, content, hash) => {
          await this.db.note_contents.put({ noteId, content, contentHash: hash, updatedAt: Date.now() });
        },
        createConflictCopy: async (meta, draftContent) => {
          const created = await this.createNote(meta.notebookId, draftContent);
          return created.id;
        },
      },
      options,
    );
  }

  async exportVaultMetadataForBackup() {
    void VAULT_ROOT;
    return { notebooks: await this.listNotebooks(), notes: await this.listNotes({ includeTrashed: true }) };
  }
}

export const webStorageAdapter = new WebStorageAdapter();
export const storageWeb = webStorageAdapter;
async function readStoredAssetBytes(rec: { data: Blob; bytes?: ArrayBuffer }): Promise<Uint8Array> {
  if (rec.data && (typeof rec.data.arrayBuffer === 'function' || typeof rec.data.stream === 'function')) {
    try {
      const viaBlob = await blobToUint8Array(rec.data);
      if (viaBlob.byteLength > 0) return viaBlob;
    } catch {
      // Fall back to ArrayBuffer mirror.
    }
  }
  if (rec.bytes) return new Uint8Array(rec.bytes);
  return new Uint8Array(await blobToUint8Array(rec.data));
}