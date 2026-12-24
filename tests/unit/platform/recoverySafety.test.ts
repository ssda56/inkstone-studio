import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '@/core/hash';
import { InkstoneDatabase } from '@/platform/db';
import {
  runStartupRecoveryForAdapter,
  type RecoveryStorageHooks,
} from '@/platform/storageShared';
import { WebStorageAdapter } from '@/platform/storageWeb';
import type { NoteMeta, PendingWriteRecord } from '@/platform/types';

const ORIGINAL = '---\ntags: [旧yaml]\n---\n# 原稿\n\n正文 #旧行内\n';
const TARGET = '# 已写好的新稿\n\n临时文件中待回收的正文 #新标签\n';

let db: InkstoneDatabase;
let adapter: WebStorageAdapter;


async function seedPrepared(note: NoteMeta, tempPath: string, targetContent = TARGET): Promise<PendingWriteRecord> {
  const record: PendingWriteRecord = {
    noteId: note.id,
    targetRevision: note.committedRevision + 1,
    targetHash: await sha256Hex(targetContent),
    baseHash: note.contentHash,
    tempPath,
    stage: 'prepared',
    startedAt: Date.now(),
  };
  await adapter.putPendingWrite(record);
  return record;
}

async function readTags(noteId: string) {
  return db.note_tags.where('noteId').equals(noteId).toArray();
}

async function seedDualSourceTags(noteId: string) {
  await db.note_tags.where('noteId').equals(noteId).delete();
  await db.note_tags.bulkPut([
    { id: `${noteId}::旧yaml`, noteId, tag: '旧yaml', source: 'yaml' },
    { id: `${noteId}::旧行内`, noteId, tag: '旧行内', source: 'inline' },
  ]);
}

