import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InkstoneDatabase } from '@/platform/db';
import { WebStorageAdapter } from '@/platform/storageWeb';
import { InkstoneSaveCoordinator } from '@/core/saveCoordinator';
import { sha256Hex } from '@/core/hash';
import type { NoteMeta, RecoveryDraft } from '@/platform/types';

let db: InkstoneDatabase;
let storage: WebStorageAdapter;
let coordinator: InkstoneSaveCoordinator;

function realTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function flushAsync(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) await realTick();
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label = 'condition', timeoutMs = 10_000): Promise<void> {
  // Date is fake in these tests; performance.now() provides a real monotonic deadline.
  const startedAt = performance.now();
  while (true) {
    if (await predicate()) return;
    if (performance.now() - startedAt >= timeoutMs) break;
    await realTick();
  }
  throw new Error('Timed out waiting for ' + label);
}

async function createBlankNote(): Promise<NoteMeta> {
  return storage.createNote('inbox', '');
}

async function readMeta(noteId: string): Promise<NoteMeta> {
  const notes = await storage.listNotes({ includeTrashed: true });
  const meta = notes.find((note) => note.id === noteId);
  if (!meta) throw new Error('Note metadata missing: ' + noteId);
  return meta;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  db = new InkstoneDatabase('saver_test_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
  await db.open();
  storage = new WebStorageAdapter(db);
  coordinator = new InkstoneSaveCoordinator(storage, {
    retryBaseDelayMs: 1000,
    retryMaxDelayMs: 4000,
  });
});

afterEach(async () => {
  coordinator.dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
  db.close();
});

describe('SaveCoordinator timers, IME pause and explicit flush', () => {
  it('writes a recovery draft after 800ms idle and formally saves at 2500ms idle', async () => {
    const meta = await createBlankNote();
    const content = '# 初稿\n\n第一段文字。';
    const revision = coordinator.notifyChange(meta.id, content, meta.contentHash);
    expect(revision).toBeGreaterThan(meta.committedRevision);

    await vi.advanceTimersByTimeAsync(799);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(await storage.readNoteContent(meta.id)).toBe('');

    await vi.advanceTimersByTimeAsync(1);
    await waitFor(async () => (await storage.getRecoveryDraft(meta.id)) !== null, '800ms draft persisted');
    const draft = await storage.getRecoveryDraft(meta.id);
    expect(draft).toMatchObject({ noteId: meta.id, content, revision, baseHash: meta.contentHash });
    expect(draft?.contentHash).toBe(await sha256Hex(content));
    expect(await storage.readNoteContent(meta.id)).toBe('');

    await vi.advanceTimersByTimeAsync(1699);
    expect(await storage.readNoteContent(meta.id)).toBe('');
    await vi.advanceTimersByTimeAsync(1);
    await waitFor(async () => (await coordinator.getStatus(meta.id)).stage === 'saved', 'saved at 2500ms');

    expect(await storage.readNoteContent(meta.id)).toBe(content);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(await storage.listPendingWrites()).toEqual([]);
    expect(await readMeta(meta.id)).toMatchObject({
      title: '初稿',
      committedRevision: revision,
      contentHash: await sha256Hex(content),
    });
    expect(coordinator.getStatus(meta.id)).toMatchObject({
      stage: 'saved',
      dirty: false,
      committedRevision: revision,
      error: null,
    });
  });

  it('caps continuous typing drafts at 3s and the formal save at 15s', async () => {
    const meta = await createBlankNote();
    let latest = '';
    let lastRevision = 0;
    const typeAt = (time: number) => {
      latest = '# 连写\n\n段落 ' + time;
      lastRevision = coordinator.notifyChange(meta.id, latest, meta.contentHash);
    };

    typeAt(0);
    for (let time = 500; time <= 2500; time += 500) {
      await vi.advanceTimersByTimeAsync(500);
      if (time === 2500) {
        // Draft max-wait fires at 3000ms below; the idle timer is reset each time.
        typeAt(time);
        break;
      }
      typeAt(time);
    }
    await vi.advanceTimersByTimeAsync(500); // now t=3000ms
    await waitFor(async () => (await storage.getRecoveryDraft(meta.id)) !== null, '3s max-wait draft');
    const draftAt3s = await storage.getRecoveryDraft(meta.id);
    expect(draftAt3s?.content).toBe(latest);
    expect(draftAt3s?.revision).toBe(lastRevision);
    expect(await storage.readNoteContent(meta.id)).toBe('');

    for (let time = 3000; time <= 14000; time += 500) {
      typeAt(time);
      await vi.advanceTimersByTimeAsync(500);
    }
    typeAt(14500);
    lastRevision = coordinator.getStatus(meta.id).revision;
    await vi.advanceTimersByTimeAsync(499); // t=14999ms
    expect(await storage.readNoteContent(meta.id)).toBe('');
    expect(coordinator.getStatus(meta.id).stage).toBe('dirty');

    await vi.advanceTimersByTimeAsync(1); // t=15000ms max-wait formal save
    await waitFor(async () => (await coordinator.getStatus(meta.id)).stage === 'saved', '15s max-wait save');
    expect(await storage.readNoteContent(meta.id)).toBe(latest);
    expect((await readMeta(meta.id)).committedRevision).toBe(lastRevision);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
  });

  it('pauses both pipelines during IME composition and resumes on composition end', async () => {
    const meta = await createBlankNote();
    coordinator.setComposing(meta.id, true);
    coordinator.notifyChange(meta.id, '# 组合输入\n\n正在输入拼音', meta.contentHash);
    await vi.advanceTimersByTimeAsync(20000);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(await storage.readNoteContent(meta.id)).toBe('');
    expect(coordinator.getStatus(meta.id)).toMatchObject({ stage: 'dirty', dirty: true });

    coordinator.setComposing(meta.id, false);
    await vi.advanceTimersByTimeAsync(800);
    await waitFor(async () => (await storage.getRecoveryDraft(meta.id)) !== null, 'draft after composition');
    expect((await storage.getRecoveryDraft(meta.id))?.content).toBe('# 组合输入\n\n正在输入拼音');
    await vi.advanceTimersByTimeAsync(1700);
    await waitFor(async () => (await coordinator.getStatus(meta.id)).stage === 'saved', 'save after composition');
    expect(await storage.readNoteContent(meta.id)).toBe('# 组合输入\n\n正在输入拼音');
  });

  it('flushes immediately on boundary reasons and reports no-op saves honestly', async () => {
    const meta = await createBlankNote();
    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap');
    const noopRevision = coordinator.notifyChange(meta.id, '', meta.contentHash);
    expect(noopRevision).toBeGreaterThan(meta.committedRevision);
    const noop = await coordinator.flush(meta.id, 'manual');
    expect(noop).toMatchObject({ skippedNoop: true, snapshotCreated: false, committedRevision: meta.committedRevision });
    expect(writeSpy).not.toHaveBeenCalled();
    expect(await storage.listPendingWrites()).toEqual([]);

    const content = '# 切换前保存\n\n不能丢失这一段。';
    coordinator.notifyChange(meta.id, content, meta.contentHash);
    const result = await coordinator.flush(meta.id, 'switch');
    expect(result.skippedNoop).toBe(false);
    expect(result.committedRevision).toBeGreaterThan(meta.committedRevision);
    expect(await storage.readNoteContent(meta.id)).toBe(content);
    expect(coordinator.getStatus(meta.id)).toMatchObject({ stage: 'saved', dirty: false });

    const content2 = '# 后台保存\n\n另一个版本。';
    coordinator.notifyChange(meta.id, content2, meta.contentHash);
    const settled = await coordinator.flushAll('background');
    expect(settled).toHaveLength(1);
    expect(settled[0].status).toBe('fulfilled');
    expect(await storage.readNoteContent(meta.id)).toBe(content2);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
  });
});

