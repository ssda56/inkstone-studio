import { Capacitor, registerPlugin } from '@capacitor/core';
import { Directory, Encoding, Filesystem, type FileInfo } from '@capacitor/filesystem';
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
import { buildNoteFilePath } from './storageWeb';
import type {
  AssetRecord,
  CommitNoteIndexPayload,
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

/** Minimal Filesystem surface used by CapacitorStorageAdapter (allows deterministic fault injection in tests). */
export interface VaultFilesystem {
  readFile(options: { path: string; directory?: Directory; encoding?: Encoding }): Promise<{ data: string | Blob }>;
  writeFile(options: { path: string; data: string; directory?: Directory; encoding?: Encoding; recursive?: boolean }): Promise<{ uri: string }>;
  deleteFile(options: { path: string; directory?: Directory }): Promise<void>;
  mkdir(options: { path: string; directory?: Directory; recursive?: boolean }): Promise<void>;
  readdir(options: { path: string; directory?: Directory }): Promise<{ files: Array<FileInfo | string> }>;
  rename?(options: { from: string; to: string; directory?: Directory; toDirectory?: Directory }): Promise<void>;
  copy?(options: { from: string; to: string; directory?: Directory; toDirectory?: Directory }): Promise<{ uri: string }>;
  stat?(options: { path: string; directory?: Directory }): Promise<FileInfo>;
  getUri(options: { path: string; directory?: Directory }): Promise<{ uri: string }>;
}

const vault = registerPlugin<{ replace(options: { from: string; to: string }): Promise<void> }>('InkstoneVault');
const PHYSICAL_NOTEBOOKS_PREFIX = `${VAULT_ROOT}/notebooks`;

/** Converts logical relative note filePath (`notebooks/<slug>/<id>.md`) to physical Directory.Data path. */
export function toPhysicalVaultPath(filePath: string): string {
  if (!isSafeRelativeVaultPath(filePath)) throw new Error(`Unsafe vault path: ${filePath}`);
  const stripped = filePath.startsWith(`${VAULT_ROOT}/`) ? filePath.slice(VAULT_ROOT.length + 1) : filePath;
  if (!isSafeRelativeVaultPath(stripped)) throw new Error(`Unsafe vault path: ${filePath}`);
  return `${VAULT_ROOT}/${stripped}`;
}

export function normalizeAssetRelativePath(input: string): string {
  const clean = input.trim().replace(/\\/g, '/');
  const fileName = clean.split('/').pop() ?? clean;
  if (!/^[a-zA-Z0-9._-]+$/.test(fileName) || fileName === '.' || fileName === '..') {
    throw new Error('Invalid asset fileName');
  }
  return `assets/${fileName}`;
}

export function assetPhysicalPath(relativePath: string): string {
  return toPhysicalVaultPath(normalizeAssetRelativePath(relativePath));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function readResultToText(data: string | Blob): Promise<string> {
  if (typeof data !== 'string') return data.text();
  // On native without Encoding, readFile returns base64. Decode base64 only when caller passed raw string from base64 helper.
  return data;
}

async function readTextFile(fs: VaultFilesystem, physicalPath: string): Promise<string | null> {
  try {
    const res = await fs.readFile({ path: physicalPath, directory: Directory.Data, encoding: Encoding.UTF8 });
    return await readResultToText(res.data);
  } catch {
    return null;
  }
}

async function readBinaryBytes(fs: VaultFilesystem, physicalPath: string): Promise<Uint8Array | null> {
  try {
    const res = await fs.readFile({ path: physicalPath, directory: Directory.Data });
    if (typeof res.data === 'string') return base64ToBytes(res.data);
    return new Uint8Array(await blobToUint8Array(res.data));
  } catch {
    return null;
  }
}

async function safeDeleteFile(fs: VaultFilesystem, physicalPath: string): Promise<void> {
  try {
    await fs.deleteFile({ path: physicalPath, directory: Directory.Data });
  } catch {
    // Missing file is already clean.
  }
}

async function safeMkdir(fs: VaultFilesystem, physicalDir: string): Promise<void> {
  try {
    await fs.mkdir({ path: physicalDir, directory: Directory.Data, recursive: true });
  } catch {
    // Directory already exists.
  }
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

export class CapacitorStorageAdapter implements StorageAdapter {
  readonly mode = 'capacitor' as const;
  private readonly db: InkstoneDatabase;
  private readonly fs: VaultFilesystem;
  private extraReadOnly: boolean;
  private readonly objectUrls = new Map<string, string>();

  constructor(options?: { dbInstance?: InkstoneDatabase; filesystem?: VaultFilesystem; readOnly?: boolean }) {
    this.db = options?.dbInstance ?? defaultDb;
    this.fs = options?.filesystem ?? (Filesystem as unknown as VaultFilesystem);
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

  /** Initializes vault root and assets directory on device without touching user content. */
  async initializeVault(): Promise<void> {
    this.ensureWritable();
    await safeMkdir(this.fs, VAULT_ROOT);
    await safeMkdir(this.fs, `${VAULT_ROOT}/notebooks`);
    await safeMkdir(this.fs, `${VAULT_ROOT}/assets`);
    await ensureInboxNotebook(this.db);
    await safeMkdir(this.fs, `${PHYSICAL_NOTEBOOKS_PREFIX}/inbox`);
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
    await safeMkdir(this.fs, `${PHYSICAL_NOTEBOOKS_PREFIX}/${slug}`);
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
    const notebook = await this.db.notebooks.get(id);
    const notes = await this.db.notes.where('notebookId').equals(id).toArray();
    if (moveNotesToInbox) {
      for (const note of notes) await this.moveNote(note.id, INBOX_NOTEBOOK_ID);
    } else {
      for (const note of notes) await this.permanentlyDeleteNote(note.id);
    }
    await this.db.notebooks.delete(id);
    if (notebook && notebook.slug !== 'inbox') {
      try {
        await this.fs.deleteFile({ path: `${PHYSICAL_NOTEBOOKS_PREFIX}/${notebook.slug}`, directory: Directory.Data });
      } catch {
        // Best-effort directory cleanup only after all notes have been moved/deleted.
      }
    }
  }

  async listNotes(filter?: NoteQueryFilter): Promise<NoteMeta[]> {
    const notes = await this.db.notes.toArray();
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
    const meta = await this.db.notes.get(noteId);
    if (!meta) throw new Error(`Note not found: ${noteId}`);
    const text = await readTextFile(this.fs, toPhysicalVaultPath(meta.filePath));
    if (text === null) throw new NoteContentReadError(noteId);
    if (text === '' && meta.contentHash !== await sha256Hex('') &&
        (await this.db.pending_writes.get(noteId))?.targetHash !== await sha256Hex('')) {
      throw new NoteContentReadError(noteId);
    }
    return text;
  }

  async createNote(notebookId: string, initialContent = ''): Promise<NoteMeta> {
    this.ensureWritable();
    await ensureInboxNotebook(this.db);
    const targetNotebook = (await this.db.notebooks.get(notebookId)) ?? (await this.db.notebooks.get(INBOX_NOTEBOOK_ID))!;
    await safeMkdir(this.fs, `${PHYSICAL_NOTEBOOKS_PREFIX}/${targetNotebook.slug}`);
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
    try {
      await this.writeTempAndSwap(id, filePath, initialContent, contentHash);
      await this.db.transaction('rw', [this.db.notes, this.db.note_contents, this.db.note_tags, this.db.note_assets, this.db.snapshots, this.db.pending_writes], async () => {
        await this.db.notes.add(meta);
        await this.commitNoteIndexTx({
          note: meta,
          tags: parsed.inlineTags.map((tag) => ({ id: `${id}::${tag}`, noteId: id, tag, source: 'inline' as const })),
          assetIds,
        });
      });
    } catch (error) {
      await safeDeleteFile(this.fs, toPhysicalVaultPath(filePath));
      throw error;
    }
    return meta;
  }

  async writeTempAndSwap(noteId: string, filePath: string, content: string, expectedHash: string): Promise<void> {
    this.ensureWritable();
    const pending = await pendingForSwap(this.db, noteId, filePath, expectedHash);
    const physicalTarget = toPhysicalVaultPath(filePath);
    const targetDir = physicalTarget.split('/').slice(0, -1).join('/');
    await safeMkdir(this.fs, targetDir);
    const tempLogical = pending?.tempPath ?? tempPathForFile(filePath, createUuid().slice(0, 12));
    const physicalTemp = toPhysicalVaultPath(tempLogical);
    // A journal stage is only a hint. A temp file marked temp_written may have
    // been truncated or corrupted (power loss, external writer), so never skip
    // the read-back hash check or reuse it without verification. When the temp
    // is missing or does not match the target content, rewrite it from content.
    let verified = false;
    try {
      if (pending) {
        const existingTemp = await readTextFile(this.fs, physicalTemp);
        if (existingTemp !== null && (await sha256Hex(existingTemp)) === expectedHash) {
          verified = true;
        }
      }
      if (!verified) {
        await this.fs.writeFile({
          path: physicalTemp,
          data: content,
          directory: Directory.Data,
          encoding: Encoding.UTF8,
          recursive: true,
        });
      }
      const readBack = await readTextFile(this.fs, physicalTemp);
      if (readBack === null || (await sha256Hex(readBack)) !== expectedHash) {
        throw new Error('Temp file read-back hash verification failed');
      }
      // Never copy over the target or discard the verified temp on rename failure.
      verified = true;
      if (pending && pending.stage !== 'temp_written') {
        await this.db.pending_writes.update(noteId, { stage: 'temp_written' });
      }
      const paths = { from: physicalTemp, to: physicalTarget };
      if (this.fs === Filesystem && Capacitor.getPlatform() === 'android') {
        await vault.replace(paths);
      } else {
        if (!this.fs.rename) throw new Error('Atomic rename unavailable');
        await this.fs.rename({ ...paths, directory: Directory.Data, toDirectory: Directory.Data });
      }
      if (pending) await this.db.pending_writes.update(noteId, { stage: 'file_swapped' });
      const targetReadBack = await readTextFile(this.fs, physicalTarget);
      if (targetReadBack === null || (await sha256Hex(targetReadBack)) !== expectedHash) {
        throw new Error('Target file hash mismatch after swap');
      }
    } catch (err) {
      // Fresh, unjournaled writes (note creation) may discard an unverified temp.
      // Journaled retries keep both the pending row and the temp file: a partial
      // or unreadable temp can be rewritten from content on the next attempt, and
      // startup recovery may still salvage it. A verified temp is never deleted.
      if (!pending && !verified) await safeDeleteFile(this.fs, physicalTemp);
      throw err;
    }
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
    if (notebook.id === meta.notebookId) return;
    // A pending save owns the note's temp/journal state and may be mid-swap.
    // Moving underneath it would leave the journal pointing at the old path;
    // refuse before touching either file and let the save settle or recover.
    if (await this.db.pending_writes.get(noteId)) {
      throw new Error('Cannot move note while a pending write exists');
    }
    const rawContent = await this.readNoteContent(noteId);
    const nextFilePath = buildNoteFilePath(notebook.slug, noteId);
    const hash = await sha256Hex(rawContent);
    if (hash !== meta.contentHash) throw new Error('Note changed before move');
    await this.writeTempAndSwap(noteId, nextFilePath, rawContent, hash);
    try {
      await this.db.transaction('rw', this.db.notes, this.db.pending_writes, async () => {
        const current = await this.db.notes.get(noteId);
        if (current?.filePath !== meta.filePath || current.contentHash !== hash || await this.db.pending_writes.get(noteId)) {
          throw new Error('Note changed during move');
        }
        await this.db.notes.update(noteId, { notebookId: notebook.id, filePath: nextFilePath, updatedAt: Date.now() });
      });
    } catch (error) {
      // Metadata did not commit, so the copy at nextFilePath is an orphan. Remove
      // it only if the index does not already point there (a concurrent move may
      // have won and made that path authoritative); never touch the old draft.
      try {
        const current = await this.db.notes.get(noteId);
        if (!current || current.filePath !== nextFilePath) {
          await safeDeleteFile(this.fs, toPhysicalVaultPath(nextFilePath));
        }
      } catch {
        // Cleanup is best-effort and must not mask the original move failure.
      }
      throw error;
    }
    await safeDeleteFile(this.fs, toPhysicalVaultPath(meta.filePath));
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
    const meta = await this.db.notes.get(noteId);
    const links = await this.db.note_assets.where('noteId').equals(noteId).toArray();
    const candidateIds = links.map((l) => l.assetId);
    await this.db.transaction('rw', [this.db.notes, this.db.note_tags, this.db.note_assets, this.db.recovery_drafts, this.db.pending_writes, this.db.snapshots], async () => {
      await this.db.notes.delete(noteId);
      await this.db.note_tags.where('noteId').equals(noteId).delete();
      await this.db.note_assets.where('noteId').equals(noteId).delete();
      await this.db.recovery_drafts.delete(noteId);
      await this.db.pending_writes.delete(noteId);
      await this.db.snapshots.where('noteId').equals(noteId).delete();
    });
    if (meta) {
      await safeDeleteFile(this.fs, toPhysicalVaultPath(meta.filePath));
    }
    await this.gcUnreferencedAssets(candidateIds);
  }

  async putPendingWrite(record: PendingWriteRecord): Promise<void> {
    this.ensureWritable();
    if (record.stage === 'prepared') {
      const prev = await this.db.pending_writes.get(record.noteId);
      if (prev && prev.tempPath === record.tempPath && prev.targetHash === record.targetHash) {
        // Never regress a journal whose target already holds the verified body.
        if (prev.stage === 'file_swapped') return;
        if (prev.stage === 'temp_written' && isSafeRelativeVaultPath(prev.tempPath)) {
          // Retry the verified file rather than truncating the last good copy,
          // but only when the bytes still hash to the journal's target content.
          const tempText = await readTextFile(this.fs, toPhysicalVaultPath(prev.tempPath));
          if (tempText !== null && (await sha256Hex(tempText)) === record.targetHash) return;
        }
      }
    }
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
      if (autos.length > 10) await this.db.snapshots.bulkDelete(autos.slice(10).map((s) => s.id));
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
    await safeMkdir(this.fs, `${VAULT_ROOT}/assets`);
    const bytes = new Uint8Array(await blobToUint8Array(file));
    const contentHash = await sha256Hex(bytes);
    const existing = await this.db.assets.where('contentHash').equals(contentHash).first();
    if (existing) {
      await this.linkAssetToNote(existing.id, noteId);
      return existing;
    }
    const { cleanExt, mimeType } = normalizeMimeForExt(ext, file);
    const id = createUuid();
    const fileName = `img-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${id.slice(0, 6)}.${cleanExt}`;
    const relativePath = `assets/${fileName}`;
    const physical = toPhysicalVaultPath(relativePath);
    // Write binary to a sibling temp path, verify its read-back SHA-256, then
    // atomically rename it into assets/. Never writeFile the final target: an
    // interrupted direct write would truncate the only visible asset file.
    const tempPhysical = `${physical}.tmp-${id.slice(0, 6)}`;
    await this.fs.writeFile({ path: tempPhysical, data: bytesToBase64(bytes), directory: Directory.Data, recursive: true });
    const tempBytes = await readBinaryBytes(this.fs, tempPhysical);
    if (!tempBytes || (await sha256Hex(tempBytes)) !== contentHash) {
      throw new Error('Image temp write verification failed');
    }
    const paths = { from: tempPhysical, to: physical };
    if (this.fs === Filesystem && Capacitor.getPlatform() === 'android') {
      await vault.replace(paths);
    } else {
      if (!this.fs.rename) throw new Error('Atomic rename unavailable');
      await this.fs.rename({ ...paths, directory: Directory.Data, toDirectory: Directory.Data });
    }
    const finalBytes = await readBinaryBytes(this.fs, physical);
    if (!finalBytes || (await sha256Hex(finalBytes)) !== contentHash) {
      throw new Error('Image file verification failed after write');
    }    const record: AssetRecord = {
      id,
      fileName,
      relativePath,
      contentHash,
      mimeType,
      sizeBytes: bytes.byteLength,
      createdAt: Date.now(),
    };
    await this.db.transaction('rw', [this.db.assets, this.db.note_assets], async () => {
      await this.db.assets.add(record);
      await this.db.note_assets.put({ id: `${noteId}::${id}`, noteId, assetId: id, updatedAt: Date.now() });
    });
    return record;
  }

  private async linkAssetToNote(assetId: string, noteId: string): Promise<void> {
    const linkId = `${noteId}::${assetId}`;
    await this.db.note_assets.put({ id: linkId, noteId, assetId, updatedAt: Date.now() });
  }

  async linkAssetToExistingNote(noteId: string, assetId: string): Promise<void> {
    this.ensureWritable();
    await this.linkAssetToNote(assetId, noteId);
  }

  async resolveAssetUrl(relativePath: string): Promise<string> {
    const normalized = normalizeAssetRelativePath(relativePath);
    const physical = assetPhysicalPath(normalized);
    const { uri } = await this.fs.getUri({ path: physical, directory: Directory.Data });
    if (typeof Capacitor.convertFileSrc === 'function') {
      return Capacitor.convertFileSrc(uri);
    }
    return uri;
  }

  async readAssetBlob(assetId: string): Promise<Blob | null> {
    const asset = await this.db.assets.get(assetId);
    if (!asset) return null;
    const bytes = await readBinaryBytes(this.fs, assetPhysicalPath(asset.relativePath));
    if (!bytes) return null;
    const copy = new Uint8Array(bytes);
    return new Blob([copy.buffer], { type: asset.mimeType });
  }

  async getAssetByRelativePath(relativePath: string): Promise<AssetRecord | null> {
    const normalized = normalizeAssetRelativePath(relativePath);
    return (await this.db.assets.where('relativePath').equals(normalized).first()) ?? null;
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
    for (const asset of removed) {
      await safeDeleteFile(this.fs, assetPhysicalPath(asset.relativePath));
      const prevUrl = this.objectUrls.get(asset.id);
      if (prevUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try {
          URL.revokeObjectURL(prevUrl);
        } catch {
          // Ignore revoke errors.
        }
      }
      this.objectUrls.delete(asset.id);
    }
    return removed.length;
  }

  async cleanupTempFile(tempPath: string): Promise<void> {
    await safeDeleteFile(this.fs, toPhysicalVaultPath(tempPath));
  }

  private async listLeftoverTempPaths(): Promise<string[]> {
    const found: string[] = [];
    const visit = async (physicalDir: string): Promise<void> => {
      let files: Array<FileInfo | string>;
      try {
        const res = await this.fs.readdir({ path: physicalDir, directory: Directory.Data });
        files = res.files ?? [];
      } catch {
        return;
      }
      for (const item of files) {
        const name = typeof item === 'string' ? item : item.name;
        if (!name) continue;
        const child = `${physicalDir}/${name}`;
        const isDir = typeof item === 'string' ? !name.endsWith('.md') && !name.includes('.tmp') : item.type === 'directory';
        if (isDir) {
          await visit(child);
        } else if (name.includes('.tmp')) {
          // Convert physical path back to logical vault-relative temp path.
          if (child.startsWith(`${VAULT_ROOT}/`)) found.push(child.slice(VAULT_ROOT.length + 1));
        }
      }
    };
    await visit(`${VAULT_ROOT}/notebooks`);
    return found;
  }

  async runStorageRecoveryCheck(options?: StartupRecoveryOptions): Promise<StartupRecoveryReport> {
    this.ensureWritable();
    return runStartupRecoveryForAdapter(
      this.db,
      {
        readDiskContent: async (noteId) => {
          const meta = await this.db.notes.get(noteId);
          if (!meta) return null;
          return readTextFile(this.fs, toPhysicalVaultPath(meta.filePath));
        },
        cleanupTempFile: (tempPath) => this.cleanupTempFile(tempPath),
        listLeftoverTempPaths: () => this.listLeftoverTempPaths(),
        readTempContent: (tempPath: string) => readTextFile(this.fs, toPhysicalVaultPath(tempPath)),
        writeContentForIndexRepair: async () => {
          // Android disk file is already authoritative and matches hash; no cache to rewrite.
        },
        createConflictCopy: async (meta, draftContent) => {
          const created = await this.createNote(meta.notebookId, draftContent);
          return created.id;
        },
      },
      options,
    );
  }
}

export const capacitorStorageAdapter = new CapacitorStorageAdapter();
export const storageCapacitor = capacitorStorageAdapter;