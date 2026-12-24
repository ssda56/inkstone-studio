import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InkstoneDatabase } from '@/platform/db';
import { WebStorageAdapter } from '@/platform/storageWeb';
import { InkstoneSaveCoordinator } from '@/core/saveCoordinator';
import {
  InlineTagConfirmationRequiredError,
  VaultCleanupDeferredError,
  VaultService,
  buildAssetMarkdownRef,
} from '@/core/vaultService';
import { seedSampleVault } from '@/core/sampleVault';
import { sha256Hex } from '@/core/hash';

let db: InkstoneDatabase;
let storage: WebStorageAdapter;
let coordinator: InkstoneSaveCoordinator;
let vault: VaultService;

beforeEach(async () => {
  db = new InkstoneDatabase('vault_test_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
  await db.open();
  storage = new WebStorageAdapter(db);
  coordinator = new InkstoneSaveCoordinator(storage, { retryBaseDelayMs: 10, retryMaxDelayMs: 50 });
  vault = new VaultService(storage, coordinator);
});

afterEach(async () => {
  coordinator.dispose();
  db.close();
});

describe('VaultService notes, notebooks and lifecycle', () => {
  it('creates bodies through SaveCoordinator, renames, pins, moves, trashes and restores', async () => {
    const notebook = await vault.createNotebook('工作手记', '#2256A6');
    const created = await vault.createNote(notebook.id, {
      title: '青花手记',
      content: '正文第一行，带着 #灵感。\n\n## 小节\n更多内容。',
    });
    expect(created.title).toBe('青花手记');
    expect(created.committedRevision).toBeGreaterThan(0);
    expect(await storage.readNoteContent(created.id)).toBe('# 青花手记\n\n正文第一行，带着 #灵感。\n\n## 小节\n更多内容。');
    expect(coordinator.getLiveSnapshot(created.id)?.content).toContain('# 青花手记');
    expect((await vault.getNoteTags(created.id)).map((tag) => [tag.tag, tag.source])).toEqual([['灵感', 'inline']]);

    await vault.renameNote(created.id, '新的题目');
    const renamed = await storage.readNoteContent(created.id);
    expect(renamed.startsWith('# 新的题目\n\n正文第一行')).toBe(true);
    expect((await vault.getNoteMeta(created.id))?.title).toBe('新的题目');

    await vault.setPinned(created.id, true);
    expect((await vault.listNotes())[0].isPinned).toBe(true);
    expect((await vault.listNotes())[0].id).toBe(created.id);

    await vault.moveNote(created.id, 'inbox');
    const moved = await vault.getNoteMeta(created.id);
    expect(moved?.notebookId).toBe('inbox');
    expect(moved?.filePath).toBe('notebooks/inbox/' + created.id + '.md');
    expect(coordinator.getLiveSnapshot(created.id)?.content).toBe(await storage.readNoteContent(created.id));

    await vault.trashNote(created.id);
    expect((await vault.listNotes()).map((note) => note.id)).not.toContain(created.id);
    expect((await vault.listNotes({ onlyTrashed: true })).map((note) => note.id)).toEqual([created.id]);
    await vault.restoreNote(created.id);
    expect((await vault.listNotes()).map((note) => note.id)).toContain(created.id);

    await vault.trashNote(created.id);
    await vault.emptyTrash();
    expect(await vault.getNoteMeta(created.id)).toBeNull();
    await expect(storage.readNoteContent(created.id)).rejects.toThrow();
  });

  it('moving or deleting notebooks flushes bodies first and refreshes coordinates', async () => {
    const nb = await vault.createNotebook('临时本');
    const kept = await vault.createNote(nb.id, '# 保留\n\n内容');
    // An unsaved live edit must be flushed before the adapter moves the file.
    const live = coordinator.getLiveSnapshot(kept.id);
    expect(live).not.toBeNull();
    coordinator.notifyChange(kept.id, '# 保留\n\n切换前的新内容', (await vault.getNoteMeta(kept.id))!.contentHash);
    await vault.deleteNotebook(nb.id, true);
    expect(await vault.getNoteMeta(kept.id)).toMatchObject({ notebookId: 'inbox', title: '保留' });
    expect(await storage.readNoteContent(kept.id)).toBe('# 保留\n\n切换前的新内容');

    const nb2 = await vault.createNotebook('待删本');
    const doomed = await vault.createNote(nb2.id, '# 不再保留');
    await vault.deleteNotebook(nb2.id, false);
    expect(await vault.getNoteMeta(doomed.id)).toBeNull();
    expect(coordinator.getLiveSnapshot(doomed.id)).toBeNull();
  });
});

describe('VaultService dual-source tags and YAML comments', () => {
  const initial = [
    '---',
    'title: 保留字段 # 标题注释',
    'tags: # 标签头注释',
    '  - 写作 # 写作注释',
    '  - 青花',
    'mood: 清朗 # 情绪注释',
    '---',
    '# 手记',
    '',
    '正文 #写作 与 #灵感。',
  ].join('\n');

  it('derives yaml/inline/both records, lists tag summaries and preserves YAML while editing tags', async () => {
    const note = await vault.createNote('inbox', initial);
    const tags = await vault.getNoteTags(note.id);
    expect(tags.map((tag) => [tag.tag, tag.source]).sort()).toEqual([
      ['写作', 'both'],
      ['灵感', 'inline'],
      ['青花', 'yaml'],
    ]);

    await vault.addYamlTag(note.id, '离线');
    let content = await storage.readNoteContent(note.id);
    expect(content).toContain('title: 保留字段 # 标题注释');
    expect(content).toContain('tags: # 标签头注释');
    expect(content).toContain('  - 写作 # 写作注释');
    expect(content).toContain('  - 离线\nmood: 清朗 # 情绪注释');
    expect(content).toContain('正文 #写作 与 #灵感。');

    await vault.removeYamlTag(note.id, '青花');
    content = await storage.readNoteContent(note.id);
    expect(content).not.toContain('- 青花');
    expect(content).toContain('mood: 清朗 # 情绪注释');
    expect((await vault.getNoteTags(note.id)).find((tag) => tag.tag === '青花')).toBeUndefined();

    const summaries = await vault.listTags();
    const writing = summaries.find((summary) => summary.tag === '写作');
    expect(writing).toMatchObject({ count: 1, yamlCount: 1, inlineCount: 1, bothCount: 1 });
    expect(summaries.map((summary) => summary.tag)).toEqual(expect.arrayContaining(['写作', '灵感', '离线']));
  });

  it('requires locating and confirming inline tags before touching body text', async () => {
    const note = await vault.createNote('inbox', initial);
    const plan = await vault.getTagRemovalPlan(note.id, '写作');
    expect(plan).toMatchObject({ source: 'both', yamlPresent: true, requiresInlineConfirmation: true });
    expect(plan.inlineOccurrences).toHaveLength(1);
    const occurrence = plan.inlineOccurrences[0];
    expect((await vault.readLiveContent(note.id)).slice(occurrence.from, occurrence.to)).toBe('#写作');

    await expect(vault.removeTag(note.id, '写作')).rejects.toBeInstanceOf(InlineTagConfirmationRequiredError);
    await expect(vault.removeTag(note.id, '写作', { removeInline: true, removeYaml: true })).rejects.toBeInstanceOf(
      InlineTagConfirmationRequiredError,
    );
    await expect(vault.removeInlineTag(note.id, occurrence, false)).rejects.toThrow(/confirmation/i);
    await expect(
      vault.removeTag(note.id, '写作', {
        removeInline: true,
        removeYaml: true,
        confirmed: true,
        occurrence: { ...occurrence, from: occurrence.from + 1, to: occurrence.to + 1 },
      }),
    ).rejects.toThrow(/stale/i);
    // Failed confirmations never modified the note.
    expect(await storage.readNoteContent(note.id)).toBe(initial);

    const result = await vault.removeTag(note.id, '写作', {
      removeInline: true,
      removeYaml: true,
      confirmed: true,
      occurrence,
    });
    expect(result.skippedNoop).toBe(false);
    const content = await storage.readNoteContent(note.id);
    expect(content).not.toContain('#写作');
    expect(content).not.toContain('- 写作');
    expect(content).toContain('title: 保留字段 # 标题注释');
    expect(content).toContain('mood: 清朗 # 情绪注释');
    expect(content).toContain('  - 青花');
    expect(content).toContain('正文 与 #灵感。');
    expect(await vault.getNoteTags(note.id)).toEqual([
      { id: note.id + '::青花', noteId: note.id, tag: '青花', source: 'yaml' },
      { id: note.id + '::灵感', noteId: note.id, tag: '灵感', source: 'inline' },
    ]);

    // Explicitly dropping only the YAML side keeps the inline occurrence indexed.
    const note2 = await vault.createNote('inbox', '---\ntags: [写作, 保留]\n---\n# 两源标签\n\n正文 #写作');
    await vault.removeTag(note2.id, '写作', { removeInline: false, removeYaml: true });
    expect((await vault.getNoteTags(note2.id)).map((tag) => [tag.tag, tag.source])).toEqual([
      ['保留', 'yaml'],
      ['写作', 'inline'],
    ]);
    expect(await storage.readNoteContent(note2.id)).toContain('正文 #写作');
  });
});

describe('VaultService shared image reference cleanup', () => {
  it('keeps a shared image after deleting A, keeps it while a snapshot references it, and removes it at zero references', async () => {
    const a = await vault.createNote('inbox', '# 文稿 A');
    const b = await vault.createNote('inbox', '# 文稿 B');
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4, 5]);
    const blob = new Blob([bytes], { type: 'image/png' });
    const asset = await vault.saveImageAsset(a.id, blob, 'png');
    const same = await vault.saveImageAsset(b.id, blob);
    expect(same.id).toBe(asset.id);
    expect(asset.relativePath).toBe('assets/' + asset.fileName);

    const ref = await vault.imageMarkdown(b.id, asset, '青花瓷片');
    expect(ref).toBe(buildAssetMarkdownRef('notebooks/inbox/' + b.id + '.md', asset, '青花瓷片'));
    expect(ref).toBe('![青花瓷片](../../assets/' + asset.fileName + ')');
    await vault.replaceContent(a.id, '# 文稿 A\n\n' + ref);
    await vault.replaceContent(b.id, '# 文稿 B\n\n' + ref);

    // A and B both link the asset: deleting A must not remove metadata or blob.
    await vault.permanentlyDeleteNote(a.id);
    expect(await db.assets.get(asset.id)).toBeDefined();
    expect(await db.asset_blobs.get(asset.id)).toBeDefined();
    expect(await db.note_assets.where('assetId').equals(asset.id).count()).toBe(1);
    expect(await vault.cleanupUnreferencedAssets([asset.id])).toBe(0);

    // B's history snapshot keeps the asset alive after B's body stops using it.
    const snapshot = await vault.createSnapshot(b.id, 'manual');
    expect(JSON.parse(snapshot.assetRefsJson)).toContain(asset.id);
    await vault.replaceContent(b.id, '# 文稿 B\n\n图片已从正文移除。');
    expect(await db.note_assets.where('assetId').equals(asset.id).count()).toBe(0);
    expect(await vault.cleanupUnreferencedAssets([asset.id])).toBe(0);
    expect(await db.assets.get(asset.id)).toBeDefined();

    // Removing the final snapshot reference releases the shared physical asset.
    await vault.deleteSnapshot(snapshot.id);
    expect(await db.assets.get(asset.id)).toBeUndefined();
    expect(await db.asset_blobs.get(asset.id)).toBeUndefined();
  });
});