describe('SaveCoordinator serial commit and in-flight edits', () => {
  it('keeps revision 13 draft, dirty state and commits 13 after revision 12 was written', async () => {
    const meta = await createBlankNote();
    const originalWrite = storage.writeTempAndSwap.bind(storage);
    const gates: Array<() => void> = [];
    const waiters: Array<Promise<void>> = [];
    for (let i = 0; i < 2; i++) {
      waiters.push(new Promise<void>((resolve) => gates.push(resolve)));
    }
    let writeCount = 0;
    let secondStarted = false;
    vi.spyOn(storage, 'writeTempAndSwap').mockImplementation(async (noteId, filePath, content, expectedHash) => {
      writeCount += 1;
      if (writeCount === 1) await waiters[0];
      if (writeCount === 2) {
        secondStarted = true;
        await waiters[1];
      }
      return originalWrite(noteId, filePath, content, expectedHash);
    });

    const content12 = '# 第十二版\n\n写盘中的版本。';
    const content13 = '# 第十三版\n\n写盘期间继续输入的新内容。';
    const rev12 = coordinator.notifyChange(meta.id, content12, meta.contentHash);
    await vi.advanceTimersByTimeAsync(800);
    await waitFor(async () => (await storage.getRecoveryDraft(meta.id))?.content === content12, 'draft 12 persisted');
    await vi.advanceTimersByTimeAsync(1700);
    await waitFor(() => writeCount === 1, 'first write started');
    expect(coordinator.getStatus(meta.id)).toMatchObject({ stage: 'saving', dirty: true });

    // Revision 13 arrives while revision 12 is still waiting for disk I/O.
    const rev13 = coordinator.notifyChange(meta.id, content13, meta.contentHash);
    expect(rev13).toBeGreaterThan(rev12);
    await vi.advanceTimersByTimeAsync(800);
    await waitFor(async () => (await storage.getRecoveryDraft(meta.id))?.content === content13, 'draft 13 persisted');
    const draft13 = await storage.getRecoveryDraft(meta.id);
    expect(draft13).toMatchObject({ content: content13, revision: rev13 });
    expect(coordinator.getLiveSnapshot(meta.id)).toEqual({ content: content13, revision: rev13 });

    // Let revision 12 finish its file swap and index transaction. Revision 13's
    // write then starts and is held so we can inspect the intermediate state.
    gates[0]();
    await waitFor(() => secondStarted, 'second write started');
    const midMeta = await readMeta(meta.id);
    expect(midMeta.committedRevision).toBe(rev12);
    expect(midMeta.contentHash).toBe(await sha256Hex(content12));
    expect(await storage.readNoteContent(meta.id)).toBe(content12);
    expect(await storage.getRecoveryDraft(meta.id)).toMatchObject({ content: content13, revision: rev13 });
    expect(coordinator.getStatus(meta.id)).toMatchObject({
      stage: 'saving',
      dirty: true,
      committedRevision: rev12,
      saving: true,
    });

    gates[1]();
    const finalResult = await coordinator.flush(meta.id, 'manual');
    expect(finalResult).toMatchObject({ committedRevision: rev13, contentHash: await sha256Hex(content13), skippedNoop: false });
    expect(writeCount).toBe(2);
    expect(await storage.readNoteContent(meta.id)).toBe(content13);
    expect(await readMeta(meta.id)).toMatchObject({ committedRevision: rev13, title: '第十三版' });
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(await storage.listPendingWrites()).toEqual([]);
    expect(coordinator.getStatus(meta.id)).toMatchObject({ stage: 'saved', dirty: false, error: null });
  });

  it('serializes external mutations and routes replace/tags/restore through revisions', async () => {
    const meta = await createBlankNote();
    const first = coordinator.applyExternalMutation(
      meta.id,
      async (current) => {
        await flushAsync(1);
        return current + 'A';
      },
      'replace',
    );
    const second = coordinator.applyExternalMutation(
      meta.id,
      async (current) => {
        await flushAsync(1);
        return current + 'B';
      },
      'tags',
    );
    const [r1, r2] = await Promise.all([first, second]);
    expect(r2.committedRevision).toBeGreaterThan(r1.committedRevision);
    expect(await storage.readNoteContent(meta.id)).toBe('AB');
    expect(coordinator.getLiveSnapshot(meta.id)).toEqual({ content: 'AB', revision: r2.committedRevision });

    const replaceResult = await coordinator.replaceContent(meta.id, '# 新正文\n\n正文 #标签');
    expect(replaceResult.skippedNoop).toBe(false);
    expect((await readMeta(meta.id)).title).toBe('新正文');
    expect(await db.note_tags.where('noteId').equals(meta.id).toArray()).toEqual([
      { id: meta.id + '::标签', noteId: meta.id, tag: '标签', source: 'inline' },
    ]);
  });
});

