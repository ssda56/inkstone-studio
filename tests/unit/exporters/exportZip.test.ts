import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { sha256Hex } from '@/core/hash';
import {
  exportZipBackup,
  importZipBackup,
  preflightZipBackup,
  ExportError,
  INKSTONE_ZIP_SCHEMA_VERSION,
} from '@/core/exporters';
import {
  createIsolatedWebStorage,
  createRealPng,
  toPngBlob,
  mutateZip,
  readZipManifest,
  snapshotVaultState,
} from './testHelpers';

describe('exportZip secure backup & staged restore', () => {
  let ctx: ReturnType<typeof createIsolatedWebStorage>;

  beforeEach(() => {
    ctx = createIsolatedWebStorage();
  });
  afterEach(async () => {
    await ctx.close();
  });

  async function seedVault() {
    const nb = await ctx.adapter.createNotebook('宋词雅集', '#2256A6');
    const asset = await ctx.adapter.saveImageAsset('seed', toPngBlob(createRealPng(16, 16)), 'png');
    const mdA = '---\ntags: [东坡, 豪放]\n---\n# 定风波\n\n莫听穿林打叶声 ![配图](../assets/' + asset.fileName + ')\n';
    const n1 = await ctx.adapter.createNote(nb.id, mdA);
    await ctx.adapter.setNotePinned?.(n1.id, true);
    const n2 = await ctx.adapter.createNote('inbox', '# 废纸篓中的草稿\n\n暂不删除\n');
    await ctx.adapter.trashNote(n2.id);
    return { nb, asset, n1, n2, mdA };
  }

  it('round-trips notebooks, pin/trash flags, custom metadata, tags, images and body content into an empty vault', async () => {
    const seeded = await seedVault();
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null, now: () => 1735000000000 });
    expect(backup.fileName.endsWith('.zip')).toBe(true);
    expect(backup.blob.type).toBe('application/zip');
    expect(backup.manifest.format).toBe('inkstone-vault-backup');
    expect(backup.manifest.schemaVersion).toBe(INKSTONE_ZIP_SCHEMA_VERSION);

    // Manifest inside the archive matches and contains checksums + pin/trash metadata.
    const zip = await JSZip.loadAsync(backup.blob);
    const rawManifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
    expect(rawManifest.schemaVersion).toBe(INKSTONE_ZIP_SCHEMA_VERSION);
    expect(Object.keys(rawManifest.checksums).length).toBeGreaterThanOrEqual(3);
    expect(rawManifest.notes.find((n: { id: string }) => n.id === seeded.n1.id).isPinned).toBe(true);
    expect(rawManifest.notes.find((n: { id: string }) => n.id === seeded.n2.id).isTrashed).toBe(true);

    const entry = backup.manifest.notes.find((note) => note.id === seeded.n1.id)!;
    expect(await zip.file(entry.filePath)!.async('string')).toContain(`](../../assets/${seeded.asset.fileName})`);

    // Import into a completely fresh vault.
    const target = createIsolatedWebStorage();
    try {
      const pending = vi.spyOn(target.adapter, 'putPendingWrite');
      const result = await importZipBackup(backup.blob, { storageAdapter: target.adapter });
      expect(pending.mock.calls.filter(([record]) => record.stage === 'prepared')).toHaveLength(2);
      expect(result.importedNotes).toBe(2);
      expect(result.collisionCopies).toBe(0);
      expect(result.importedAssets).toBe(1);

      const importedNotebooks = await target.adapter.listNotebooks();
      const songNb = importedNotebooks.find((nb) => nb.name === '宋词雅集');
      expect(songNb).toBeDefined();
      expect(songNb!.color).toBe('#2256A6');

      const allNotes = await target.adapter.listNotes({ includeTrashed: true });
      expect(allNotes).toHaveLength(2);
      const pinnedNote = allNotes.find((n) => n.isPinned);
      const trashedNote = allNotes.find((n) => n.isTrashed);
      expect(pinnedNote).toBeDefined();
      expect(trashedNote).toBeDefined();
      expect(await target.adapter.readNoteContent(pinnedNote!.id)).toContain('莫听穿林打叶声');
      expect(await target.adapter.readNoteContent(pinnedNote!.id)).toContain('tags: [东坡, 豪放]');
      expect(pinnedNote!.notebookId).toBe(songNb!.id);
      expect(await target.adapter.listNotes({ tag: '东坡' })).toEqual([pinnedNote]);
      expect(pinnedNote!.createdAt).toBe(seeded.n1.createdAt);

      // Asset binary round-trips with identical SHA-256 and note_assets links.
      const assets = await target.adapter.listAssets!();
      expect(assets).toHaveLength(1);
      expect(assets[0].contentHash).toBe(seeded.asset.contentHash);
      const resolved = await target.adapter.resolveAssetUrl('../assets/' + assets[0].fileName);
      expect(resolved.startsWith('data:image/png;base64,')).toBe(true);
    } finally {
      await target.close();
    }
  });

  it('rewrites wiki-style asset references without changing unrelated relative links', async () => {
    const asset = await ctx.adapter.saveImageAsset('seed', toPngBlob(createRealPng()), 'png');
    const text = `# 图片重映射\n\n![[../assets/${asset.fileName}]]\n\n![草图](sketch.png)`;
    await ctx.adapter.createNote('inbox', text);
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter });
    const target = createIsolatedWebStorage();
    try {
      const imported = await importZipBackup(backup.blob, { storageAdapter: target.adapter });
      const [restored] = await target.adapter.listAssets();
      const body = await target.adapter.readNoteContent(imported.notes[0].noteId);
      expect(body).toBe(text.replace(`../assets/${asset.fileName}`, `../../assets/${restored.fileName}`));
    } finally {
      await target.close();
    }
  });

  it('checks the original ZIP name even when the library resolves it to an expected filename', async () => {
    await seedVault();
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter });
    const archive = await mutateZip(backup.blob, async (zip) => {
      const path = backup.manifest.notes[0].filePath;
      const bytes = await zip.file(path)!.async('uint8array');
      zip.remove(path);
      zip.file('../' + path, bytes, { createFolders: false });
    });
    await expect(preflightZipBackup(archive)).rejects.toMatchObject({ code: 'ZIP_SLIP' });
  });

  it('can restore its own highly repetitive long manuscript without relaxing bomb limits', async () => {
    await ctx.adapter.createNote('inbox', '# 长篇\n\n' + '汉'.repeat(100000));
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter });
    const result = await preflightZipBackup(backup.blob);
    expect(result.manifest.notes[0].sizeBytes).toBeGreaterThan(300000);
  });

  it('retries anchor cleanup during rollback if the initial delete fails', async () => {
    await seedVault();
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter });
    const before = await snapshotVaultState(ctx);
    vi.spyOn(ctx.adapter, 'permanentlyDeleteNote').mockRejectedValueOnce(new Error('temporary I/O error'));
    await expect(importZipBackup(backup.blob, { storageAdapter: ctx.adapter })).rejects.toBeInstanceOf(ExportError);
    expect(await snapshotVaultState(ctx)).toEqual(before);
  });

  it('blocks Zip-Slip traversal entries (../, absolute, backslash, encoded traversal) before writing anything', async () => {
    await seedVault();
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });
    const attacks = [
      '../../evil.md',
      'notebooks/../../evil.md',
      '/etc/passwd',
      'C:/Windows/System32/evil.dll',
      'notebooks/evil\\\\evil.md',
      '%2e%2e/evil.md',
    ];
    for (const badPath of attacks) {
      const evilZip = await mutateZip(backup.blob, async (z) => {
        z.file(badPath, 'pwned');
      });
      const before = await snapshotVaultState(ctx);
      await expect(importZipBackup(evilZip, { storageAdapter: ctx.adapter })).rejects.toMatchObject({ code: 'ZIP_SLIP' });
      const after = await snapshotVaultState(ctx);
      expect(after).toEqual(before);
    }
  });

  it('rejects Zip Bomb size & compression-ratio limits, oversized archives and too many entries before decompression', async () => {
    await seedVault();
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });

    // Highly compressible bomb (4 MB of zero -> tiny compressed size).
    const bombZip = new JSZip();
    bombZip.file('bomb.bin', 'A'.repeat(4 * 1024 * 1024));
    const bombBytes = await bombZip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 9 } });
    expect(bombBytes.byteLength).toBeLessThan(20_000);
    await expect(preflightZipBackup(bombBytes, { limits: { maxEntryUncompressedBytes: 1024 * 1024 } })).rejects.toMatchObject({ code: 'ZIP_TOO_LARGE' });
    await expect(preflightZipBackup(bombBytes, { limits: { maxCompressionRatio: 10 } })).rejects.toMatchObject({ code: 'ZIP_BOMB_RATIO' });

    // Total uncompressed budget exceeded.
    await expect(preflightZipBackup(backup.blob, { limits: { maxTotalUncompressedBytes: 32 } })).rejects.toMatchObject({ code: 'ZIP_TOO_LARGE' });
    // Compressed archive byte budget exceeded.
    await expect(preflightZipBackup(backup.blob, { limits: { maxArchiveBytes: 10 } })).rejects.toMatchObject({ code: 'ZIP_TOO_LARGE' });
    // Entry count budget exceeded.
    await expect(preflightZipBackup(backup.blob, { limits: { maxEntries: 1 } })).rejects.toMatchObject({ code: 'ZIP_TOO_MANY_ENTRIES' });
  });

  it('rejects unsupported schemaVersion, tampered checksums and missing manifest', async () => {
    await seedVault();
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });

    const futureVer = await mutateZip(backup.blob, (_z, m) => { m.schemaVersion = 99; });
    await expect(importZipBackup(futureVer, { storageAdapter: ctx.adapter })).rejects.toMatchObject({ code: 'ZIP_UNSUPPORTED_VERSION' });

    const tampered = await mutateZip(backup.blob, (z) => {
      const m = z.file('notebooks') ?? Object.values(z.files).find((f) => f.name.endsWith('.md'));
      if (m && !m.dir) z.file(m.name, '# 被篡改的正文内容');
    });
    await expect(preflightZipBackup(tampered)).rejects.toMatchObject({ code: 'ZIP_CHECKSUM_MISMATCH' });

    const noManifest = new JSZip();
    noManifest.file('notebooks/inbox/x.md', '# hi');
    await expect(preflightZipBackup(await noManifest.generateAsync({ type: 'uint8array' }))).rejects.toMatchObject({ code: 'ZIP_MISSING_MANIFEST' });

    const badFormat = await mutateZip(backup.blob, (_z, m) => { m.format = 'some-other-app'; });
    await expect(preflightZipBackup(badFormat)).rejects.toMatchObject({ code: 'ZIP_INVALID_MANIFEST' });
  });

  it('keeps collision copies with suffixed titles and never overwrites existing notes on name collision', async () => {
    await seedVault();
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });
    const originalCount = (await ctx.adapter.listNotes({ includeTrashed: true })).length;
    const beforeContents = new Map<string, string>();
    for (const n of await ctx.adapter.listNotes({ includeTrashed: true })) {
      beforeContents.set(n.id, await ctx.adapter.readNoteContent(n.id));
    }

    // Import into the SAME vault -> guaranteed ID and title collisions.
    const res = await importZipBackup(backup.blob, { storageAdapter: ctx.adapter });
    expect(res.importedNotes).toBe(2);
    expect(res.collisionCopies).toBe(2);
    expect(res.notes.every((n) => n.collisionCopy)).toBe(true);
    expect(res.notes.some((n) => n.title.includes('副本'))).toBe(true);

    const allAfter = await ctx.adapter.listNotes({ includeTrashed: true });
    expect(allAfter.length).toBe(originalCount + 2);
    // Every original note ID and its body remain untouched.
    for (const [id, body] of beforeContents) {
      expect(await ctx.adapter.readNoteContent(id)).toBe(body);
    }
  });

  it('rolls back completely on failure during staging, asset write, or mid-note commit without harming existing vault', async () => {
    await seedVault();
    // Make a multi-note + multi-notebook archive so mid-way failure happens after some creates succeeded.
    const multiNb = await ctx.adapter.createNotebook('备份集2');
    await ctx.adapter.createNote(multiNb.id, '# 备份二之一\n\n正文A');
    await ctx.adapter.createNote(multiNb.id, '# 备份二之二\n\n正文B');
    await ctx.adapter.createNote(multiNb.id, '# 备份二之三\n\n正文C');
    const multiBackup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });

    const stagesToFail: Array<'staging' | 'assets' | 'notebooks' | 'notes' | 'commit'> = ['staging', 'assets', 'notebooks', 'notes', 'commit'];
    for (const failStage of stagesToFail) {
      const target = createIsolatedWebStorage();
      try {
        // Seed pre-existing note in target vault so we verify pre-existing data survives.
        const pre = await target.adapter.createNote('inbox', '# 原有珍藏文稿\n\n绝不能丢。\n');
        const preBefore = await snapshotVaultState(target);

        await expect(importZipBackup(multiBackup.blob, {
          storageAdapter: target.adapter,
          stageInterceptor: (stage) => {
            if (stage === failStage) throw new Error('Injected failure at stage ' + failStage);
          },
        })).rejects.toBeInstanceOf(ExportError);

        const after = await snapshotVaultState(target);
        expect(after, 'vault state after failing at stage ' + failStage).toEqual(preBefore);
        expect(await target.adapter.readNoteContent(pre.id)).toContain('绝不能丢');
      } finally {
        await target.close();
      }
    }
  });

  it('rolls back when an underlying StorageAdapter write fails mid-import (fault injection on createNote)', async () => {
    const nb = await ctx.adapter.createNotebook('故障测试本');
    for (let i = 0; i < 5; i++) await ctx.adapter.createNote(nb.id, '# 故障回滚第' + i + '篇');
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });

    const target = createIsolatedWebStorage();
    try {
      await target.adapter.createNote('inbox', '# 原有文稿');
      const preBefore = await snapshotVaultState(target);
      const realCreateNote = target.adapter.createNote.bind(target.adapter);
      let call = 0;
      vi.spyOn(target.adapter, 'createNote').mockImplementation(async (nbId: string, content?: string) => {
        call++;
        // 1st call is the asset anchor; calls 2+ are imported notes. Fail on call 4.
        if (call === 4) throw new Error('Simulated disk full on note 3');
        return realCreateNote(nbId, content);
      });

      await expect(importZipBackup(backup.blob, { storageAdapter: target.adapter })).rejects.toBeInstanceOf(ExportError);
      const after = await snapshotVaultState(target);
      expect(after).toEqual(preBefore);
    } finally {
      await target.close();
    }
  });

  it('validates roundtrip byte integrity with independent sha256 checksum verification', async () => {
    const content = '# 独立哈希' + '\n正文' + Date.now();
    await ctx.adapter.createNote('inbox', content);
    const backup = await exportZipBackup({ storageAdapter: ctx.adapter, coordinator: null });
    const zip = await JSZip.loadAsync(backup.blob);
    const manifest = await readZipManifest(backup.blob) as unknown as { checksums: Record<string, string>; notes: Array<{ filePath: string; sha256: string }> };
    for (const n of manifest.notes) {
      const bytes = await zip.file(n.filePath)!.async('uint8array');
      const digest = await sha256Hex(bytes);
      expect(digest).toBe(n.sha256);
      expect(manifest.checksums[n.filePath]).toBe(digest);
    }
  });
});
