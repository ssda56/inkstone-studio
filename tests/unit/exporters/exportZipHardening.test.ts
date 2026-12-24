import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { sha256Hex } from '@/core/hash';
import { blobToUint8Array } from '@/platform/storageShared';
import {
  exportZipBackup,
  importZipBackup,
  preflightZipBackup,
  ExportError,
  type ZipImportStage,
} from '@/core/exporters';
import {
  createIsolatedWebStorage,
  createRealPng,
  snapshotVaultState,
  toPngBlob,
} from './testHelpers';

/** Patches only the central-directory uncompressed size, leaving the real stream intact. */
function forgeCentralUncompressedSize(bytes: Uint8Array, entryPath: string, forgedSize: number): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let offset = bytes.byteLength - 22; offset >= Math.max(0, bytes.byteLength - 65_557); offset--) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error('EOCD not found');
  const totalEntries = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder('utf-8');
  let position = centralOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (view.getUint32(position, true) !== 0x02014b50) throw new Error('Central directory entry not found');
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    const nameStart = position + 46;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLength));
    if (name === entryPath) {
      view.setUint32(position + 24, forgedSize, true);
      return bytes;
    }
    position = nameStart + nameLength + extraLength + commentLength;
  }
  throw new Error('ZIP entry not found: ' + entryPath);
}

