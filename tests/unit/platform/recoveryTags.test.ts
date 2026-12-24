import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InkstoneSaveCoordinator } from '@/core/saveCoordinator';
import { collectTagRecords } from '@/core/frontmatter';
import { sha256Hex } from '@/core/hash';
import { InkstoneDatabase } from '@/platform/db';
import { WebStorageAdapter } from '@/platform/storageWeb';
import type { StorageAdapter } from '@/platform/types';

const QUIET_TIMERS = {
  retryBaseDelayMs: 60_000,
  retryMaxDelayMs: 60_000,
  draftDebounceMs: 60_000,
  saveDebounceMs: 60_000,
};

let db: InkstoneDatabase;
let adapter: WebStorageAdapter;
const coordinators: InkstoneSaveCoordinator[] = [];

function makeCoordinator(target: StorageAdapter = adapter): InkstoneSaveCoordinator {
  const coordinator = new InkstoneSaveCoordinator(target, QUIET_TIMERS);
  coordinators.push(coordinator);
  return coordinator;
}

async function readTagSummary(noteId: string): Promise<Array<{ tag: string; source: string }>> {
  const rows = await db.note_tags.where('noteId').equals(noteId).toArray();
  return rows
    .map((row) => ({ tag: row.tag, source: row.source }))
    .sort((a, b) => a.tag.localeCompare(b.tag, 'zh-Hans-CN'));
}

function expectedTagSummary(noteId: string, markdown: string): Array<{ tag: string; source: string }> {
  return collectTagRecords(noteId, markdown)
    .map((row) => ({ tag: row.tag, source: row.source }))
    .sort((a, b) => a.tag.localeCompare(b.tag, 'zh-Hans-CN'));
}

async function expectRebuiltTags(noteId: string, markdown: string): Promise<void> {
  const rows = await db.note_tags.where('noteId').equals(noteId).toArray();
  expect(rows.every((row) => row.id === `${noteId}::${row.tag}` && row.noteId === noteId)).toBe(true);
  expect(new Set(rows.map((row) => row.tag)).size).toBe(rows.length);
  expect(await readTagSummary(noteId)).toEqual(expectedTagSummary(noteId, markdown));
}

/**
 * Drives a real SaveCoordinator save through file swap and aborts commitNoteIndexTx
 * exactly once, then disposes the coordinator to simulate process death before restart.
 */
async function crashAfterSwap(
  coordinator: InkstoneSaveCoordinator,
  storage: StorageAdapter,
  noteId: string,
  baseHash: string,
  targetContent: string,
): Promise<void> {
  const indexSpy = vi.spyOn(storage, 'commitNoteIndexTx').mockRejectedValueOnce(new Error('simulated index tx failure'));
  coordinator.notifyChange(noteId, targetContent, baseHash);
  await expect(coordinator.flush(noteId, 'manual')).rejects.toThrow('simulated index tx failure');
  indexSpy.mockRestore();

  // Authoritative body swapped, index still stale, pending write durable.
  expect(await adapter.readNoteContent(noteId)).toBe(targetContent);
  expect(await adapter.listPendingWrites()).toHaveLength(1);
  coordinator.dispose();
}