describe('SaveCoordinator fault injection and startup self-healing', () => {
  it('keeps a recoverable draft after disk write failure and succeeds on scheduled retry', async () => {
    const meta = await createBlankNote();
    const originalWrite = storage.writeTempAndSwap.bind(storage);
    let failures = 1;
    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap').mockImplementation(async (noteId, filePath, content, expectedHash) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('disk full');
      }
      return originalWrite(noteId, filePath, content, expectedHash);
    });
    const content = '# 写入失败后保留\n\n这段必须可恢复。';
    const revision = coordinator.notifyChange(meta.id, content, meta.contentHash);
    await vi.advanceTimersByTimeAsync(2500);
    await waitFor(async () => (await coordinator.getStatus(meta.id)).stage === 'error', 'save error state');

    expect(coordinator.getStatus(meta.id)).toMatchObject({
      stage: 'error',
      dirty: true,
      error: 'disk full',
      committedRevision: meta.committedRevision,
    });
    expect(coordinator.getStatus(meta.id).error).toContain('disk full');
    expect(await storage.readNoteContent(meta.id)).toBe('');
    expect(await storage.getRecoveryDraft(meta.id)).toMatchObject({ content, revision });
    expect((await storage.listPendingWrites())[0]).toMatchObject({ targetRevision: revision, targetHash: await sha256Hex(content) });
    expect(writeSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    await waitFor(async () => (await coordinator.getStatus(meta.id)).stage === 'saved', 'retry success');
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(await storage.readNoteContent(meta.id)).toBe(content);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(await storage.listPendingWrites()).toEqual([]);
    expect(await readMeta(meta.id)).toMatchObject({ committedRevision: revision, contentHash: await sha256Hex(content) });
    expect(coordinator.getStatus(meta.id)).toMatchObject({ dirty: false, error: null });
  });

  it('repairs the index after a crash between file swap and Dexie commit', async () => {
    const meta = await createBlankNote();
    vi.spyOn(storage, 'commitNoteIndexTx').mockRejectedValueOnce(new Error('index tx aborted'));
    const content = '# 文件已替换\n\n但索引事务中断。\n\n#恢复标签';
    const revision = coordinator.notifyChange(meta.id, content, meta.contentHash);
    await expect(coordinator.flush(meta.id, 'manual')).rejects.toThrow('index tx aborted');

    const hash = await sha256Hex(content);
    // The authoritative body is already complete on disk, while the index is old.
    expect(await storage.readNoteContent(meta.id)).toBe(content);
    expect((await readMeta(meta.id)).committedRevision).toBe(0);
    expect((await storage.listPendingWrites())[0]).toMatchObject({
      noteId: meta.id,
      targetRevision: revision,
      targetHash: hash,
      stage: 'file_swapped',
    });
    expect(await storage.getRecoveryDraft(meta.id)).toMatchObject({ content, revision });

    // Simulate a process kill: runtime timers/state vanish, Dexie rows remain.
    coordinator.dispose();
    const recovered = new InkstoneSaveCoordinator(storage, { retryBaseDelayMs: 1000, retryMaxDelayMs: 4000 });
    coordinator = recovered;
    const report = await recovered.recoverOnStartup();
    expect(report.items).toContainEqual({ noteId: meta.id, action: 'index_repaired' });
    expect(await storage.readNoteContent(meta.id)).toBe(content);
    expect(await readMeta(meta.id)).toMatchObject({
      title: '文件已替换',
      committedRevision: revision,
      contentHash: hash,
    });
    expect((await db.note_tags.where('noteId').equals(meta.id).toArray()).map((tag) => tag.tag)).toEqual(['恢复标签']);
    expect(await storage.listPendingWrites()).toEqual([]);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
  });

  it('undoing to the stale index hash after a failed index tx commits the real body and survives restart', async () => {
    const meta = await createBlankNote();
    const contentA = '# 版本 A\n\n撤销后应保留的正文。';
    const contentB = '# 版本 B\n\n索引事务失败时已落盘的正文。';
    const hashA = await sha256Hex(contentA);
    const hashB = await sha256Hex(contentB);

    // A is fully committed: both the body and the index describe A.
    coordinator.notifyChange(meta.id, contentA, meta.contentHash);
    const first = await coordinator.flush(meta.id, 'manual');
    expect(first.skippedNoop).toBe(false);
    expect(await readMeta(meta.id)).toMatchObject({ contentHash: hashA, committedRevision: first.committedRevision });

    // A -> B swaps the real body, then the index transaction fails.
    vi.spyOn(storage, 'commitNoteIndexTx').mockRejectedValueOnce(new Error('index tx aborted'));
    coordinator.notifyChange(meta.id, contentB, hashA);
    await expect(coordinator.flush(meta.id, 'manual')).rejects.toThrow('index tx aborted');

    // Reproduced inconsistency: body = B, index = A, pending row targets B.
    expect(await storage.readNoteContent(meta.id)).toBe(contentB);
    expect(await readMeta(meta.id)).toMatchObject({ contentHash: hashA, committedRevision: first.committedRevision });
    expect((await storage.listPendingWrites())[0]).toMatchObject({
      noteId: meta.id,
      targetHash: hashB,
      stage: 'file_swapped',
    });
    expect(await storage.getRecoveryDraft(meta.id)).toMatchObject({ content: contentB });

    // The user undoes B back to A and flushes immediately. A matches the stale
    // index hash, but the authoritative body is B with a pending row for B, so
    // this must never be reported or cleaned up as a no-op.
    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap');
    const undoRevision = coordinator.notifyChange(meta.id, contentA, hashA);
    const undo = await coordinator.flush(meta.id, 'manual');

    expect(undo).toMatchObject({ skippedNoop: false, contentHash: hashA, committedRevision: undoRevision });
    expect(writeSpy).toHaveBeenCalled();
    expect(await storage.readNoteContent(meta.id)).toBe(contentA);
    expect(await readMeta(meta.id)).toMatchObject({ contentHash: hashA, committedRevision: undoRevision });
    expect(await storage.listPendingWrites()).toEqual([]);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(coordinator.getStatus(meta.id)).toMatchObject({ stage: 'saved', dirty: false, error: null });

    // Simulate a real restart on the same WebStorage database: the durable
    // result must be A, with no pending row left to replay B.
    coordinator.dispose();
    const recovered = new InkstoneSaveCoordinator(storage, { retryBaseDelayMs: 1000, retryMaxDelayMs: 4000 });
    coordinator = recovered;
    const report = await recovered.recoverOnStartup();
    expect(report.items.filter((item) => item.noteId === meta.id)).toEqual([]);
    expect(await storage.readNoteContent(meta.id)).toBe(contentA);
    expect(await readMeta(meta.id)).toMatchObject({ title: '版本 A', contentHash: hashA, committedRevision: undoRevision });
    expect(await storage.listPendingWrites()).toEqual([]);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
  });
});

