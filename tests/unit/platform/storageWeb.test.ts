import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@/core/hash';
import { InkstoneDatabase } from '@/platform/db';
import { INBOX_NOTEBOOK_ID } from '@/platform/storageShared';
import { WebStorageAdapter } from '@/platform/storageWeb';
import type { NoteTagRecord, PendingWriteRecord, RecoveryDraft } from '@/platform/types';

let db: InkstoneDatabase;
let storage: WebStorageAdapter;

beforeEach(async () => {
  db = new InkstoneDatabase(`web_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  await db.open();
  storage = new WebStorageAdapter(db);
});

afterEach(async () => {
  db.close();
});

describe('WebStorageAdapter contract', () => {
  it('rolls back a partially indexed creation (including tags and content)', async () => {
    const commit = storage.commitNoteIndexTx.bind(storage);
    vi.spyOn(storage, 'commitNoteIndexTx').mockImplementationOnce(async (payload) => {
      await commit(payload);
      throw new Error('index fault');
    });
    await expect(storage.createNote('inbox', '# title\n#tag')).rejects.toThrow('index fault');
    expect(await db.notes.count()).toBe(0);
    expect(await db.note_contents.count()).toBe(0);
    expect(await db.note_tags.count()).toBe(0);
    expect(await db.note_assets.count()).toBe(0);

  });

  it('distinguishes an empty note from unreadable content', async () => {
    const note = await storage.createNote('inbox');
    expect(await storage.readNoteContent(note.id)).toBe('');
    await db.note_contents.delete(note.id);
    await expect(storage.readNoteContent(note.id)).rejects.toMatchObject({ code: 'NOTE_CONTENT_UNAVAILABLE' });
  });

  it('manages notebooks CRUD, default inbox and moveNotesToInbox semantics', async () => {
    const initial = await storage.listNotebooks();
    expect(initial.map((n) => n.id)).toContain(INBOX_NOTEBOOK_ID);
    const nb = await storage.createNotebook('工作灵感', '#2256A6');
    expect(nb.slug).toBeTruthy();
    await storage.renameNotebook(nb.id, '工作笔记');
    expect((await storage.listNotebooks()).find((n) => n.id === nb.id)?.name).toBe('工作笔记');

    const noteA = await storage.createNote(nb.id, '# A');
    const noteB = await storage.createNote(nb.id, '# B');
    await storage.deleteNotebook(nb.id, true);
    expect((await storage.listNotebooks()).find((n) => n.id === nb.id)).toBeUndefined();
    expect((await storage.listNotes({ notebookId: INBOX_NOTEBOOK_ID })).map((n) => n.id).sort()).toEqual([noteA.id, noteB.id].sort());

    const nb2 = await storage.createNotebook('临时本');
    const doomed = await storage.createNote(nb2.id, '# doomed');
    await storage.deleteNotebook(nb2.id, false);
    expect(await db.notes.get(doomed.id)).toBeUndefined();
    await expect(storage.deleteNotebook(INBOX_NOTEBOOK_ID, true)).rejects.toThrow();
  });

  it('extracts H1 title, excerpt, stats and inline tags; supports pin/trash/restore/delete and filters', async () => {
    const content = '---\ntags: [work]\n---\n# 青花瓷排版\n\n正文内容 **加粗** #灵感 #Work ' + '字'.repeat(170);
    const note = await storage.createNote('inbox', content);
    expect(note.title).toBe('青花瓷排版');
    expect(note.excerpt.length).toBeLessThanOrEqual(160);
    expect(note.wordCount).toBeGreaterThan(150);
    expect(note.readingMinutes).toBeGreaterThanOrEqual(1);
    expect(await storage.readNoteContent(note.id)).toBe(content);

    const tags = await db.note_tags.where('noteId').equals(note.id).toArray();
    expect(tags.map((t) => t.tag).sort()).toEqual(['work', '灵感'].sort());
    expect(await storage.listNotes({ tag: '#灵感' })).toHaveLength(1);

    const other = await storage.createNote('inbox', '普通文稿');
    await storage.setNotePinned!(other.id, true);
    expect((await storage.listNotes())[0].id).toBe(other.id);

    await storage.trashNote(note.id);
    expect((await storage.listNotes()).map((n) => n.id)).not.toContain(note.id);
    expect((await storage.listNotes({ onlyTrashed: true })).map((n) => n.id)).toEqual([note.id]);
    expect((await storage.listNotes({ includeTrashed: true })).length).toBe(2);
    await storage.restoreNote(note.id);
    expect((await storage.listNotes()).map((n) => n.id)).toContain(note.id);

    await storage.permanentlyDeleteNote(other.id);
    expect(await db.notes.get(other.id)).toBeUndefined();
    expect(await db.note_contents.get(other.id)).toBeUndefined();
  });

  it('writeTempAndSwap commits canonical body and cleans temporary records', async () => {
    const note = await storage.createNote('inbox', 'v1');
    const body = '# v2\n新正文';
    const hash = await sha256Hex(body);
    await storage.writeTempAndSwap(note.id, note.filePath, body, hash);
    expect(await storage.readNoteContent(note.id)).toBe(body);
    const contentRows = await db.note_contents.toArray();
    expect(contentRows).toHaveLength(1);
    expect(contentRows[0].contentHash).toBe(hash);
    await expect(storage.writeTempAndSwap(note.id, '../escape.md', 'bad', await sha256Hex('bad'))).rejects.toThrow(/Unsafe/);
  });

  it('commitNoteIndexTx updates notes/tags/assets atomically, rejects stale revision and rotates auto snapshots to 10', async () => {
    const note = await storage.createNote('inbox', '# initial');
    const nextHash = await sha256Hex('updated');
    const tags: NoteTagRecord[] = [
      { id: `${note.id}::a`, noteId: note.id, tag: 'A', source: 'yaml' },
      { id: `${note.id}::b`, noteId: note.id, tag: 'b', source: 'inline' },
      { id: `${note.id}::a`, noteId: note.id, tag: 'a', source: 'inline' },
    ];
    await storage.commitNoteIndexTx({
      note: { ...note, title: 'updated', committedRevision: 5, contentHash: nextHash },
      tags,
      assetIds: [],
      snapshot: { id: 's-1', noteId: note.id, content: 'v1', contentHash: 'h1', assetRefsJson: '[]', reason: 'auto', createdAt: 1 },
      maxAutoSnapshots: 10,
    });
    const tagRows = await db.note_tags.where('noteId').equals(note.id).toArray();
    expect(tagRows).toHaveLength(2);
    expect(tagRows.find((t) => t.tag === 'a')?.source).toBe('both');

    // Stale commit must roll back without overwriting revision 5.
    await expect(storage.commitNoteIndexTx({
      note: { ...note, title: 'STALE', committedRevision: 2 },
      tags: [],
      assetIds: [],
    })).rejects.toThrow(/Stale commit/);
    expect((await db.notes.get(note.id))?.title).toBe('updated');

    // Insert 15 auto snapshots; only latest 10 remain.
    for (let i = 2; i <= 15; i++) {
      await storage.commitNoteIndexTx({
        note: { ...note, title: 'updated', committedRevision: 5 },
        tags,
        assetIds: [],
        snapshot: { id: `s-${i}`, noteId: note.id, content: `v${i}`, contentHash: `h${i}`, assetRefsJson: '[]', reason: 'auto', createdAt: i },
      });
    }
    const snaps = await storage.listSnapshots(note.id);
    expect(snaps).toHaveLength(10);
    expect(snaps.every((s) => s.createdAt >= 6)).toBe(true);
  });

  it('pending writes, recovery drafts and revision-guarded draft cleanup work', async () => {
    const note = await storage.createNote('inbox', 'base');
    const pending: PendingWriteRecord = {
      noteId: note.id, targetRevision: 12, targetHash: 'th', baseHash: 'bh',
      tempPath: `${note.filePath}.tmp-abc`, stage: 'temp_written', startedAt: Date.now(),
    };
    await storage.putPendingWrite(pending);
    expect(await storage.listPendingWrites()).toHaveLength(1);
    await storage.clearPendingWrite(note.id);
    expect(await storage.listPendingWrites()).toHaveLength(0);

    const draft13: RecoveryDraft = { noteId: note.id, content: 'v13', contentHash: 'h13', baseHash: 'b12', revision: 13, updatedAt: Date.now() };
    await storage.saveRecoveryDraft(draft13);
    await storage.clearRecoveryDraftIfRevision(note.id, 12);
    expect((await storage.getRecoveryDraft(note.id))?.revision).toBe(13);
    await storage.clearRecoveryDraftIfRevision(note.id, 13);
    expect(await storage.getRecoveryDraft(note.id)).toBeNull();
    expect(await storage.listAllRecoveryDrafts()).toEqual([]);
  });

  it('moves notes by updating only filePath and notebook metadata', async () => {
    const assetBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
    const note = await storage.createNote('inbox', 'start');
    const asset = await storage.saveImageAsset(note.id, assetBlob, 'png');
    await storage.commitNoteIndexTx({
      note: (await db.notes.get(note.id))!,
      tags: [],
      assetIds: [asset.id],
    });
    await storage.writeTempAndSwap(note.id, note.filePath, `![图](../assets/${asset.fileName})`, await sha256Hex(`![图](../assets/${asset.fileName})`));
    const nb = await storage.createNotebook('深层目录本');
    const swap = vi.spyOn(storage, 'writeTempAndSwap');
    await storage.moveNote(note.id, nb.id);
    expect(swap).not.toHaveBeenCalled();
    const moved = (await storage.listNotes({ notebookId: nb.id }))[0];
    expect(moved.notebookId).toBe(nb.id);
    expect(moved.filePath).toBe(`notebooks/${nb.slug}/${note.id}.md`);
    const movedBody = await storage.readNoteContent(note.id);
    expect(movedBody).toContain(`../assets/${asset.fileName}`);
  });
});