beforeEach(async () => {
  db = new InkstoneDatabase(`recovery_tags_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  await db.open();
  adapter = new WebStorageAdapter(db);
});

afterEach(async () => {
  for (const c of coordinators.splice(0)) c.dispose();
  vi.restoreAllMocks();
  db.close();
});

describe('startup index repair rebuilds dual-source tags from authoritative body', () => {
  it('原 #old → YAML yamlnew + 正文 #new：pending 换盘索引失败后重启完整重建，不残留 #old 且补齐 YAML', async () => {
    const initial = '---\ntags: [oldyaml]\n---\n# 原稿\n\n正文 #old\n';
    const note = await adapter.createNote('inbox', '# 原稿\n\n正文 #old\n');
    const firstCoordinator = makeCoordinator();
    await firstCoordinator.applyExternalMutation(note.id, () => initial, 'tags');
    // Ensure the stale index really contains YAML + inline from the pre-crash version.
    expect(await readTagSummary(note.id)).toEqual([
      { tag: 'old', source: 'inline' },
      { tag: 'oldyaml', source: 'yaml' },
    ]);
    const beforeMeta = (await db.notes.get(note.id))!;

    const target = '---\ntags: [yamlnew]\n---\n# 新稿\n\n正文 #new\n';
    await crashAfterSwap(firstCoordinator, adapter, note.id, beforeMeta.contentHash, target);
    // Crash left stale tags behind.
    expect((await readTagSummary(note.id)).map((t) => t.tag).sort()).toEqual(['old', 'oldyaml']);

    // Fresh adapter + fresh SaveCoordinator over the same IndexedDB = process restart.
    const restartedAdapter = new WebStorageAdapter(db);
    const restarted = makeCoordinator(restartedAdapter);
    const report = await restarted.recoverOnStartup();

    expect(report.items).toContainEqual({ noteId: note.id, action: 'index_repaired' });
    expect(await restartedAdapter.readNoteContent(note.id)).toBe(target);
    const meta = (await db.notes.get(note.id))!;
    expect(meta.contentHash).toBe(await sha256Hex(target));
    expect(meta.committedRevision).toBeGreaterThan(beforeMeta.committedRevision);
    expect(await restartedAdapter.listPendingWrites()).toEqual([]);
    expect(await restartedAdapter.getRecoveryDraft(note.id)).toBeNull();
    await expectRebuiltTags(note.id, target);
    expect(await readTagSummary(note.id)).toEqual([
      { tag: 'new', source: 'inline' },
      { tag: 'yamlnew', source: 'yaml' },
    ]);
  });

  it('source 精确区分 yaml / inline / both，并与 collectTagRecords 完全一致', async () => {
    const note = await adapter.createNote('inbox', '初始 #stale');
    const coordinator = makeCoordinator();
    const target = [
      '---',
      'title: 双源测试',
      'tags:',
      '  - 研究',
      '  - Shared',
      '  - 仅yaml',
      '---',
      '# 双源测试',
      '',
      '正文提到 #研究 与 #shared 以及 #纯行内。',
      '`#代码内不算`',
      '```',
      '#围栏内也不算',
      '```',
      '',
    ].join('\n');
    await crashAfterSwap(coordinator, adapter, note.id, note.contentHash, target);

    const report = await makeCoordinator(new WebStorageAdapter(db)).recoverOnStartup();
    expect(report.items).toContainEqual({ noteId: note.id, action: 'index_repaired' });
    await expectRebuiltTags(note.id, target);
    expect(await readTagSummary(note.id)).toEqual(expectedTagSummary(note.id, target));
    const byTag = new Map((await readTagSummary(note.id)).map((r) => [r.tag, r.source]));
    expect(byTag.get('研究')).toBe('both');
    expect(byTag.get('shared')).toBe('both');
    expect(byTag.get('仅yaml')).toBe('yaml');
    expect(byTag.get('纯行内')).toBe('inline');
    expect(byTag.has('stale')).toBe(false);
    expect(byTag.has('代码内不算')).toBe(false);
    expect(byTag.has('围栏内也不算')).toBe(false);
  });

  it('删除标签后换盘索引失败：YAML 清空与行内删除都不残留，且不影响其他文稿的 note_tags', async () => {
    const initial = '---\ntags: [keepyaml]\n---\n# 标题\n\n正文 #drop #keepinline\n';
    const otherContent = '# 另一篇\n\n#别人别动\n';
    const note = await adapter.createNote('inbox', '正文 #old\n');
    const other = await adapter.createNote('inbox', otherContent);
    const coordinator = makeCoordinator();
    await coordinator.applyExternalMutation(note.id, () => initial, 'tags');
    await coordinator.applyExternalMutation(other.id, () => otherContent, 'replace');
    expect((await readTagSummary(note.id)).map((t) => t.tag)).toContain('drop');
    const otherTagsBefore = await readTagSummary(other.id);

    const targetNoTags = '---\ntags: []\n---\n# 标题\n\n正文删掉了标签。\n';
    const metaBefore = (await db.notes.get(note.id))!;
    await crashAfterSwap(coordinator, adapter, note.id, metaBefore.contentHash, targetNoTags);
    await makeCoordinator(new WebStorageAdapter(db)).recoverOnStartup();

    expect(await db.note_tags.where('noteId').equals(note.id).toArray()).toEqual([]);
    expect(await readTagSummary(other.id)).toEqual(otherTagsBefore);
  });

  it('同一标签来源双向迁移：both → 仅 yaml → 仅 inline，重启后 source 不滞留旧值', async () => {
    const bothContent = '---\ntags: [同源]\n---\n# 同源\n\n#同源\n';
    const note = await adapter.createNote('inbox', '');
    const c0 = makeCoordinator();
    await c0.applyExternalMutation(note.id, () => bothContent, 'tags');
    expect(await readTagSummary(note.id)).toEqual([{ tag: '同源', source: 'both' }]);
    c0.dispose();

    const yamlOnly = '---\ntags: [同源]\n---\n# 同源\n\n正文只留 YAML。\n';
    const adapter1 = new WebStorageAdapter(db);
    const c1 = makeCoordinator(adapter1);
    const m1 = (await db.notes.get(note.id))!;
    await crashAfterSwap(c1, adapter1, note.id, m1.contentHash, yamlOnly);
    await makeCoordinator(new WebStorageAdapter(db)).recoverOnStartup();
    expect(await readTagSummary(note.id)).toEqual([{ tag: '同源', source: 'yaml' }]);

    const inlineOnly = '# 同源\n\n正文只留 #同源。\n';
    const adapter2 = new WebStorageAdapter(db);
    const c2 = makeCoordinator(adapter2);
    const m2 = (await db.notes.get(note.id))!;
    await crashAfterSwap(c2, adapter2, note.id, m2.contentHash, inlineOnly);
    await makeCoordinator(new WebStorageAdapter(db)).recoverOnStartup();
    expect(await readTagSummary(note.id)).toEqual([{ tag: '同源', source: 'inline' }]);
  });

  it('SaveCoordinator 回退恢复路径（适配器无 runStorageRecoveryCheck）同样完整重建标签', async () => {
    const initial = '正文 #old';
    const note = await adapter.createNote('inbox', initial);
    const c1 = makeCoordinator();
    await c1.applyExternalMutation(note.id, () => initial, 'tags');
    const target = '---\ntags: [yamlnew]\n---\n正文 #new\n';
    const metaBefore = (await db.notes.get(note.id))!;
    await crashAfterSwap(c1, adapter, note.id, metaBefore.contentHash, target);

    // Expose only StorageAdapter primitives so recoverWithAdapterPrimitives runs.
    const inner: StorageAdapter = new WebStorageAdapter(db);
    const bare = new Proxy(inner, {
      get(targetObj, prop, receiver) {
        if (prop === 'runStorageRecoveryCheck') return undefined;
        const value = Reflect.get(targetObj, prop, targetObj);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(targetObj) : (value ?? receiver);
      },
    }) as StorageAdapter;

    const fallbackCoordinator = makeCoordinator(bare);
    const report = await fallbackCoordinator.recoverOnStartup();
    expect(report.items).toContainEqual({ noteId: note.id, action: 'index_repaired' });
    await expectRebuiltTags(note.id, target);
    expect(await readTagSummary(note.id)).toEqual([
      { tag: 'new', source: 'inline' },
      { tag: 'yamlnew', source: 'yaml' },
    ]);
  });
});