describe('exportZip hardening regressions', () => {
  let ctx: ReturnType<typeof createIsolatedWebStorage>;

  beforeEach(() => {
    ctx = createIsolatedWebStorage();
  });
  afterEach(async () => {
    await ctx.close();
  });

  it('rejects a forged 4 MiB header over a real 16 MiB stream without buffering the full payload', async () => {
    await ctx.adapter.createNote('inbox', '# 伪造头测试\n\n' + 'A'.repeat(16 * 1024 * 1024));
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });
    const note = backup.manifest.notes[0];
    expect(note.sizeBytes).toBeGreaterThan(16 * 1024 * 1024);

    const archiveBytes = await blobToUint8Array(backup.blob);
    const forged = forgeCentralUncompressedSize(archiveBytes, note.filePath, 4 * 1024 * 1024);

    // The forged header passes the advisory metadata checks. The real entry is
    // over both 8 MiB budgets, so the stream reader must pause and reject early.
    await expect(preflightZipBackup(forged, {
      limits: {
        maxEntryUncompressedBytes: 8 * 1024 * 1024,
        maxTotalUncompressedBytes: 8 * 1024 * 1024,
      },
    })).rejects.toMatchObject({ code: 'ZIP_TOO_LARGE' });
  }, 30_000);

  it('isolates onProgress exceptions during staging, commit notification and rollback', async () => {
    const nb = await ctx.adapter.createNotebook('通知回滚本');
    const asset = await ctx.adapter.saveImageAsset('seed', toPngBlob(createRealPng()), 'png');
    await ctx.adapter.createNote(nb.id, '# 通知测试一\n\n![图](../assets/' + asset.fileName + ')');
    await ctx.adapter.createNote(nb.id, '# 通知测试二\n\n正文');
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });

    const target = createIsolatedWebStorage();
    const stages: ZipImportStage[] = [];
    try {
      const result = await importZipBackup(backup.blob, {
        storageAdapter: target.adapter,
        onProgress: (stage) => {
          stages.push(stage);
          throw new Error('progress observer failed at ' + stage);
        },
      });
      expect(result.importedNotes).toBe(2);
      expect(stages).toEqual(['preflight', 'staging', 'assets', 'notebooks', 'notes', 'commit', 'done']);
      const importedNotes = await target.adapter.listNotes({ includeTrashed: true });
      expect(importedNotes).toHaveLength(2);
      expect(importedNotes.some((note) => note.title.includes('通知测试一'))).toBe(true);
      expect(await target.adapter.listAssets!()).toHaveLength(1);
    } finally {
      await target.close();
    }

    const before = await snapshotVaultState(ctx);
    const rollbackStages: ZipImportStage[] = [];
    let failure: unknown;
    try {
      await importZipBackup(backup.blob, {
        storageAdapter: ctx.adapter,
        onProgress: (stage) => {
          rollbackStages.push(stage);
          if (stage === 'rollback') throw new Error('rollback observer failed');
        },
        stageInterceptor: (stage) => {
          if (stage === 'commit') throw new Error('injected failure at commit');
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ExportError);
    expect((failure as ExportError).code).toBe('ZIP_BAD_ARCHIVE');
    expect(rollbackStages).toContain('rollback');
    expect(rollbackStages).not.toContain('done');
    expect(await snapshotVaultState(ctx)).toEqual(before);
  });

  it('rewrites titled reference-style definitions when assets are renamed on export and import', async () => {
    const pngBytes = createRealPng(8, 8);
    const assetId = 'legacy-image-asset';
    const legacyName = 'legacy image.png';
    const markdown = [
      '# 引用式图注',
      '',
      '![旧图][legacy]',
      '![无题][plain]',
      '',
      '[legacy]: <../../assets/' + legacyName + '> "旧图标题"',
      '[plain]: ../../assets/legacy%20image.png',
      '',
    ].join('\n');
    const sourceNote = await ctx.adapter.createNote('inbox', markdown);
    await ctx.db.assets.put({
      id: assetId,
      fileName: legacyName,
      relativePath: 'assets/' + legacyName,
      contentHash: await sha256Hex(pngBytes),
      mimeType: 'image/png',
      sizeBytes: pngBytes.byteLength,
      createdAt: Date.now(),
    });
    const mirrored = pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength) as ArrayBuffer;
    await ctx.db.asset_blobs.put({
      assetId,
      data: toPngBlob(pngBytes),
      mimeType: 'image/png',
      bytes: mirrored,
    });
    await ctx.db.note_assets.put({ id: sourceNote.id + '::' + assetId, noteId: sourceNote.id, assetId, updatedAt: Date.now() });

    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });
    expect(backup.manifest.assets).toHaveLength(1);
    expect(backup.manifest.assets[0].fileName).toBe('asset-0001.png');
    expect(backup.manifest.notes[0].assetPaths).toEqual(['assets/asset-0001.png']);

    const archive = await JSZip.loadAsync(backup.blob);
    const exportedBody = await archive.file(backup.manifest.notes[0].filePath)!.async('string');
    expect(exportedBody).toContain('[legacy]: <../../assets/asset-0001.png> "旧图标题"');
    expect(exportedBody).toContain('[plain]: ../../assets/asset-0001.png');
    expect(exportedBody).toContain('![旧图][legacy]');
    expect(exportedBody).toContain('![无题][plain]');

    const target = createIsolatedWebStorage();
    try {
      const imported = await importZipBackup(backup.blob, { storageAdapter: target.adapter });
      const [restoredAsset] = await target.adapter.listAssets!();
      expect(restoredAsset.fileName).not.toBe('asset-0001.png');
      expect(restoredAsset.contentHash).toBe(await sha256Hex(pngBytes));
      const restoredBody = await target.adapter.readNoteContent(imported.notes[0].noteId);
      expect(restoredBody).toContain('[legacy]: <../../assets/' + restoredAsset.fileName + '> "旧图标题"');
      expect(restoredBody).toContain('[plain]: ../../assets/' + restoredAsset.fileName);
      expect(restoredBody).toContain('![旧图][legacy]');
      expect(restoredBody).toContain('![无题][plain]');

      const links = await target.db.note_assets.toArray();
      expect(links.filter((link) => link.noteId === imported.notes[0].noteId).map((link) => link.assetId))
        .toEqual([restoredAsset.id]);
    } finally {
      await target.close();
    }
  });

  it('rewrites multiline and blockquoted reference definitions on export and import', async () => {
    const pngBytes = createRealPng(6, 6);
    const assetId = 'legacy-crossline-asset';
    // Non-ASCII legacy name forces a rename on export; import names are always regenerated.
    const legacyName = '旧图.png';
    const markdown = [
      '# 跨行与引用块定义',
      '',
      '![跨行图][ml]',
      '![引用块图][bq]',
      '',
      '[ml]:',
      '  ../../assets/' + legacyName,
      '  "跨行标题"',
      '',
      '> [bq]: ../../assets/' + legacyName + ' "引用块标题"',
      '',
    ].join('\n');
    const sourceNote = await ctx.adapter.createNote('inbox', markdown);
    await ctx.db.assets.put({
      id: assetId,
      fileName: legacyName,
      relativePath: 'assets/' + legacyName,
      contentHash: await sha256Hex(pngBytes),
      mimeType: 'image/png',
      sizeBytes: pngBytes.byteLength,
      createdAt: Date.now(),
    });
    const mirrored = pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength) as ArrayBuffer;
    await ctx.db.asset_blobs.put({
      assetId,
      data: toPngBlob(pngBytes),
      mimeType: 'image/png',
      bytes: mirrored,
    });
    await ctx.db.note_assets.put({ id: sourceNote.id + '::' + assetId, noteId: sourceNote.id, assetId, updatedAt: Date.now() });

    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });
    expect(backup.manifest.assets).toHaveLength(1);
    expect(backup.manifest.assets[0].fileName).toBe('asset-0001.png');
    expect(backup.manifest.notes[0].assetPaths).toEqual(['assets/asset-0001.png']);

    const archive = await JSZip.loadAsync(backup.blob);
    const exportedBody = await archive.file(backup.manifest.notes[0].filePath)!.async('string');
    expect(exportedBody).toContain('[ml]:\n  ../../assets/asset-0001.png\n  "跨行标题"');
    expect(exportedBody).toContain('> [bq]: ../../assets/asset-0001.png "引用块标题"');

    const target = createIsolatedWebStorage();
    try {
      const imported = await importZipBackup(backup.blob, { storageAdapter: target.adapter });
      const [restoredAsset] = await target.adapter.listAssets!();
      expect(restoredAsset.fileName).not.toBe('asset-0001.png');
      expect(restoredAsset.contentHash).toBe(await sha256Hex(pngBytes));
      const restoredBody = await target.adapter.readNoteContent(imported.notes[0].noteId);
      expect(restoredBody).toContain('[ml]:\n  ../../assets/' + restoredAsset.fileName + '\n  "跨行标题"');
      expect(restoredBody).toContain('> [bq]: ../../assets/' + restoredAsset.fileName + ' "引用块标题"');
      expect(restoredBody).toContain('![跨行图][ml]');
      expect(restoredBody).toContain('![引用块图][bq]');

      const links = await target.db.note_assets.toArray();
      expect(links.filter((link) => link.noteId === imported.notes[0].noteId).map((link) => link.assetId))
        .toEqual([restoredAsset.id]);
    } finally {
      await target.close();
    }
  });
});