describe('SaveCoordinator startup recovery and conflict preservation', () => {
  it('auto-recovers a draft based on current disk, deduplicates identical drafts, and commits them', async () => {
    const meta = await createBlankNote();
    const draftContent = '# 崩溃前的草稿\n\n尚未正式落盘的新稿。';
    const rev = coordinator.notifyChange(meta.id, draftContent, meta.contentHash);
    await vi.advanceTimersByTimeAsync(800);
    await waitFor(async () => (await storage.getRecoveryDraft(meta.id))?.content === draftContent, 'draft before crash');
    // Kill before the 2.5s formal save can fire.
    coordinator.dispose();

    const same = await createBlankNote();
    const sameContent = '# 已经落盘的正文\n\n仅用于去重测试。';
    await coordinator.replaceContent(same.id, sameContent);
    const sameHash = await sha256Hex(sameContent);
    await storage.saveRecoveryDraft({
      noteId: same.id,
      content: sameContent,
      contentHash: sameHash,
      baseHash: 'stale-base-hash',
      revision: 9999999999999,
      updatedAt: Date.now(),
    });

    const next = new InkstoneSaveCoordinator(storage, { retryBaseDelayMs: 1000, retryMaxDelayMs: 4000 });
    coordinator = next;
    const report = await next.recoverOnStartup();
    expect(report.items).toEqual(
      expect.arrayContaining([
        { noteId: meta.id, action: 'draft_recovered' },
        { noteId: same.id, action: 'draft_deduplicated' },
      ]),
    );
    expect(await storage.readNoteContent(meta.id)).toBe(draftContent);
    expect(await readMeta(meta.id)).toMatchObject({ committedRevision: rev, title: '崩溃前的草稿' });
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(next.getStatus(meta.id)).toMatchObject({ stage: 'saved', dirty: false });

    expect(await storage.readNoteContent(same.id)).toBe(sameContent);
    expect(await storage.getRecoveryDraft(same.id)).toBeNull();
    expect(await storage.listPendingWrites()).toEqual([]);
    expect((await storage.listNotes({ includeTrashed: true })).length).toBe(2);
  });

  it('never overwrites on ambiguous conflict: keeps disk, draft and one idempotent copy note', async () => {
    const original = await storage.createNote('inbox', '# 磁盘版本\n\n这是已经落盘的正文。');
    const diskContent = await storage.readNoteContent(original.id);
    const draftContent = '# 草稿分支\n\n这是无法确认因果关系的另一份正文。';
    await storage.saveRecoveryDraft({
      noteId: original.id,
      content: draftContent,
      contentHash: await sha256Hex(draftContent),
      baseHash: 'f'.repeat(64),
      revision: 424242,
      updatedAt: Date.now(),
    });

    const next = new InkstoneSaveCoordinator(storage, { retryBaseDelayMs: 1000, retryMaxDelayMs: 4000 });
    coordinator = next;
    const report = await next.recoverOnStartup();
    expect(report.items).toContainEqual({ noteId: original.id, action: 'conflict_needs_user' });
    expect(await storage.readNoteContent(original.id)).toBe(diskContent);
    expect(await storage.getRecoveryDraft(original.id)).toMatchObject({ content: draftContent, baseHash: 'f'.repeat(64) });
    let notes = await storage.listNotes({ includeTrashed: true });
    expect(notes).toHaveLength(2);
    const copy = notes.find((note) => note.id !== original.id);
    expect(copy).toBeDefined();
    expect(await storage.readNoteContent(copy!.id)).toBe(draftContent);
    const conflict = next.getConflict(original.id);
    expect(conflict).toMatchObject({ noteId: original.id, copyNoteId: copy!.id });
    expect(conflict?.draft.content).toBe(draftContent);

    // Repeated startup checks reuse the durable conflict copy (no duplicate copies).
    const again = await next.recoverOnStartup();
    expect(again.items).toContainEqual({ noteId: original.id, action: 'conflict_needs_user' });
    notes = await storage.listNotes({ includeTrashed: true });
    expect(notes).toHaveLength(2);
    expect(next.getConflict(original.id)?.copyNoteId).toBe(copy!.id);

    // Choosing the disk version only dismisses the pending draft; copy remains.
    expect(await next.resolveConflict(original.id, 'disk')).toBeNull();
    expect(next.getConflict(original.id)).toBeNull();
    expect(await storage.getRecoveryDraft(original.id)).toBeNull();
    expect(await storage.readNoteContent(original.id)).toBe(diskContent);
    expect(await storage.readNoteContent(copy!.id)).toBe(draftContent);
  });
});

