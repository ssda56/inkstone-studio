import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '@/core/hash';
import { InkstoneDatabase } from '@/platform/db';
import { WebStorageAdapter } from '@/platform/storageWeb';

let db: InkstoneDatabase;
let storage: WebStorageAdapter;

beforeEach(async () => {
  db = new InkstoneDatabase(`assets_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  await db.open();
  storage = new WebStorageAdapter(db);
});

afterEach(() => {
  db.close();
});

describe('Shared asset reference counting and GC (notes + snapshots)', () => {
  it('deduplicates identical image bytes by contentHash and keeps asset while any note or snapshot references it', async () => {
    const noteA = await storage.createNote('inbox', '文稿 A');
    const noteB = await storage.createNote('inbox', '文稿 B');
    const pngBytes = new Uint8Array([1, 3, 5, 7, 9, 11]);
    const blobA = new Blob([pngBytes], { type: 'image/png' });
    const blobB = new Blob([pngBytes.slice()], { type: 'image/png' });

    const assetA = await storage.saveImageAsset(noteA.id, blobA, 'png');
    const assetB = await storage.saveImageAsset(noteB.id, blobB, 'png');
    expect(assetA.id).toBe(assetB.id);
    expect(assetA.contentHash).toBe(await sha256Hex(pngBytes));
    expect(await db.note_assets.count()).toBe(2);

    // Commit both notes linking the asset into note_assets.
    const linkMeta = async (noteId: string, content: string) => {
      const m = (await db.notes.get(noteId))!;
      await storage.commitNoteIndexTx({
        note: { ...m, contentHash: await sha256Hex(content) },
        tags: [],
        assetIds: [assetA.id],
      });
    };
    await linkMeta(noteA.id, `![img](assets/${assetA.fileName})`);
    await linkMeta(noteB.id, `![img](../assets/${assetB.fileName})`);

    // Snapshot also references this asset.
    const snap = await storage.saveSnapshot!(noteB.id, `![img](assets/${assetA.fileName})`, 'manual');
    expect(JSON.parse(snap.assetRefsJson)).toContain(assetA.id);

    // Delete note A: asset must survive because B references it.
    await storage.permanentlyDeleteNote(noteA.id);
    expect(await db.assets.get(assetA.id)).toBeDefined();
    expect(await db.asset_blobs.get(assetA.id)).toBeDefined();
    expect(await storage.gcUnreferencedAssets([assetA.id])).toBe(0);

    // Unlink B's note_assets row via commitNoteIndexTx: asset STILL survives because snapshot references it.
    const metaB = (await db.notes.get(noteB.id))!;
    await storage.commitNoteIndexTx({
      note: metaB, tags: [], assetIds: [],
    });
    expect(await storage.gcUnreferencedAssets([assetA.id])).toBe(0);
    expect(await db.assets.get(assetA.id)).toBeDefined();

    // Delete the snapshot too -> now zero refs in both note_assets and snapshots.assetRefsJson -> cleaned.
    await storage.deleteSnapshot!(snap.id);
    expect(await storage.gcUnreferencedAssets([assetA.id])).toBe(1);
    expect(await db.assets.get(assetA.id)).toBeUndefined();
    expect(await db.asset_blobs.get(assetA.id)).toBeUndefined();
  });

  it('trashing a note preserves its assets; permanent deletion cleans only truly unreferenced images', async () => {
    const note = await storage.createNote('inbox', '含图笔记');
    const asset = await storage.saveImageAsset(note.id, new Blob([new Uint8Array([42, 43])], { type: 'image/webp' }), 'webp');
    const meta = (await db.notes.get(note.id))!;
    await storage.commitNoteIndexTx({ note: meta, tags: [], assetIds: [asset.id] });

    await storage.trashNote(note.id);
    expect(await storage.gcUnreferencedAssets([asset.id])).toBe(0);

    await storage.restoreNote(note.id);
    expect((await storage.listNotes()).map((n) => n.id)).toContain(note.id);

    await storage.permanentlyDeleteNote(note.id);
    expect(await db.assets.get(asset.id)).toBeUndefined();
  });

  it('gcUnreferencedAssets([]) sweeps orphan assets across the vault without touching referenced ones', async () => {
    const keepNote = await storage.createNote('inbox', 'keep');
    const keepAsset = await storage.saveImageAsset(keepNote.id, new Blob([new Uint8Array([1, 1, 1])], { type: 'image/png' }), 'png');
    await storage.commitNoteIndexTx({ note: (await db.notes.get(keepNote.id))!, tags: [], assetIds: [keepAsset.id] });
    await storage.saveImageAsset(keepNote.id, new Blob([new Uint8Array([2, 2, 2])], { type: 'image/png' }), 'png');
    await db.note_assets.clear(); // Simulate orphan metadata after manual cleanup.
    await storage.commitNoteIndexTx({ note: (await db.notes.get(keepNote.id))!, tags: [], assetIds: [keepAsset.id] });

    const removed = await storage.gcUnreferencedAssets([]);
    expect(removed).toBe(1);
    expect((await storage.listAssets!()).map((a) => a.id)).toEqual([keepAsset.id]);
  });

  it('resolveAssetUrl returns a usable URL/blob reference for saved images', async () => {
    const note = await storage.createNote('inbox', 'asset url');
    const asset = await storage.saveImageAsset(note.id, new Blob([new Uint8Array([10, 20, 30])], { type: 'image/jpeg' }), 'jpg');
    const url = await storage.resolveAssetUrl(asset.relativePath);
    expect(typeof url).toBe('string');
    expect(url.length).toBeGreaterThan(5);
    const blob = await storage.readAssetBlob!(asset.id);
    expect(blob?.size).toBe(3);
  });
});