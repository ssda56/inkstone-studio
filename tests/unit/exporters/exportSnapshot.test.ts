import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InkstoneSaveCoordinator } from '@/core/saveCoordinator';
import {
  lockNoteExportSnapshot,
  exportNoteMarkdown,
  exportMarkdownFromSnapshot,
  exportNoteAs,
} from '@/core/exporters';
import { createIsolatedWebStorage, createRealPng, toPngBlob } from './testHelpers';

describe('exportSnapshot & verbatim Markdown', () => {
  let ctx: ReturnType<typeof createIsolatedWebStorage>;
  let coordinator: InkstoneSaveCoordinator;

  beforeEach(() => {
    ctx = createIsolatedWebStorage();
    coordinator = new InkstoneSaveCoordinator(ctx.adapter);
  });

  afterEach(async () => {
    coordinator.dispose();
    await ctx.close();
  });

  it('locks live memory revision and asset bytes at click time, immune to continued typing', async () => {
    const png1 = createRealPng(4, 4, [200, 30, 40]);
    const png2 = createRealPng(6, 6, [10, 180, 90]);
    const meta = await ctx.adapter.createNote('inbox', '# 初始标题\n');
    const asset1 = await ctx.adapter.saveImageAsset(meta.id, toPngBlob(png1), 'png');
    const baseText = '---\ntags: [锁定]\n---\n# 第一版\n\n![图](../assets/' + asset1.fileName + ')\n';
    const hash0 = (await ctx.adapter.listNotes()).find((n) => n.id === meta.id)!.contentHash;
    coordinator.notifyChange(meta.id, baseText, hash0);
    await coordinator.flush(meta.id, 'manual');

    // Uncommitted in-memory edit (revision 2) that has NOT been flushed to disk.
    const liveText = baseText + '\n内存未落盘内容 v2\n';
    coordinator.notifyChange(meta.id, liveText, await sha256Of(await ctx.adapter.readNoteContent(meta.id)));
    const diskBeforeExport = await ctx.adapter.readNoteContent(meta.id);
    expect(diskBeforeExport).toBe(baseText);

    const snapshot = await lockNoteExportSnapshot(meta.id, {
      storageAdapter: ctx.adapter,
      coordinator,
      theme: 'jade',
    });
    expect(snapshot.content).toBe(liveText);
    expect(snapshot.fromLiveMemory).toBe(true);
    expect(snapshot.revision).toBe(coordinator.getLiveSnapshot(meta.id)!.revision);
    expect(snapshot.assets).toHaveLength(1);
    expect(snapshot.assets[0].dataUri.startsWith('data:image/png;base64,')).toBe(true);

    // User keeps typing AND replaces image content during a slow export.
    const asset2 = await ctx.adapter.saveImageAsset(meta.id, toPngBlob(png2), 'png');
    const laterText = liveText.replace(asset1.fileName, asset2.fileName) + '\n导出过程中新增的第 3 版\n';
    coordinator.notifyChange(meta.id, laterText, snapshot.contentHash);
    await coordinator.flush(meta.id, 'manual');

    expect(snapshot.content).toBe(liveText);
    expect(snapshot.content).not.toContain('导出过程中新增的第 3 版');
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.assets)).toBe(true);
    expect(snapshot.assets[0].contentHash).toBe(asset1.contentHash);
    expect(snapshot.assets[0].contentHash).not.toBe(asset2.contentHash);
  });

  it('preserves YAML frontmatter, comments, custom fields and CRLF byte-for-byte in .md export', async () => {
    const md = '---\r\nauthor: 苏轼 # 保留注释\r\ncustom: { a: 1 }\r\ntags: [词牌, 赤壁]\r\n---\r\n# 念奴娇\r\n\r\n大江东去，浪淘尽。**千古风流人物**。\r\n';
    const meta = await ctx.adapter.createNote('inbox', md);
    const artifact = await exportNoteMarkdown(meta.id, { storageAdapter: ctx.adapter, coordinator: null });
    expect(artifact.format).toBe('markdown');
    expect(artifact.data).toBe(md);
    expect(artifact.mimeType).toContain('text/markdown');
    expect(artifact.fileName.endsWith('.md')).toBe(true);

    const snap = await lockNoteExportSnapshot(meta.id, { storageAdapter: ctx.adapter, coordinator: null });
    const fromSnap = exportMarkdownFromSnapshot(snap);
    expect(fromSnap.data).toBe(md);
  });

  it('captures the clicked revision before the first metadata lookup yields', async () => {
    const meta = await ctx.adapter.createNote('inbox', '# 磁盘稿');
    const asset = await ctx.adapter.saveImageAsset(meta.id, toPngBlob(createRealPng()), 'png');
    const content = `# 点击时的标题\n\n![图](../assets/${asset.fileName})`;
    const revision = coordinator.notifyChange(meta.id, content, meta.contentHash);
    const options = { storageAdapter: ctx.adapter, coordinator };
    const onDisk = vi.spyOn(ctx.adapter, 'readNoteContent');
    const pending = lockNoteExportSnapshot(meta.id, options);
    const markdown = exportNoteAs(meta.id, 'markdown', options);
    coordinator.notifyChange(meta.id, '# 后续修改，已删图', meta.contentHash);
    const snapshot = await pending;
    expect(snapshot).toMatchObject({ revision, content, assets: [{ assetId: asset.id }] });
    expect(await markdown).toMatchObject({ format: 'markdown', revision, data: content, contentHash: snapshot.contentHash });
    expect(onDisk).not.toHaveBeenCalled();
  });
});

async function sha256Of(text: string): Promise<string> {
  const { sha256Hex } = await import('@/core/hash');
  return sha256Hex(text);
}