describe('SaveCoordinator snapshots and reversible rollback', () => {
  it('rotates at most 10 auto snapshots (2 min throttle) and creates pre-restore before rollback', async () => {
    const meta = await createBlankNote();
    const version = (n: number) => '# 版本 ' + n + '\n\n正文第 ' + n + ' 版。';
    let lastRevision = 0;
    for (let n = 1; n <= 12; n++) {
      lastRevision = coordinator.notifyChange(meta.id, version(n), meta.contentHash);
      await vi.advanceTimersByTimeAsync(2500);
      await waitFor(
        async () => (await coordinator.getStatus(meta.id)).stage === 'saved' && (await storage.readNoteContent(meta.id)) === version(n),
        'save version ' + n,
      );
      expect((await readMeta(meta.id)).committedRevision).toBe(lastRevision);
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    }

    let snapshots = await storage.listSnapshots(meta.id);
    let autos = snapshots.filter((snapshot) => snapshot.reason === 'auto').sort((a, b) => b.createdAt - a.createdAt);
    expect(autos).toHaveLength(10);
    expect(autos[0].content).toBe(version(11));
    expect(autos[autos.length - 1].content).toBe(version(2));
    expect(autos.some((snapshot) => snapshot.content === '')).toBe(false);
    expect(autos.some((snapshot) => snapshot.content === version(1))).toBe(false);

    // The 2-minute throttle suppresses extra auto snapshots for rapid saves.
    await coordinator.replaceContent(meta.id, '# 快速保存\n\n两分钟内再次改写。');
    autos = (await storage.listSnapshots(meta.id)).filter((snapshot) => snapshot.reason === 'auto');
    expect(autos).toHaveLength(10);

    const target = autos.find((snapshot) => snapshot.content === version(5));
    expect(target).toBeDefined();
    const currentBeforeRollback = await storage.readNoteContent(meta.id);
    const rollback = await coordinator.rollbackToSnapshot(meta.id, target!.id);
    expect(rollback.skippedNoop).toBe(false);
    expect(rollback.contentHash).toBe(await sha256Hex(version(5)));
    expect(rollback.committedRevision).toBeGreaterThan(lastRevision);
    expect(await storage.readNoteContent(meta.id)).toBe(version(5));
    expect((await readMeta(meta.id)).title).toBe('版本 5');

    snapshots = await storage.listSnapshots(meta.id);
    const preRestore = snapshots.find((snapshot) => snapshot.reason === 'pre-restore' && snapshot.content === currentBeforeRollback);
    expect(preRestore).toBeDefined();
    autos = snapshots.filter((snapshot) => snapshot.reason === 'auto');
    expect(autos).toHaveLength(10);

    // Rollback is reversible: the pre-restore snapshot brings the previous body back.
    const undo = await coordinator.rollbackToSnapshot(meta.id, preRestore!.id);
    expect(undo.skippedNoop).toBe(false);
    expect(undo.committedRevision).toBeGreaterThan(rollback.committedRevision);
    expect(await storage.readNoteContent(meta.id)).toBe(currentBeforeRollback);
    snapshots = await storage.listSnapshots(meta.id);
    expect(snapshots.some((snapshot) => snapshot.reason === 'pre-restore' && snapshot.content === version(5))).toBe(true);
    expect(snapshots.filter((snapshot) => snapshot.reason === 'auto')).toHaveLength(10);
  });
});