describe('sample vault seeding', () => {
  it('seeds three dual-theme guide notes once via SaveCoordinator and never overwrites an existing library', async () => {
    const first = await seedSampleVault(vault);
    expect(first.seeded).toBe(true);
    expect(first.createdNoteIds).toHaveLength(3);
    expect(first.notes).toHaveLength(3);
    expect(first.notebooks.map((notebook) => notebook.name)).toEqual(expect.arrayContaining(['收件箱', '青花手记', '墨玉随想']));
    const welcome = first.notes.find((note) => note.title === '欢迎来到砚台');
    expect(welcome).toBeDefined();
    expect(welcome?.isPinned).toBe(true);
    expect(welcome?.committedRevision).toBeGreaterThan(0);
    const welcomeBody = await storage.readNoteContent(welcome!.id);
    expect(welcomeBody).toContain('theme: both');
    expect(welcomeBody).toContain('# 下面的自定义字段与注释会原样保留');
    expect(welcomeBody).toContain('# 欢迎来到砚台');
    const tags = await vault.getNoteTags(welcome!.id);
    expect(tags.find((tag) => tag.tag === '指南')?.source).toBe('both');
    expect(first.notes.some((note) => note.title === '青花：清晨的稿纸')).toBe(true);
    expect(first.notes.some((note) => note.title === '墨玉：夜读与公式')).toBe(true);
    for (const note of first.notes) {
      expect(coordinator.getStatus(note.id).dirty).toBe(false);
    }

    const second = await seedSampleVault(vault);
    expect(second.seeded).toBe(false);
    expect(second.createdNoteIds).toEqual([]);
    expect(second.notes).toHaveLength(3);
    expect(await storage.readNoteContent(welcome!.id)).toBe(welcomeBody);
  });
});

