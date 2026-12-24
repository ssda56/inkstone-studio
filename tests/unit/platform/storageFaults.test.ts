import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const Directory = { Data: 'DATA' } as const;
const Encoding = { UTF8: 'utf8' } as const;
type FileInfo = { name: string; type: 'file' | 'directory'; size: number; mtime: number; uri: string };
type FsReadOpts = Parameters<VaultFilesystem['readFile']>[0];
type FsWriteOpts = Parameters<VaultFilesystem['writeFile']>[0];
import { sha256Hex } from '@/core/hash';
import { InkstoneDatabase } from '@/platform/db';
import { CapacitorStorageAdapter, toPhysicalVaultPath, type VaultFilesystem } from '@/platform/storageCapacitor';

interface FaultFlags {
  failNextWrite?: boolean;
  corruptNextTempRead?: boolean;
  failNextRenameAndCopy?: boolean;
}

class MemoryFilesystem implements VaultFilesystem {
  files = new Map<string, { data: string; encoding?: 'utf8' }>();
  flags: FaultFlags = {};
  writes: Array<{ path: string; data: string; encoding?: FsWriteOpts['encoding'] }> = [];

  async readFile(options: FsReadOpts): Promise<{ data: string | Blob }> {
    const entry = this.files.get(options.path);
    if (!entry) throw new Error('File does not exist');
    if (options.encoding) {
      if (this.flags.corruptNextTempRead && options.path.includes('.tmp')) {
        this.flags.corruptNextTempRead = false;
        return { data: entry.data + 'CORRUPTED' };
      }
      return { data: entry.data };
    }
    // Binary reads (no encoding) return base64: binary entries were stored as base64 strings.
    const base64 = entry.encoding ? btoa(entry.data) : entry.data;
    return { data: base64 };
  }

  async writeFile(options: FsWriteOpts): Promise<{ uri: string }> {
    this.writes.push({ path: options.path, data: options.data, encoding: options.encoding as FsWriteOpts['encoding'] });
    if (this.flags.failNextWrite) {
      this.flags.failNextWrite = false;
      throw new Error('disk full');
    }
    this.files.set(options.path, { data: options.data, encoding: options.encoding as 'utf8' | undefined });
    return { uri: `file://local/${options.path}` };
  }

  async deleteFile(options: { path: string }): Promise<void> {
    if (!this.files.has(options.path)) throw new Error('missing');
    this.files.delete(options.path);
  }

  async mkdir(): Promise<void> {
    // Directories implicit.
  }

  async readdir(options: { path: string }): Promise<{ files: FileInfo[] }> {
    const prefix = options.path.endsWith('/') ? options.path : `${options.path}/`;
    const result: FileInfo[] = [];
    const seen = new Set<string>();
    for (const p of this.files.keys()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const first = rest.split('/')[0];
      if (seen.has(first)) continue;
      seen.add(first);
      const isDir = rest.includes('/');
      result.push({ name: first, type: isDir ? 'directory' : 'file', size: this.files.get(p)!.data.length, mtime: 1, uri: `file://local/${p}` });
    }
    return { files: result };
  }

  async rename(options: { from: string; to: string }): Promise<void> {
    if (this.flags.failNextRenameAndCopy) {
      this.flags.failNextRenameAndCopy = false;
      throw new Error('rename unsupported');
    }
    const entry = this.files.get(options.from);
    if (!entry) throw new Error('missing temp');
    this.files.set(options.to, { ...entry });
    this.files.delete(options.from);
  }

  async copy(options: { from: string; to: string }): Promise<{ uri: string }> {
    if (this.flags.failNextRenameAndCopy) throw new Error('copy unsupported');
    const entry = this.files.get(options.from);
    if (!entry) throw new Error('missing temp');
    this.files.set(options.to, { ...entry });
    return { uri: `file://local/${options.to}` };
  }