describe('SaveCoordinator pre-commit recovery barrier and unreadable bodies', () => {
  it('writes the exact recovery draft before any formal disk write even without an 800ms timer, and keeps it when the first write fails immediately', async () => {
    const meta = await createBlankNote();
    const content = '# 立即保存\n\n没有等待 800ms 草稿，也必须可恢复。';
    const baseHash = meta.contentHash;
    const originalWrite = storage.writeTempAndSwap.bind(storage);
    const observed: { draft: RecoveryDraft | null } = { draft: null };
    let failWrites = true;
    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap').mockImplementation(async (noteId, filePath, targetContent, expectedHash) => {
      // Read the durable draft from inside the very first disk write attempt.
      observed.draft = await storage.getRecoveryDraft(meta.id);
      if (failWrites) throw new Error('disk write failed immediately');
      return originalWrite(noteId, filePath, targetContent, expectedHash);
    });
    const draftSpy = vi.spyOn(storage, 'saveRecoveryDraft');
    const pendingSpy = vi.spyOn(storage, 'putPendingWrite');

    const revision = coordinator.notifyChange(meta.id, content, baseHash);
    // No timer has fired: the 800ms draft pipeline has not run yet.
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    await expect(coordinator.flush(meta.id, 'manual')).rejects.toThrow('disk write failed immediately');

    expect(observed.draft).toMatchObject({ noteId: meta.id, content, revision, baseHash });
    expect(observed.draft?.contentHash).toBe(await sha256Hex(content));
    expect(await storage.getRecoveryDraft(meta.id)).toMatchObject({ content, revision, baseHash });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    // Barrier ordering: recovery draft -> pending_writes -> writeTempAndSwap.
    expect(draftSpy.mock.invocationCallOrder[0]).toBeLessThan(pendingSpy.mock.invocationCallOrder[0]);
    expect(draftSpy.mock.invocationCallOrder[0]).toBeLessThan(writeSpy.mock.invocationCallOrder[0]);
    expect(coordinator.getStatus(meta.id)).toMatchObject({ stage: 'error', dirty: true, unreadable: false });
    expect(await storage.readNoteContent(meta.id)).toBe('');

    // Simulated process kill before any retry / 800ms timer: the draft alone is enough.
    failWrites = false;
    coordinator.dispose();
    const recovered = new InkstoneSaveCoordinator(storage, { retryBaseDelayMs: 1000, retryMaxDelayMs: 4000 });
    coordinator = recovered;
    const report = await recovered.recoverOnStartup();
    expect(report.items).toContainEqual({ noteId: meta.id, action: 'draft_recovered' });
    expect(await storage.readNoteContent(meta.id)).toBe(content);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(await storage.listPendingWrites()).toEqual([]);
    expect(writeSpy).toHaveBeenCalledTimes(2);
  });

  it('aborts before pending/disk writes when the recovery draft itself cannot be persisted, then retries successfully', async () => {
    const meta = await createBlankNote();
    const originalSave = storage.saveRecoveryDraft.bind(storage);
    let draftFailures = 1;
    vi.spyOn(storage, 'saveRecoveryDraft').mockImplementation(async (draft) => {
      if (draftFailures > 0) {
        draftFailures -= 1;
        throw new Error('draft storage unavailable');
      }
      return originalSave(draft);
    });
    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap');
    const pendingSpy = vi.spyOn(storage, 'putPendingWrite');
    const content = '# 草稿写不进去就不落盘\n\n防止不可恢复的覆盖。';
    const revision = coordinator.notifyChange(meta.id, content, meta.contentHash);

    await expect(coordinator.flush(meta.id, 'manual')).rejects.toThrow('draft storage unavailable');
    expect(writeSpy).not.toHaveBeenCalled();
    expect(pendingSpy).not.toHaveBeenCalled();
    expect(await storage.readNoteContent(meta.id)).toBe('');
    expect(await storage.listPendingWrites()).toEqual([]);
    expect(coordinator.getStatus(meta.id)).toMatchObject({ stage: 'error', dirty: true, error: 'draft storage unavailable' });
    // The failure path immediately retries only the recovery-draft write.
    expect(await storage.getRecoveryDraft(meta.id)).toMatchObject({ content, revision, baseHash: meta.contentHash });

    await vi.advanceTimersByTimeAsync(1000);
    await waitFor(async () => (await coordinator.getStatus(meta.id)).stage === 'saved', 'retry after draft failure');
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(await storage.readNoteContent(meta.id)).toBe(content);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
    expect(coordinator.getStatus(meta.id)).toMatchObject({ dirty: false, error: null });
  });

  it('propagates a body read failure and blocks auto-save, background flush, snapshot overwrite and rollback until reload', async () => {
    const originalContent = '# 磁盘正文\n\n绝不能被空白稿覆盖。';
    const meta = await storage.createNote('inbox', originalContent);
    const oldSnapshot = await storage.saveSnapshot(meta.id, '# 旧快照\n\n回滚目标。', 'manual');
    const originalRead = storage.readNoteContent.bind(storage);
    let readFailures = 1;
    vi.spyOn(storage, 'readNoteContent').mockImplementation(async (noteId) => {
      if (readFailures > 0) {
        readFailures -= 1;
        throw new Error('body read failed');
      }
      return originalRead(noteId);
    });

    await expect(coordinator.replaceContent(meta.id, '# 空白稿')).rejects.toThrow('body read failed');
    expect(coordinator.getStatus(meta.id)).toMatchObject({ unreadable: true, dirty: false, stage: 'error' });
    expect(coordinator.getStatus(meta.id).error).toContain('body read failed');
    expect(() => coordinator.notifyChange(meta.id, '# 空白稿', meta.contentHash)).toThrow(/unavailable/i);

    const writeSpy = vi.spyOn(storage, 'writeTempAndSwap');
    const snapshotSpy = vi.spyOn(storage, 'saveSnapshot');
    await expect(coordinator.flush(meta.id, 'manual')).rejects.toThrow(/unavailable/i);
    const settled = await coordinator.flushAll('background');
    expect(settled).toHaveLength(1);
    expect(settled[0].status).toBe('rejected');
    await expect(coordinator.createSnapshot(meta.id, 'manual')).rejects.toThrow(/unavailable/i);
    await expect(coordinator.rollbackToSnapshot(meta.id, oldSnapshot.id)).rejects.toThrow(/unavailable/i);

    await vi.advanceTimersByTimeAsync(20000);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(await originalRead(meta.id)).toBe(originalContent);
    expect(coordinator.getStatus(meta.id).unreadable).toBe(true);

    // A successful reload clears the block and restores normal persistence.
    const refreshed = await coordinator.refreshNoteMeta(meta.id);
    expect(refreshed?.id).toBe(meta.id);
    expect(coordinator.getStatus(meta.id)).toMatchObject({ unreadable: false, stage: 'idle', error: null, dirty: false });
    expect(coordinator.hasUnsettledWork()).toBe(false);
    const healthy = await coordinator.flushAll('background');
    expect(healthy).toEqual([]);
    const newContent = '# 恢复后继续写\n\n正常保存。';
    const rev = coordinator.notifyChange(meta.id, newContent, meta.contentHash);
    const result = await coordinator.flush(meta.id, 'manual');
    expect(result.committedRevision).toBe(rev);
    expect(await storage.readNoteContent(meta.id)).toBe(newContent);
  });

  it('keeps the cached body intact when a metadata refresh cannot read the new body', async () => {
    const content = '# 已加载\n\n缓存正文。';
    const meta = await storage.createNote('inbox', content);
    await coordinator.replaceContent(meta.id, content);
    expect(coordinator.getLiveSnapshot(meta.id)?.content).toBe(content);
    const originalRead = storage.readNoteContent.bind(storage);
    let readFailures = 1;
    vi.spyOn(storage, 'readNoteContent').mockImplementation(async (noteId) => {
      if (readFailures > 0) {
        readFailures -= 1;
        throw new Error('refresh read failed');
      }
      return originalRead(noteId);
    });

    await expect(coordinator.refreshNoteMeta(meta.id)).rejects.toThrow('refresh read failed');
    expect(coordinator.getStatus(meta.id)).toMatchObject({ unreadable: true, stage: 'error', dirty: false });
    expect(coordinator.getLiveSnapshot(meta.id)?.content).toBe(content);
    await expect(coordinator.flush(meta.id, 'manual')).rejects.toThrow(/unavailable/i);
    await expect(coordinator.createSnapshot(meta.id, 'manual')).rejects.toThrow(/unavailable/i);
    await expect(coordinator.rollbackToSnapshot(meta.id, 'missing-snapshot')).rejects.toThrow();

    await coordinator.refreshNoteMeta(meta.id);
    expect(coordinator.getStatus(meta.id)).toMatchObject({ unreadable: false, stage: 'idle', error: null });
    expect(coordinator.getLiveSnapshot(meta.id)?.content).toBe(content);
  });

  it('aborts the formal save when the previous body cannot be read for the auto snapshot, keeping the new text recoverable', async () => {
    coordinator.dispose();
    coordinator = new InkstoneSaveCoordinator(storage, {
      autoSnapshotIntervalMs: 0,
      retryBaseDelayMs: 1000,
      retryMaxDelayMs: 4000,
    });
    const meta = await createBlankNote();
    const first = '# 第一版\n\n要进入自动快照的正文。';
    await coordinator.replaceContent(meta.id, first);
    expect(await storage.readNoteContent(meta.id)).toBe(first);

    const second = '# 第二版\n\n旧正文读不到时不能直接覆盖。';
    const originalRead = storage.readNoteContent.bind(storage);
    let readFailures = 1;
    vi.spyOn(storage, 'readNoteContent').mockImplementation(async (noteId) => {
      if (readFailures > 0) {
        readFailures -= 1;
        throw new Error('previous body read failed');
      }
      return originalRead(noteId);
    });
    const revision = coordinator.notifyChange(meta.id, second, meta.contentHash);
    await expect(coordinator.flush(meta.id, 'manual')).rejects.toThrow('previous body read failed');
    expect(await storage.readNoteContent(meta.id)).toBe(first);
    expect(coordinator.getStatus(meta.id)).toMatchObject({ stage: 'error', dirty: true });
    expect(await storage.getRecoveryDraft(meta.id)).toMatchObject({ content: second, revision });

    await vi.advanceTimersByTimeAsync(1000);
    await waitFor(async () => (await coordinator.getStatus(meta.id)).stage === 'saved', 'retry after snapshot read failure');
    expect(await storage.readNoteContent(meta.id)).toBe(second);
    expect((await storage.listSnapshots(meta.id)).some((snapshot) => snapshot.content === first)).toBe(true);
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();
  });
});