describe('VaultService GC safety gate against live edits, failures and pending imports', () => {
  const pngBytes = () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6, 5, 4]);

  async function assetLinkCount(assetId: string): Promise<number> {
    return db.note_assets.where('assetId').equals(assetId).count();
  }

  it('keeps an image that a live undo re-references when deleting the last snapshot would otherwise GC it', async () => {
    const note = await vault.createNote('inbox', '# 图稿\n\n正文。');
    const asset = await vault.saveImageAsset(note.id, new Blob([pngBytes()], { type: 'image/png' }), 'png');
    const ref = await vault.imageMarkdown(note.id, asset, '青花瓷片');
    const withImage = '# 图稿\n\n' + ref;
    const withoutImage = '# 图稿\n\n图片刚从正文移除。';
    await vault.replaceContent(note.id, withImage);
    const snapshot = await vault.createSnapshot(note.id, 'manual');
    await vault.replaceContent(note.id, withoutImage);
    expect(await assetLinkCount(asset.id)).toBe(0);
    // The snapshot is now the only index reference keeping the asset alive.
    expect(await vault.cleanupUnreferencedAssets([])).toBe(0);
    expect(await db.assets.get(asset.id)).toBeDefined();

    // Live undo restores the image in the editor before any draft/save timer fires.
    const meta = (await vault.getNoteMeta(note.id))!;
    const undoRevision = coordinator.notifyChange(note.id, withImage, meta.contentHash);
    expect(coordinator.getStatus(note.id)).toMatchObject({ dirty: true, unreadable: false });

    // Deleting the last snapshot triggers vault-wide GC. The gate must flush
    // the live undo first, so the reference is a real link again and the
    // adapter transaction sees it; the image must survive.
    await vault.deleteSnapshot(snapshot.id);
    expect(coordinator.getStatus(note.id)).toMatchObject({ dirty: false, committedRevision: undoRevision });
    expect(await storage.readNoteContent(note.id)).toBe(withImage);
    expect(await assetLinkCount(asset.id)).toBe(1);
    expect(await db.assets.get(asset.id)).toBeDefined();
    expect(await db.asset_blobs.get(asset.id)).toBeDefined();

    // Only once the reference is genuinely saved away does a full scan reclaim it.
    await vault.replaceContent(note.id, withoutImage);
    expect(await vault.cleanupUnreferencedAssets([])).toBe(1);
    expect(await db.assets.get(asset.id)).toBeUndefined();
    expect(await db.asset_blobs.get(asset.id)).toBeUndefined();
  });

  it('skips physical GC entirely while a note is composing and keeps the image for the pending undo', async () => {
    const note = await vault.createNote('inbox', '# 组字中的撤销\n\n正文。');
    const asset = await vault.saveImageAsset(note.id, new Blob([pngBytes()], { type: 'image/png' }), 'png');
    const ref = await vault.imageMarkdown(note.id, asset, '图');
    const withImage = '# 组字中的撤销\n\n' + ref;
    const withoutImage = '# 组字中的撤销\n\n无图。';
    await vault.replaceContent(note.id, withImage);
    const snapshot = await vault.createSnapshot(note.id, 'manual');
    await vault.replaceContent(note.id, withoutImage);
    expect(await assetLinkCount(asset.id)).toBe(0);

    const meta = (await vault.getNoteMeta(note.id))!;
    coordinator.setComposing(note.id, true);
    coordinator.notifyChange(note.id, withImage, meta.contentHash);
    await expect(coordinator.flush(note.id, 'manual')).rejects.toThrow(/composition/i);
    const gcSpy = vi.spyOn(storage, 'gcUnreferencedAssets');
    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap');

    // Snapshot deletion still removes the history row, but no physical asset GC
    // may run while the only re-reference is an in-flight IME composition.
    await vault.deleteSnapshot(snapshot.id);
    expect(gcSpy).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(await db.assets.get(asset.id)).toBeDefined();
    expect(await db.asset_blobs.get(asset.id)).toBeDefined();
    expect(coordinator.getStatus(note.id)).toMatchObject({ dirty: true, error: null });

    // Finishing composition lets the GC gate flush the undo; the link returns
    // before the adapter is consulted and the shared image is retained.
    coordinator.setComposing(note.id, false);
    expect(await vault.cleanupUnreferencedAssets([])).toBe(0);
    expect(coordinator.getStatus(note.id).dirty).toBe(false);
    expect(await storage.readNoteContent(note.id)).toBe(withImage);
    expect(await assetLinkCount(asset.id)).toBe(1);
    expect(await db.assets.get(asset.id)).toBeDefined();
  });

  it('never calls the adapter GC when flushing the dirty undo fails', async () => {
    const note = await vault.createNote('inbox', '# 保存失败中的撤销\n\n正文。');
    const asset = await vault.saveImageAsset(note.id, new Blob([pngBytes()], { type: 'image/png' }), 'png');
    // A second, unlinked image gives the later successful scan a real candidate
    // so we can observe that only the orphan is passed to the adapter GC.
    const orphan = await vault.saveImageAsset(
      note.id,
      new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 42, 43, 44, 45])], { type: 'image/png' }),
      'png',
    );
    const ref = await vault.imageMarkdown(note.id, asset, '图');
    const withImage = '# 保存失败中的撤销\n\n' + ref;
    await vault.replaceContent(note.id, withImage);
    const snapshot = await vault.createSnapshot(note.id, 'manual');
    await vault.replaceContent(note.id, '# 保存失败中的撤销\n\n无图。');
    expect(await assetLinkCount(asset.id)).toBe(0);
    expect(await assetLinkCount(orphan.id)).toBe(0);

    const originalWrite = storage.writeTempAndSwap.bind(storage);
    let failWrites = 10;
    vi.spyOn(storage, 'writeTempAndSwap').mockImplementation(async (noteId, filePath, content, expectedHash) => {
      if (failWrites > 0) {
        failWrites -= 1;
        throw new Error('disk full during undo');
      }
      return originalWrite(noteId, filePath, content, expectedHash);
    });
    const meta = (await vault.getNoteMeta(note.id))!;
    coordinator.notifyChange(note.id, withImage, meta.contentHash);
    await expect(coordinator.flush(note.id, 'manual')).rejects.toThrow('disk full during undo');
    expect(coordinator.getStatus(note.id)).toMatchObject({ dirty: true, stage: 'error' });
    expect(await storage.getRecoveryDraft(note.id)).toMatchObject({ content: withImage });

    const gcSpy = vi.spyOn(storage, 'gcUnreferencedAssets');
    await vault.deleteSnapshot(snapshot.id);
    expect(gcSpy).not.toHaveBeenCalled();
    expect(await db.assets.get(asset.id)).toBeDefined();
    expect(await db.asset_blobs.get(asset.id)).toBeDefined();
    expect(await db.assets.get(orphan.id)).toBeDefined();

    // Disk recovers: flushing commits the undo and GC now proves the image is
    // still referenced. Only the provably unreferenced orphan is handed to the
    // adapter, never the protected image.
    failWrites = 0;
    expect(await vault.cleanupUnreferencedAssets([])).toBe(1);
    expect(gcSpy).toHaveBeenCalledTimes(1);
    expect(gcSpy.mock.calls[0][0]).toEqual([orphan.id]);
    expect(gcSpy.mock.calls[0][0]).not.toContain(asset.id);
    expect(await db.assets.get(orphan.id)).toBeUndefined();
    expect(coordinator.getStatus(note.id).dirty).toBe(false);
    expect(await storage.readNoteContent(note.id)).toBe(withImage);
    expect(await db.assets.get(asset.id)).toBeDefined();
    expect(await db.asset_blobs.get(asset.id)).toBeDefined();
    expect(await assetLinkCount(asset.id)).toBe(1);
  });

  it('propagates body read failure, blocks GC and permanent delete, and resumes after a successful read', async () => {
    const failing = await vault.createNote('inbox', '# 读取失败\n\n正文。');
    const other = await vault.createNote('inbox', '# 其他稿件\n\n正文。');
    const asset = await vault.saveImageAsset(failing.id, new Blob([pngBytes()], { type: 'image/png' }), 'png');
    const ref = await vault.imageMarkdown(failing.id, asset, '图');
    const withImage = '# 读取失败\n\n' + ref;
    await vault.replaceContent(failing.id, withImage);

    const originalRead = storage.readNoteContent.bind(storage);
    let readFailures = 1;
    vi.spyOn(storage, 'readNoteContent').mockImplementation(async (noteId) => {
      if (readFailures > 0) {
        readFailures -= 1;
        throw new Error('body read failed');
      }
      return originalRead(noteId);
    });
    await expect(vault.readPersistedContent(failing.id)).rejects.toThrow('body read failed');
    expect(coordinator.getStatus(failing.id)).toMatchObject({ unreadable: true, dirty: false, stage: 'error' });
    expect(await vault.getNoteMeta(failing.id)).not.toBeNull();

    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap');
    const snapshotSpy = vi.spyOn(storage, 'saveSnapshot');
    const gcSpy = vi.spyOn(storage, 'gcUnreferencedAssets');
    await expect(vault.createSnapshot(failing.id, 'manual')).rejects.toThrow(/unavailable/i);
    await expect(vault.replaceContent(failing.id, '# 空白覆盖')).rejects.toThrow(/unavailable/i);
    await expect(coordinator.flush(failing.id, 'manual')).rejects.toThrow(/unavailable/i);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();

    // Full-vault GC cannot prove what the unreadable body references, so it
    // must not even call the adapter's delete transaction.
    expect(await vault.cleanupUnreferencedAssets([])).toBe(0);
    expect(gcSpy).not.toHaveBeenCalled();
    expect(await db.assets.get(asset.id)).toBeDefined();

    // The adapter couples permanent delete with an internal GC; the whole
    // operation is deferred while the vault is unreadable.
    await expect(vault.permanentlyDeleteNote(other.id)).rejects.toBeInstanceOf(VaultCleanupDeferredError);
    expect(await vault.getNoteMeta(other.id)).not.toBeNull();

    // Erasing a snapshot row is allowed, but its GC must be skipped as well.
    const oldSnapshot = await storage.saveSnapshot(failing.id, '# 旧快照\n\n仅历史。', 'manual');
    await vault.deleteSnapshot(oldSnapshot.id);
    expect(await storage.getSnapshot(oldSnapshot.id)).toBeNull();
    expect(gcSpy).not.toHaveBeenCalled();
    expect(await db.assets.get(asset.id)).toBeDefined();

    // A successful persisted read clears the block; the unchanged disk body is
    // never overwritten from a stale/blank editor.
    expect(await vault.readPersistedContent(failing.id)).toBe(withImage);
    expect(coordinator.getStatus(failing.id)).toMatchObject({ unreadable: false, dirty: false, error: null });
    expect(await storage.readNoteContent(failing.id)).toBe(withImage);
    await vault.permanentlyDeleteNote(other.id);
    expect(await vault.getNoteMeta(other.id)).toBeNull();
    expect(await db.assets.get(asset.id)).toBeDefined();
    expect(await assetLinkCount(asset.id)).toBe(1);
  });

  it('protects an image referenced only by a recovery draft and releases it after the draft is cleared', async () => {
    const note = await vault.createNote('inbox', '# 草稿保护\n\n正文。');
    const asset = await vault.saveImageAsset(note.id, new Blob([pngBytes()], { type: 'image/png' }), 'png');
    const ref = await vault.imageMarkdown(note.id, asset, '图');
    const withImage = '# 草稿保护\n\n' + ref;
    await vault.replaceContent(note.id, withImage);
    await vault.replaceContent(note.id, '# 草稿保护\n\n已移除图片引用。');
    expect(await assetLinkCount(asset.id)).toBe(0);

    // Crash-left recovery draft references the asset; no live editor state is dirty.
    const meta = (await vault.getNoteMeta(note.id))!;
    await storage.saveRecoveryDraft({
      noteId: note.id,
      content: withImage,
      contentHash: await sha256Hex(withImage),
      baseHash: 'f'.repeat(64),
      revision: meta.committedRevision + 1,
      updatedAt: Date.now(),
    });
    const gcSpy = vi.spyOn(storage, 'gcUnreferencedAssets');
    expect(await vault.cleanupUnreferencedAssets([])).toBe(0);
    expect(await db.assets.get(asset.id)).toBeDefined();
    expect(await db.asset_blobs.get(asset.id)).toBeDefined();
    for (const call of gcSpy.mock.calls) expect(call[0]).not.toContain(asset.id);

    await storage.clearRecoveryDraftIfRevision(note.id, Number.MAX_SAFE_INTEGER);
    expect(await storage.getRecoveryDraft(note.id)).toBeNull();
    expect(await vault.cleanupUnreferencedAssets([])).toBe(1);
    expect(await db.assets.get(asset.id)).toBeUndefined();
    expect(await db.asset_blobs.get(asset.id)).toBeUndefined();
  });

  it('skips GC while an import/pending write is in flight, and reclaims only after it clears', async () => {
    const note = await vault.createNote('inbox', '# 导入保护\n\n正文。');
    const asset = await vault.saveImageAsset(note.id, new Blob([pngBytes()], { type: 'image/png' }), 'png');
    await vault.replaceContent(note.id, '# 导入保护\n\n无图。');
    expect(await assetLinkCount(asset.id)).toBe(0);

    await storage.putPendingWrite({
      noteId: 'import-anchor-in-flight',
      targetRevision: 1,
      targetHash: '0'.repeat(64),
      baseHash: '0'.repeat(64),
      tempPath: 'notebooks/inbox/import-anchor-in-flight.md.tmp',
      stage: 'prepared',
      startedAt: Date.now(),
    });
    const gcSpy = vi.spyOn(storage, 'gcUnreferencedAssets');
    expect(await vault.cleanupUnreferencedAssets([asset.id])).toBe(0);
    expect(gcSpy).not.toHaveBeenCalled();
    expect(await db.assets.get(asset.id)).toBeDefined();

    await storage.clearPendingWrite('import-anchor-in-flight');
    expect(await vault.cleanupUnreferencedAssets([asset.id])).toBe(1);
    expect(await db.assets.get(asset.id)).toBeUndefined();
    expect(await db.asset_blobs.get(asset.id)).toBeUndefined();
  });
});

