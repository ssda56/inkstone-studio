import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { lockNoteExportSnapshot, exportDocxFromSnapshot, exportNoteDocx } from '@/core/exporters';
import { createIsolatedWebStorage, createRealPng, toPngBlob, uint8ToHex } from './testHelpers';

describe('exportDocx real OOXML with embedded local images', () => {
  let ctx: ReturnType<typeof createIsolatedWebStorage>;

  beforeEach(() => {
    ctx = createIsolatedWebStorage();
  });
  afterEach(async () => {
    await ctx.close();
  });

  it('produces a valid .docx ZIP containing real embedded PNG bytes and drawing relationships', async () => {
    const pngA = createRealPng(20, 10, [220, 40, 40]);
    const pngB = createRealPng(12, 12, [40, 40, 220]);
    const meta = await ctx.adapter.createNote('inbox', '# Word导出');
    const a1 = await ctx.adapter.saveImageAsset(meta.id, toPngBlob(pngA), 'png');
    const a2 = await ctx.adapter.saveImageAsset(meta.id, toPngBlob(pngB), 'png');
    const content = [
      '# Word 图文导出', '',
      '第一段包含 **粗体**、*斜体* 和 `code` 代码。', '',
      '![首图](../assets/' + a1.fileName + ')', '',
      '- 列表一', '- 列表二', '',
      '1. 有序一', '2. 有序二', '',
      '> 引用一句话：腹有诗书气自华。', '',
      '| 列A | 列B |', '| --- | --- |', '| 甲 | 乙 |', '',
      '![尾图](../assets/' + a2.fileName + ')', '',
      '```ts', 'const x: number = 42;', '```', '',
      '$E=mc^2$',
    ].join('\n');
    const snap = await lockNoteExportSnapshot(meta.id, {
      storageAdapter: ctx.adapter,
      coordinator: { getLiveSnapshot: () => ({ content, revision: 42 }) },
    });
    const artifact = await exportDocxFromSnapshot(snap);

    expect(artifact.format).toBe('docx');
    expect(artifact.fileName.endsWith('.docx')).toBe(true);
    expect(artifact.mimeType).toContain('officedocument.wordprocessingml.document');
    expect(artifact.revision).toBe(42);
    expect(artifact.data).toBeInstanceOf(Blob);

    const zip = await JSZip.loadAsync(artifact.data as Blob);
    expect(zip.file('[Content_Types].xml')).not.toBeNull();
    expect(zip.file('word/document.xml')).not.toBeNull();
    expect(zip.file('word/_rels/document.xml.rels')).not.toBeNull();

    const docXml = await zip.file('word/document.xml')!.async('string');
    const relsXml = await zip.file('word/_rels/document.xml.rels')!.async('string');
    expect(docXml).toContain('Word 图文导出');
    expect(docXml).toContain('粗体');
    expect(docXml).toContain('腹有诗书气自华');
    expect(docXml).toContain('const x: number = 42;');
    // Native Word drawing elements present (not plain-text placeholders).
    expect((docXml.match(/<w:drawing>/g) ?? []).length).toBe(2);
    expect(relsXml).toContain('/relationships/image');

    const mediaFiles = Object.keys(zip.files).filter((name) => name.startsWith('word/media/') && !zip.files[name].dir);
    expect(mediaFiles.length).toBeGreaterThanOrEqual(2);
    const embeddedHex: string[] = [];
    for (const mf of mediaFiles) {
      const bytes = await zip.file(mf)!.async('uint8array');
      embeddedHex.push(uint8ToHex(bytes));
    }
    expect(embeddedHex).toContain(uint8ToHex(pngA));
    expect(embeddedHex).toContain(uint8ToHex(pngB));
  });

  it('keeps missing image alt text and never embeds remote URLs', async () => {
    const content = '![缺失图片](../assets/missing-file.png)\n\n![外链](https://remote.example/x.png)';
    const meta = await ctx.adapter.createNote('inbox', content);
    const out = await exportNoteDocx(meta.id, { storageAdapter: ctx.adapter });
    const zip = await JSZip.loadAsync(out.data as Blob);
    const docXml = await zip.file('word/document.xml')!.async('string');
    expect(docXml).toContain('缺失图片');
    expect(docXml).not.toContain('remote.example');
    const mediaFiles = Object.keys(zip.files).filter((name) => name.startsWith('word/media/') && !zip.files[name].dir);
    expect(mediaFiles.length).toBe(0);
  });
});