describe('SaveCoordinator rollback race with live typing', () => {
  it('captures text typed while the pre-restore snapshot is being persisted and keeps it recoverable', async () => {
    const meta = await createBlankNote();
    const original = '# 第一版\n\n回滚目标。';
    const currentBeforeRollback = '# 第二版\n\n回滚前的磁盘正文。';
    await coordinator.replaceContent(meta.id, original);
    const target = await coordinator.createSnapshot(meta.id, 'manual');
    await coordinator.replaceContent(meta.id, currentBeforeRollback);
    const originalSave = storage.saveSnapshot!.bind(storage);
    const racingContent = '# 回滚时的新输入\n\n不能被回滚悄悄吃掉。';
    let inject = true;
    const saveSpy = vi.spyOn(storage, 'saveSnapshot').mockImplementation(async (noteId, content, reason) => {
      if (reason === 'pre-restore' && inject) {
        inject = false;
        // Simulates a keystroke landing while the pre-restore copy is in flight.
        coordinator.notifyChange(noteId, racingContent, meta.contentHash);
      }
      return originalSave(noteId, content, reason);
    });

    const result = await coordinator.rollbackToSnapshot(meta.id, target.id);
    expect(result.skippedNoop).toBe(false);
    expect(await storage.readNoteContent(meta.id)).toBe(original);
    const preRestores = saveSpy.mock.calls.filter((call) => call[2] === 'pre-restore');
    expect(preRestores).toHaveLength(2);
    expect(preRestores[0][1]).toBe(currentBeforeRollback);
    expect(preRestores[1][1]).toBe(racingContent);
    const snapshots = await storage.listSnapshots(meta.id);
    expect(snapshots.some((snapshot) => snapshot.reason === 'pre-restore')).toBe(true);
    expect(coordinator.getStatus(meta.id)).toMatchObject({ dirty: false, stage: 'saved' });
    expect(await storage.getRecoveryDraft(meta.id)).toBeNull();

    // The racing text is durable as a pre-restore snapshot and can be restored.
    const racingSnapshot = snapshots.find((snapshot) => snapshot.reason === 'pre-restore' && snapshot.content === racingContent);
    expect(racingSnapshot).toBeDefined();
    await coordinator.rollbackToSnapshot(meta.id, racingSnapshot!.id);
    expect(await storage.readNoteContent(meta.id)).toBe(racingContent);
  });
});