describe('VaultService move/rollback coordination with live editing', () => {
  it('flushes before a move, blocks commits while moving, and saves edits typed during the move to the new path', async () => {
    const nbA = await vault.createNotebook('甲本');
    const nbB = await vault.createNotebook('乙本');
    const note = await vault.createNote(nbA.id, '# 移动前\n\n初稿。');
    const originalMove = storage.moveNote.bind(storage);
    let releaseMove!: () => void;
    const moveGate = new Promise<void>((resolve) => { releaseMove = resolve; });
    let signalMoveStarted!: () => void;
    const moveStarted = new Promise<void>((resolve) => { signalMoveStarted = resolve; });
    const calls: Array<{ dirty: boolean; stage: string; committedRevision: number; path: string }> = [];
    vi.spyOn(storage, 'moveNote').mockImplementation(async (noteId, targetNotebookId) => {
      const status = coordinator.getStatus(noteId);
      const current = await vault.getNoteMeta(noteId);
      calls.push({ dirty: status.dirty, stage: status.stage, committedRevision: status.committedRevision, path: current!.filePath });
      signalMoveStarted();
      await moveGate;
      return originalMove(noteId, targetNotebookId);
    });

    const before = (await vault.getNoteMeta(note.id))!;
    const beforeMoveEdit = '# 移动前\n\n尚未自动保存的最新正文。';
    const beforeRev = coordinator.notifyChange(note.id, beforeMoveEdit, before.contentHash);
    const movePromise = vault.moveNote(note.id, nbB.id);
    await moveStarted;
    // runExclusive flushed the pending edit before the adapter was allowed to move the note.
    expect(calls[0]).toMatchObject({ dirty: false, stage: 'saved', committedRevision: beforeRev, path: before.filePath });
    expect(await storage.readNoteContent(note.id)).toBe(beforeMoveEdit);

    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap');
    const metaDuringMove = (await vault.getNoteMeta(note.id))!;
    const duringMoveEdit = '# 移动中继续输入\n\n要写到新路径。';
    const duringRev = coordinator.notifyChange(note.id, duringMoveEdit, metaDuringMove.contentHash);
    const flushDuringMove = coordinator.flush(note.id, 'manual');
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    // The structural hold is active: no draft/swap/index commit ran for the new edit yet.
    expect(writeSpy).not.toHaveBeenCalled();
    expect(coordinator.getStatus(note.id)).toMatchObject({ dirty: true, saving: false, revision: duringRev });

    releaseMove();
    await movePromise;
    const flushResult = await flushDuringMove;
    expect(flushResult).toMatchObject({ committedRevision: duringRev, skippedNoop: false });
    const moved = (await vault.getNoteMeta(note.id))!;
    expect(moved.notebookId).toBe(nbB.id);
    expect(moved.filePath).not.toBe(before.filePath);
    expect(moved.filePath).not.toBe(metaDuringMove.filePath);
    expect(await storage.readNoteContent(note.id)).toBe(duringMoveEdit);
    expect(moved.title).toBe('移动中继续输入');
    expect(coordinator.getStatus(note.id)).toMatchObject({ dirty: false, stage: 'saved', committedRevision: duringRev });
    // Exactly one commit was made after the hold released, and it targeted the new file coordinates.
    const committedPaths = writeSpy.mock.calls.map((call) => call[1]);
    expect(committedPaths).toEqual([moved.filePath]);
    expect(committedPaths).not.toContain(before.filePath);
  });

  it('keeps the latest body and original notebook when a move fails, then succeeds on retry', async () => {
    const nbA = await vault.createNotebook('留在甲本');
    const nbB = await vault.createNotebook('迁往乙本');
    const note = await vault.createNote(nbA.id, '# 原文\n\n第一段。');
    const meta = (await vault.getNoteMeta(note.id))!;
    const latest = '# 原文\n\n失败前的最新内容。';
    coordinator.notifyChange(note.id, latest, meta.contentHash);
    const originalMove = storage.moveNote.bind(storage);
    let failures = 1;
    vi.spyOn(storage, 'moveNote').mockImplementation(async (noteId, target) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('move fault');
      }
      return originalMove(noteId, target);
    });

    await expect(vault.moveNote(note.id, nbB.id)).rejects.toThrow('move fault');
    expect((await vault.getNoteMeta(note.id))!.notebookId).toBe(nbA.id);
    expect((await vault.getNoteMeta(note.id))!.filePath).toBe(meta.filePath);
    expect(await storage.readNoteContent(note.id)).toBe(latest);
    expect(coordinator.getStatus(note.id)).toMatchObject({ dirty: false, stage: 'saved' });

    await vault.moveNote(note.id, nbB.id);
    expect((await vault.getNoteMeta(note.id))!.notebookId).toBe(nbB.id);
    expect(await storage.readNoteContent(note.id)).toBe(latest);
    expect(coordinator.getLiveSnapshot(note.id)?.content).toBe(latest);
  });

  it('captures the latest live text in pre-restore before rolling back and commits the restore through coordinator revisions', async () => {
    const note = await vault.createNote('inbox', '# 第一版\n\n初始正文。');
    const target = await vault.createSnapshot(note.id, 'manual');
    const meta = (await vault.getNoteMeta(note.id))!;
    const liveDraft = '# 当前实时稿\n\n尚未自动保存的输入。';
    coordinator.notifyChange(note.id, liveDraft, meta.contentHash);
    const result = await vault.rollbackToSnapshot(note.id, target.id);
    expect(result.skippedNoop).toBe(false);
    expect(result.committedRevision).toBeGreaterThan(meta.committedRevision);
    expect(await storage.readNoteContent(note.id)).toBe('# 第一版\n\n初始正文。');
    const snapshots = await storage.listSnapshots(note.id);
    const preRestore = snapshots.find((snapshot) => snapshot.reason === 'pre-restore');
    expect(preRestore?.content).toBe(liveDraft);
    expect(coordinator.getLiveSnapshot(note.id)?.content).toBe('# 第一版\n\n初始正文。');
    expect(coordinator.getStatus(note.id)).toMatchObject({ dirty: false, stage: 'saved' });
    // Rollback is itself reversible from the captured live text.
    await vault.rollbackToSnapshot(note.id, preRestore!.id);
    expect(await storage.readNoteContent(note.id)).toBe(liveDraft);
  });
});