beforeEach(async () => {
  db = new InkstoneDatabase(`recovery_safety_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  await db.open();
  adapter = new WebStorageAdapter(db);
});

afterEach(() => {
  db.close();
});

describe('startup recovery safety for prepared temp reads', () => {
  it('prepared 瞬时读异常：保留 pending 与 temp、报告可读错误，下一次启动仍登记并成功回收', async () => {
    const note = await adapter.createNote('inbox', ORIGINAL);
    await seedDualSourceTags(note.id);
    const tagsBefore = await readTags(note.id);
    const tempPath = `${note.filePath}.tmp-prepared-eio`;
    const record = await seedPrepared(note, tempPath);
    const temps = new Map([[tempPath, TARGET]]);
    const cleaned: string[] = [];
    let failRead = true;
    let reads = 0;
    const hooks: RecoveryStorageHooks = {
      readDiskContent: async (noteId) => (await db.note_contents.get(noteId))?.content ?? null,
      readTempContent: async (path) => {
        reads += 1;
        await Promise.resolve();
        if (failRead) throw new Error('EIO: transient temp read failure');
        return temps.get(path) ?? { status: 'missing' };
      },
      cleanupTempFile: async (path) => {
        cleaned.push(path);
        temps.delete(path);
      },
      listLeftoverTempPaths: async () => Array.from(temps.keys()),
      writeContentForIndexRepair: async () => undefined,
      createConflictCopy: async () => {
        throw new Error('unexpected conflict copy');
      },
    };

    const first = await runStartupRecoveryForAdapter(db, hooks);
    expect(reads).toBe(1);
    expect(first.readErrors).toEqual([
      { noteId: note.id, tempPath, stage: 'prepared', message: 'EIO: transient temp read failure' },
    ]);
    expect(first.items.filter((item) => item.noteId === note.id)).toEqual([]);
    expect(await adapter.listPendingWrites()).toEqual([record]);
    expect(temps.get(tempPath)).toBe(TARGET);
    expect(cleaned).toEqual([]);
    expect(await adapter.readNoteContent(note.id)).toBe(ORIGINAL);
    expect(await readTags(note.id)).toEqual(tagsBefore);
    expect(await adapter.getRecoveryDraft(note.id)).toBeNull();

    // 第二次启动：读取恢复，pending 仍登记，因此 temp 被核验并回收到 recovery_drafts。
    failRead = false;
    const second = await runStartupRecoveryForAdapter(db, hooks);
    expect(second.readErrors).toEqual([]);
    expect(second.items).toContainEqual({ noteId: note.id, action: 'draft_recovered' });
    expect(await adapter.listPendingWrites()).toEqual([]);
    expect(temps.has(tempPath)).toBe(false);
    expect(cleaned).toEqual([tempPath]);
    expect(await adapter.getRecoveryDraft(note.id)).toMatchObject({
      content: TARGET,
      contentHash: record.targetHash,
      baseHash: note.contentHash,
      revision: record.targetRevision,
    });
    // 未确认磁盘更新前不覆盖原稿；双源标签索引保持原样。
    expect(await adapter.readNoteContent(note.id)).toBe(ORIGINAL);
    expect(await readTags(note.id)).toEqual(tagsBefore);
  });

  it('native 适配器把瞬时异常折叠成 null 时同样按未知失败保护，不当作确认缺失', async () => {
    const note = await adapter.createNote('inbox', ORIGINAL);
    await seedDualSourceTags(note.id);
    const tagsBefore = await readTags(note.id);
    const tempPath = `${note.filePath}.tmp-prepared-null`;
    const record = await seedPrepared(note, tempPath);
    const temps = new Map([[tempPath, TARGET]]);
    const cleaned: string[] = [];
    let returnNull = true;
    const hooks: RecoveryStorageHooks = {
      readDiskContent: async (noteId) => (await db.note_contents.get(noteId))?.content ?? null,
      readTempContent: async () => (returnNull ? null : temps.get(tempPath) ?? { status: 'missing' }),
      cleanupTempFile: async (path) => {
        cleaned.push(path);
        temps.delete(path);
      },
      listLeftoverTempPaths: async () => Array.from(temps.keys()),
      writeContentForIndexRepair: async () => undefined,
      createConflictCopy: async () => {
        throw new Error('unexpected conflict copy');
      },
    };

    const first = await runStartupRecoveryForAdapter(db, hooks);
    expect(first.readErrors).toEqual([
      { noteId: note.id, tempPath, stage: 'prepared', message: 'Temp content read returned no data (not confirmed missing)' },
    ]);
    expect(await adapter.listPendingWrites()).toEqual([record]);
    expect(temps.get(tempPath)).toBe(TARGET);
    expect(cleaned).toEqual([]);
    expect(await adapter.readNoteContent(note.id)).toBe(ORIGINAL);
    expect(await readTags(note.id)).toEqual(tagsBefore);

    returnNull = false;
    const second = await runStartupRecoveryForAdapter(db, hooks);
    expect(second.readErrors).toEqual([]);
    expect(second.items).toContainEqual({ noteId: note.id, action: 'draft_recovered' });
    expect(await adapter.listPendingWrites()).toEqual([]);
    expect(temps.has(tempPath)).toBe(false);
    expect((await adapter.getRecoveryDraft(note.id))?.content).toBe(TARGET);
    expect(await adapter.readNoteContent(note.id)).toBe(ORIGINAL);
    expect(await readTags(note.id)).toEqual(tagsBefore);
  });

  it('确认损坏的 prepared temp：清理坏 temp 与 pending，不改原稿、不误报读取错误', async () => {
    const note = await adapter.createNote('inbox', ORIGINAL);
    await seedDualSourceTags(note.id);
    const tagsBefore = await readTags(note.id);
    const tempPath = `${note.filePath}.tmp-prepared-corrupt`;
    await seedPrepared(note, tempPath);
    const temps = new Map([[tempPath, 'corrupted bytes']]);
    const cleaned: string[] = [];
    const hooks: RecoveryStorageHooks = {
      readDiskContent: async (noteId) => (await db.note_contents.get(noteId))?.content ?? null,
      readTempContent: async (path) => temps.get(path) ?? { status: 'missing' },
      cleanupTempFile: async (path) => {
        cleaned.push(path);
        temps.delete(path);
      },
      listLeftoverTempPaths: async () => Array.from(temps.keys()),
      writeContentForIndexRepair: async () => undefined,
      createConflictCopy: async () => {
        throw new Error('unexpected conflict copy');
      },
    };

    const report = await runStartupRecoveryForAdapter(db, hooks);
    expect(report.readErrors).toEqual([]);
    expect(report.items).toEqual([]);
    expect(await adapter.listPendingWrites()).toEqual([]);
    expect(temps.has(tempPath)).toBe(false);
    expect(cleaned).toEqual([tempPath]);
    expect(await adapter.getRecoveryDraft(note.id)).toBeNull();
    expect(await adapter.readNoteContent(note.id)).toBe(ORIGINAL);
    expect(await readTags(note.id)).toEqual(tagsBefore);
  });

  it('确认不存在的 prepared temp：清理过期 pending，不改原稿、不误报读取错误', async () => {
    const note = await adapter.createNote('inbox', ORIGINAL);
    await seedDualSourceTags(note.id);
    const tagsBefore = await readTags(note.id);
    const tempPath = `${note.filePath}.tmp-prepared-missing`;
    await seedPrepared(note, tempPath);
    const cleaned: string[] = [];
    const hooks: RecoveryStorageHooks = {
      readDiskContent: async (noteId) => (await db.note_contents.get(noteId))?.content ?? null,
      readTempContent: async () => ({ status: 'missing' }),
      cleanupTempFile: async (path) => {
        cleaned.push(path);
      },
      listLeftoverTempPaths: async () => [],
      writeContentForIndexRepair: async () => undefined,
      createConflictCopy: async () => {
        throw new Error('unexpected conflict copy');
      },
    };

    const report = await runStartupRecoveryForAdapter(db, hooks);
    expect(report.readErrors).toEqual([]);
    expect(report.items).toEqual([]);
    expect(cleaned).toEqual([]);
    expect(await adapter.listPendingWrites()).toEqual([]);
    expect(await adapter.getRecoveryDraft(note.id)).toBeNull();
    expect(await adapter.readNoteContent(note.id)).toBe(ORIGINAL);
    expect(await readTags(note.id)).toEqual(tagsBefore);
  });
});