  async getUri(options: { path: string }): Promise<{ uri: string }> {
    return { uri: `file://local/${options.path}` };
  }
}

let db: InkstoneDatabase;
let fs: MemoryFilesystem;
let adapter: CapacitorStorageAdapter;

beforeEach(async () => {
  db = new InkstoneDatabase(`cap_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  await db.open();
  fs = new MemoryFilesystem();
  adapter = new CapacitorStorageAdapter({ dbInstance: db, filesystem: fs });
  await adapter.initializeVault();
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('CapacitorStorageAdapter hybrid filesystem and fault recovery', () => {
  it('stores real .md under Directory.Data/inkstone-vault and never as authoritative note_contents', async () => {
    const note = await adapter.createNote('inbox', '# 磁盘权威\n正文 v1');
    const physicalPath = toPhysicalVaultPath(note.filePath);
    expect(physicalPath).toMatch(/^inkstone-vault\/notebooks\/inbox\/[^/]+\.md$/);
    expect(fs.files.get(physicalPath)?.data).toBe('# 磁盘权威\n正文 v1');
    expect(await db.note_contents.get(note.id)).toBeUndefined();
    expect(await adapter.readNoteContent(note.id)).toBe('# 磁盘权威\n正文 v1');
  });

  it('temp write failure or hash mismatch never modifies the original .md file', async () => {
    const note = await adapter.createNote('inbox', 'original v1');
    const physicalPath = toPhysicalVaultPath(note.filePath);

    fs.flags.failNextWrite = true;
    await expect(adapter.writeTempAndSwap(note.id, note.filePath, 'bad write', await sha256Hex('bad write'))).rejects.toThrow('disk full');
    expect(fs.files.get(physicalPath)?.data).toBe('original v1');

    fs.flags.corruptNextTempRead = true;
    await expect(adapter.writeTempAndSwap(note.id, note.filePath, 'corrupt content', await sha256Hex('corrupt content'))).rejects.toThrow(/verification failed/);
    expect(fs.files.get(physicalPath)?.data).toBe('original v1');
    expect([...fs.files.keys()].filter((k) => k.includes('.tmp'))).toEqual([]);
  });

  it('rolls back a partially indexed creation (including tags and content)', async () => {
    const commit = adapter.commitNoteIndexTx.bind(adapter);
    vi.spyOn(adapter, 'commitNoteIndexTx').mockImplementationOnce(async (payload) => {
      await commit(payload);
      throw new Error('index fault');
    });
    await expect(adapter.createNote('inbox', '# title\n#tag')).rejects.toThrow('index fault');
    expect(await db.notes.count()).toBe(0);
    expect(await db.note_contents.count()).toBe(0);
    expect(await db.note_tags.count()).toBe(0);
    expect(await db.note_assets.count()).toBe(0);
    expect(fs.files.size).toBe(0);
  });

  it('distinguishes an empty note from unreadable content', async () => {
    const note = await adapter.createNote('inbox');
    expect(await adapter.readNoteContent(note.id)).toBe('');
    fs.files.delete(toPhysicalVaultPath(note.filePath));
    await expect(adapter.readNoteContent(note.id)).rejects.toMatchObject({ code: 'NOTE_CONTENT_UNAVAILABLE' });
  });

  it('never copies or truncates the target on rename failure, and recovers the real temp', async () => {
    const note = await adapter.createNote('inbox', 'v1');
    const targetHash = await sha256Hex('v2');
    const tempPath = `${note.filePath}.tmp-2`;
    await adapter.putPendingWrite({ noteId: note.id, targetRevision: 2, targetHash, baseHash: note.contentHash,
      tempPath, stage: 'prepared', startedAt: Date.now() });
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    const copySpy = vi.spyOn(fs, 'copy');
    await expect(adapter.writeTempAndSwap(note.id, note.filePath, 'v2', targetHash)).rejects.toThrow('rename failed');
    expect(copySpy).not.toHaveBeenCalled();
    expect(fs.writes.every((entry) => entry.path !== toPhysicalVaultPath(note.filePath))).toBe(true);
    expect(await adapter.readNoteContent(note.id)).toBe('v1');
    expect(fs.files.get(toPhysicalVaultPath(tempPath))?.data).toBe('v2');
    expect(await adapter.listPendingWrites()).toMatchObject([{ tempPath, stage: 'temp_written' }]);
    await adapter.runStorageRecoveryCheck();
    expect((await adapter.getRecoveryDraft(note.id))?.content).toBe('v2');
  });

  it('never truncates a verified temp on retry and retains it if startup cannot read it', async () => {
    const note = await adapter.createNote('inbox', 'old');
    const tempPath = `${note.filePath}.tmp-7`;
    const targetHash = await sha256Hex('new');
    const record = { noteId: note.id, targetRevision: 7, targetHash, baseHash: note.contentHash,
      tempPath, stage: 'prepared' as const, startedAt: Date.now() };
    await adapter.putPendingWrite(record);
    fs.flags.failNextRenameAndCopy = true;
    await expect(adapter.writeTempAndSwap(note.id, note.filePath, 'new', targetHash)).rejects.toThrow('rename');
    fs.flags.corruptNextTempRead = true;
    await adapter.runStorageRecoveryCheck();
    expect(fs.files.get(toPhysicalVaultPath(tempPath))?.data).toBe('new');
    expect(await adapter.listPendingWrites()).toHaveLength(1);
    await adapter.putPendingWrite(record);
    const writeSpy = vi.spyOn(fs, 'writeFile');
    await adapter.writeTempAndSwap(note.id, note.filePath, 'new', targetHash);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(await adapter.readNoteContent(note.id)).toBe('new');
  });

  it('removes the new target when post-rename verification fails during creation', async () => {
    const read = fs.readFile.bind(fs);
    vi.spyOn(fs, 'readFile').mockImplementation(async (opts) => {
      if (opts.path.endsWith('.md')) throw new Error('read failed');
      return read(opts);
    });
    await expect(adapter.createNote('inbox', 'body')).rejects.toThrow('hash mismatch');
    expect(fs.files.size).toBe(0);
    expect(await db.notes.count()).toBe(0);
  });

  it('keeps original bytes and removes the next target on metadata failure while moving', async () => {
    const body = '![a](assets/a.png)\r\n![b](../assets/b.png)';
    const note = await adapter.createNote('inbox', body);
    const nb = await adapter.createNotebook('target');
    const oldPhysical = toPhysicalVaultPath(note.filePath);
    const nextPhysical = toPhysicalVaultPath(`notebooks/${nb.slug}/${note.id}.md`);
    vi.spyOn(db.notes, 'update').mockRejectedValueOnce(new Error('move fault'));
    await expect(adapter.moveNote(note.id, nb.id)).rejects.toThrow('move fault');
    expect(await adapter.readNoteContent(note.id)).toBe(body);
    expect(fs.files.get(oldPhysical)?.data).toBe(body);
    expect(fs.files.has(nextPhysical)).toBe(false);
    expect(await db.notes.get(note.id)).toMatchObject({ notebookId: 'inbox', filePath: note.filePath });
    await adapter.moveNote(note.id, nb.id);
    expect(await adapter.readNoteContent(note.id)).toBe(body);
    expect(fs.files.has(oldPhysical)).toBe(false);
    expect(fs.files.has(nextPhysical)).toBe(true);
  });

  it('index commit failure after file swap is healed on startup (index_repaired) and preserves newer revision draft', async () => {
    const note = await adapter.createNote('inbox', 'disk base');
    const diskHashBefore = note.contentHash;
    const targetContent = '# rev12\nversion 12 content';
    const targetHash = await sha256Hex(targetContent);
    const tempPath = `${note.filePath}.tmp-r12`;

    await adapter.putPendingWrite({
      noteId: note.id, targetRevision: 12, targetHash, baseHash: diskHashBefore,
      tempPath, stage: 'file_swapped', startedAt: Date.now(),
    });
    // Simulate crash AFTER target .md swapped but BEFORE commitNoteIndexTx finished.
    fs.files.set(toPhysicalVaultPath(note.filePath), { data: targetContent, encoding: Encoding.UTF8 });
    fs.files.set(toPhysicalVaultPath(tempPath), { data: targetContent, encoding: Encoding.UTF8 });
    await db.note_tags.add({ id: `${note.id}::tag`, noteId: note.id, tag: '保留标签', source: 'yaml' });
    await adapter.saveRecoveryDraft({
      noteId: note.id, content: '# rev13\nversion 13 still unsaved #draftonly', contentHash: await sha256Hex('# rev13\nversion 13 still unsaved #draftonly'),
      baseHash: targetHash, revision: 13, updatedAt: Date.now(),
    });

    const report = await adapter.runStorageRecoveryCheck();
    expect(report.items).toContainEqual({ noteId: note.id, action: 'index_repaired' });
    const meta = (await db.notes.get(note.id))!;
    expect(meta.contentHash).toBe(targetHash);
    expect(meta.committedRevision).toBe(12);
    expect(meta.title).toBe('rev12');
    expect(await adapter.listPendingWrites()).toHaveLength(0);
    expect(fs.files.get(toPhysicalVaultPath(tempPath))).toBeUndefined();
    // rev 13 draft must survive and be deduced as draft_recovered (baseHash === new diskHash).
    expect(report.items).toContainEqual({ noteId: note.id, action: 'draft_recovered' });
    expect((await adapter.getRecoveryDraft(note.id))?.revision).toBe(13);
    // Tags are rebuilt from the authoritative disk body alone: stale index-only tags
    // ('保留标签', absent from targetContent) and #draftonly (only in unsaved draft) must not remain.
    expect(await db.note_tags.where('noteId').equals(note.id).toArray()).toEqual([]);
  });

  it('rebuilds tags from swapped disk body on startup instead of merging stale #old and omitting YAML', async () => {
    const note = await adapter.createNote('inbox', '# 原稿\n\n正文 #old');
    expect(await db.note_tags.where('noteId').equals(note.id).toArray()).toMatchObject([
      { tag: 'old', source: 'inline' },
    ]);

    const targetContent = '---\ntags: [yamlnew]\n---\n# 新稿\n\n正文 #new\n';
    const targetHash = await sha256Hex(targetContent);
    const tempPath = `${note.filePath}.tmp-tags`;
    await adapter.putPendingWrite({
      noteId: note.id, targetRevision: 2, targetHash, baseHash: note.contentHash,
      tempPath, stage: 'file_swapped', startedAt: Date.now(),
    });
    // Simulate crash AFTER target .md swapped but BEFORE commitNoteIndexTx finished:
    // note_tags still holds the old index (#old).
    fs.files.set(toPhysicalVaultPath(note.filePath), { data: targetContent, encoding: Encoding.UTF8 });

    const report = await adapter.runStorageRecoveryCheck();
    expect(report.items).toContainEqual({ noteId: note.id, action: 'index_repaired' });
    const rebuilt = await db.note_tags.where('noteId').equals(note.id).toArray();
    expect(rebuilt).toHaveLength(2);
    expect(rebuilt.map((r) => ({ tag: r.tag, source: r.source, id: r.id, noteId: r.noteId })).sort((a, b) => a.tag.localeCompare(b.tag))).toEqual([
      { id: `${note.id}::new`, noteId: note.id, tag: 'new', source: 'inline' },
      { id: `${note.id}::yamlnew`, noteId: note.id, tag: 'yamlnew', source: 'yaml' },
    ]);
    expect(await adapter.listPendingWrites()).toHaveLength(0);
    expect((await db.notes.get(note.id))?.committedRevision).toBe(2);
  });

  it('cleans uncommitted temp when target not updated and salvages verified temp into recovery_drafts', async () => {
    const note = await adapter.createNote('inbox', 'stable disk');
    const tempLogical = `${note.filePath}.tmp-r5`;
    const tempContent = 'recovered temp v5';
    fs.files.set(toPhysicalVaultPath(tempLogical), { data: tempContent, encoding: Encoding.UTF8 });
    await adapter.putPendingWrite({
      noteId: note.id, targetRevision: 5, targetHash: await sha256Hex(tempContent), baseHash: note.contentHash,
      tempPath: tempLogical, stage: 'temp_written', startedAt: Date.now(),
    });

    const report = await adapter.runStorageRecoveryCheck();
    expect(fs.files.get(toPhysicalVaultPath(tempLogical))).toBeUndefined();
    expect(await adapter.readNoteContent(note.id)).toBe('stable disk');
    expect(await adapter.listPendingWrites()).toHaveLength(0);
    expect((await adapter.getRecoveryDraft(note.id))?.content).toBe(tempContent);
    expect(report.items).toContainEqual({ noteId: note.id, action: 'draft_recovered' });
  });

  it('deduplicates drafts matching disk hash and cleans orphan leftover .tmp files', async () => {
    const note = await adapter.createNote('inbox', 'same body');
    await adapter.saveRecoveryDraft({
      noteId: note.id, content: 'same body', contentHash: note.contentHash, baseHash: 'older-base', revision: 3, updatedAt: Date.now(),
    });
    const orphanTmp = `notebooks/inbox/${note.id}.md.tmp-orphan1`;
    fs.files.set(toPhysicalVaultPath(orphanTmp), { data: 'orphan', encoding: Encoding.UTF8 });

    const report = await adapter.runStorageRecoveryCheck();
    expect(report.items).toContainEqual({ noteId: note.id, action: 'draft_deduplicated' });
    expect(await adapter.getRecoveryDraft(note.id)).toBeNull();
    expect(fs.files.get(toPhysicalVaultPath(orphanTmp))).toBeUndefined();
  });

  it('ambiguous baseHash conflict NEVER overwrites disk and keeps durable conflict copy idempotently', async () => {
    const note = await adapter.createNote('inbox', 'disk current version');
    const draftContent = 'conflicting unsaved draft from external edit';
    await adapter.saveRecoveryDraft({
      noteId: note.id, content: draftContent, contentHash: await sha256Hex(draftContent),
      baseHash: 'unrelated-base-hash', revision: 9, updatedAt: Date.now(),
    });

    const onConflict = vi.fn().mockResolvedValue(undefined);
    const report = await adapter.runStorageRecoveryCheck({ onConflictDraft: onConflict });
    expect(report.items).toContainEqual({ noteId: note.id, action: 'conflict_needs_user' });
    expect(await adapter.readNoteContent(note.id)).toBe('disk current version');
    expect((await adapter.getRecoveryDraft(note.id))?.content).toBe(draftContent);
    expect(onConflict).toHaveBeenCalledTimes(1);

    const allNotes = await adapter.listNotes({ includeTrashed: true });
    const copies = allNotes.filter((n) => n.id !== note.id);
    expect(copies).toHaveLength(1);
    expect(await adapter.readNoteContent(copies[0].id)).toBe(draftContent);

    // Second startup check with same draft must not create duplicate conflict copies.
    await adapter.runStorageRecoveryCheck();
    expect((await adapter.listNotes({ includeTrashed: true })).filter((n) => n.id !== note.id)).toHaveLength(1);
  });

  it('moveNote writes new path before deleting old file, and shared asset GC checks physical files on Capacitor', async () => {
    const nb = await adapter.createNotebook('归档');
    const note = await adapter.createNote('inbox', 'to move');
    const oldPhysical = toPhysicalVaultPath(note.filePath);
    await adapter.moveNote(note.id, nb.id);
    expect(fs.files.get(oldPhysical)).toBeUndefined();
    expect(await adapter.readNoteContent(note.id)).toBe('to move');

    const img = new Blob([new Uint8Array([137, 80, 78, 71, 10, 20])], { type: 'image/png' });
    const asset = await adapter.saveImageAsset(note.id, img, 'png');
    const assetPhys = `inkstone-vault/${asset.relativePath}`;
    expect(fs.files.has(assetPhys)).toBe(true);
    expect(await adapter.getAssetByRelativePath(asset.relativePath)).toMatchObject({ id: asset.id });
    const url = await adapter.resolveAssetUrl(asset.relativePath);
    expect(url).toContain(asset.fileName);

    await adapter.permanentlyDeleteNote(note.id);
    expect(fs.files.has(oldPhysical)).toBe(false);
    expect(fs.files.has(assetPhys)).toBe(false);
    expect(await db.assets.get(asset.id)).toBeUndefined();
  });

  it('rewrites a corrupt temp_written temp from target content instead of trusting the stage', async () => {
    const note = await adapter.createNote('inbox', 'stable v1');
    const targetContent = '# v2\nrepaired from target content';
    const targetHash = await sha256Hex(targetContent);
    const tempPath = `${note.filePath}.tmp-r2`;
    const physicalTemp = toPhysicalVaultPath(tempPath);
    fs.files.set(physicalTemp, { data: 'truncated garbage', encoding: Encoding.UTF8 });
    await adapter.putPendingWrite({
      noteId: note.id, targetRevision: 2, targetHash, baseHash: note.contentHash,
      tempPath, stage: 'temp_written', startedAt: Date.now(),
    });
    const writesBefore = fs.writes.length;
    await adapter.writeTempAndSwap(note.id, note.filePath, targetContent, targetHash);
    expect(fs.writes.slice(writesBefore).some((entry) => entry.path === physicalTemp && entry.data === targetContent)).toBe(true);
    expect(await adapter.readNoteContent(note.id)).toBe(targetContent);
    expect(fs.files.get(physicalTemp)).toBeUndefined();
    expect(await adapter.listPendingWrites()).toMatchObject([{ noteId: note.id, stage: 'file_swapped', tempPath }]);
  });

  it('keeps the old target, pending row and temp when rewriting a corrupt temp fails, then repairs on retry', async () => {
    const note = await adapter.createNote('inbox', 'old disk');
    const targetContent = 'new target after failed rewrite';
    const targetHash = await sha256Hex(targetContent);
    const tempPath = `${note.filePath}.tmp-r3`;
    const physicalTemp = toPhysicalVaultPath(tempPath);
    fs.files.set(physicalTemp, { data: 'bad temp', encoding: Encoding.UTF8 });
    await adapter.putPendingWrite({
      noteId: note.id, targetRevision: 3, targetHash, baseHash: note.contentHash,
      tempPath, stage: 'temp_written', startedAt: Date.now(),
    });
    fs.flags.failNextWrite = true;
    await expect(adapter.writeTempAndSwap(note.id, note.filePath, targetContent, targetHash)).rejects.toThrow('disk full');
    expect(await adapter.readNoteContent(note.id)).toBe('old disk');
    expect(fs.files.get(toPhysicalVaultPath(note.filePath))?.data).toBe('old disk');
    expect(fs.files.get(physicalTemp)?.data).toBe('bad temp');
    expect(await adapter.listPendingWrites()).toMatchObject([{ noteId: note.id, stage: 'temp_written', tempPath, targetHash }]);
    await adapter.writeTempAndSwap(note.id, note.filePath, targetContent, targetHash);
    expect(await adapter.readNoteContent(note.id)).toBe(targetContent);
    expect(fs.files.get(physicalTemp)).toBeUndefined();
  });

  it('does not regress a file_swapped journal when a stale prepared record is re-put', async () => {
    const note = await adapter.createNote('inbox', 'old');
    const targetContent = 'swapped new';
    const targetHash = await sha256Hex(targetContent);
    const tempPath = `${note.filePath}.tmp-r9`;
    const record = { noteId: note.id, targetRevision: 9, targetHash, baseHash: note.contentHash,
      tempPath, startedAt: Date.now() };
    await adapter.putPendingWrite({ ...record, stage: 'file_swapped' });
    fs.files.set(toPhysicalVaultPath(note.filePath), { data: targetContent, encoding: Encoding.UTF8 });
    await adapter.putPendingWrite({ ...record, stage: 'prepared' });
    expect(await adapter.listPendingWrites()).toMatchObject([{ stage: 'file_swapped', tempPath, targetHash }]);
    const report = await adapter.runStorageRecoveryCheck();
    expect(report.items).toContainEqual({ noteId: note.id, action: 'index_repaired' });
    expect((await db.notes.get(note.id))?.contentHash).toBe(targetHash);
    expect(await adapter.listPendingWrites()).toHaveLength(0);
  });

  it('refuses to move while a pending write exists without touching the old draft or creating a new target file', async () => {
    const body = 'pending move body';
    const note = await adapter.createNote('inbox', body);
    const nb = await adapter.createNotebook('pending target');
    const tempPath = `${note.filePath}.tmp-r4`;
    await adapter.putPendingWrite({
      noteId: note.id, targetRevision: 4, targetHash: await sha256Hex('new unsaved'), baseHash: note.contentHash,
      tempPath, stage: 'prepared', startedAt: Date.now(),
    });
    const oldPhysical = toPhysicalVaultPath(note.filePath);
    const nextPhysical = toPhysicalVaultPath(`notebooks/${nb.slug}/${note.id}.md`);
    const writeSpy = vi.spyOn(fs, 'writeFile');
    await expect(adapter.moveNote(note.id, nb.id)).rejects.toThrow(/pending/i);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(fs.files.has(nextPhysical)).toBe(false);
    expect(fs.files.get(oldPhysical)?.data).toBe(body);
    expect(await db.notes.get(note.id)).toMatchObject({ notebookId: 'inbox', filePath: note.filePath });
    expect(await adapter.listPendingWrites()).toMatchObject([{ noteId: note.id, stage: 'prepared', tempPath }]);
  });

  it('cleans the next target and keeps the old draft when move metadata conflicts with a concurrent save', async () => {
    const body = 'conflict move body';
    const note = await adapter.createNote('inbox', body);
    const nb = await adapter.createNotebook('conflict target');
    const oldPhysical = toPhysicalVaultPath(note.filePath);
    const nextPhysical = toPhysicalVaultPath(`notebooks/${nb.slug}/${note.id}.md`);
    const originalSwap = adapter.writeTempAndSwap.bind(adapter);
    vi.spyOn(adapter, 'writeTempAndSwap').mockImplementationOnce(async (noteId, filePath, content, expectedHash) => {
      await originalSwap(noteId, filePath, content, expectedHash);
      await db.pending_writes.put({
        noteId: note.id, targetRevision: 99, targetHash: await sha256Hex('concurrent save'), baseHash: note.contentHash,
        tempPath: `${note.filePath}.tmp-race`, stage: 'prepared', startedAt: Date.now(),
      });
    });
    await expect(adapter.moveNote(note.id, nb.id)).rejects.toThrow('Note changed during move');
    expect(fs.files.has(nextPhysical)).toBe(false);
    expect(fs.files.get(oldPhysical)?.data).toBe(body);
    expect(await db.notes.get(note.id)).toMatchObject({ notebookId: 'inbox', filePath: note.filePath, contentHash: note.contentHash });
    expect(await adapter.listPendingWrites()).toMatchObject([{ noteId: note.id, stage: 'prepared' }]);
  });
});

void Directory;