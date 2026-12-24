import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@/core/hash';
import { InkstoneDatabase } from '@/platform/db';
import { blobToUint8Array } from '@/platform/storageShared';
import { CapacitorStorageAdapter, type VaultFilesystem } from '@/platform/storageCapacitor';

type FileInfo = { name: string; type: 'file' | 'directory'; size: number; mtime: number; uri: string };
type FsReadOpts = Parameters<VaultFilesystem['readFile']>[0];
type FsWriteOpts = Parameters<VaultFilesystem['writeFile']>[0];
type Entry = { data: string; encoding?: 'utf8' };

interface ImageFaultFlags {
  failRenameOnce?: boolean;
  corruptRenameTargetOnce?: boolean;
  corruptTempReadOnce?: boolean;
}

/** Binary-capable in-memory filesystem with deterministic rename/temp fault injection. */
class BinaryMemoryFilesystem implements VaultFilesystem {
  files = new Map<string, Entry>();
  flags: ImageFaultFlags = {};
  writes: Array<{ path: string; data: string; encoding?: FsWriteOpts['encoding'] }> = [];
  renames: Array<{ from: string; to: string }> = [];

  async readFile(options: FsReadOpts): Promise<{ data: string | Blob }> {
    const entry = this.files.get(options.path);
    if (!entry) throw new Error('File does not exist');
    if (this.flags.corruptTempReadOnce && options.path.includes('.tmp-')) {
      this.flags.corruptTempReadOnce = false;
      return { data: options.encoding ? 'corrupt-readback' : btoa('corrupt-readback') };
    }
    if (options.encoding) {
      return { data: entry.encoding ? entry.data : atob(entry.data) };
    }
    // Binary reads (no encoding) return base64, matching Capacitor native behavior.
    return { data: entry.encoding ? btoa(entry.data) : entry.data };
  }

  async writeFile(options: FsWriteOpts): Promise<{ uri: string }> {
    this.writes.push({ path: options.path, data: options.data, encoding: options.encoding });
    const entry: Entry = options.encoding ? { data: options.data, encoding: 'utf8' } : { data: options.data };
    this.files.set(options.path, entry);
    return { uri: `file://local/${options.path}` };
  }

  async deleteFile(options: { path: string }): Promise<void> {
    if (!this.files.has(options.path)) throw new Error('missing');
    this.files.delete(options.path);
  }

  async mkdir(): Promise<void> {
    // Directories are implicit.
  }

  async readdir(options: { path: string }): Promise<{ files: FileInfo[] }> {
    const prefix = options.path.endsWith('/') ? options.path : `${options.path}/`;
    const result: FileInfo[] = [];
    const seen = new Set<string>();
    for (const p of this.files.keys()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const first = rest.split('/')[0];
      if (seen.has(first)) continue;
      seen.add(first);
      const isDir = rest.includes('/');
      result.push({ name: first, type: isDir ? 'directory' : 'file', size: this.files.get(p)!.data.length, mtime: 1, uri: `file://local/${p}` });
    }
    return { files: result };
  }

  async rename(options: { from: string; to: string }): Promise<void> {
    this.renames.push({ from: options.from, to: options.to });
    const entry = this.files.get(options.from);
    if (!entry) throw new Error('missing temp');
    if (this.flags.failRenameOnce) {
      this.flags.failRenameOnce = false;
      throw new Error('rename failed');
    }
    if (this.flags.corruptRenameTargetOnce) {
      this.flags.corruptRenameTargetOnce = false;
      // An interrupted, non-atomic writer could leave only a prefix at the target;
      // the verified sibling temp must survive that failure untouched.
      this.files.set(options.to, { data: entry.data.slice(0, Math.max(1, Math.floor(entry.data.length / 2))) });
      throw new Error('power loss during rename');
    }
    this.files.set(options.to, { ...entry });
    this.files.delete(options.from);
  }

  async copy(): Promise<{ uri: string }> {
    throw new Error('copy must never be used for image assets');
  }

  async getUri(options: { path: string }): Promise<{ uri: string }> {
    return { uri: `file://local/${options.path}` };
  }
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3, 250, 251, 252, 253]);

let db: InkstoneDatabase;
let fs: BinaryMemoryFilesystem;
let adapter: CapacitorStorageAdapter;

beforeEach(async () => {
  db = new InkstoneDatabase(`cap_assets_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  await db.open();
  fs = new BinaryMemoryFilesystem();
  adapter = new CapacitorStorageAdapter({ dbInstance: db, filesystem: fs });
  await adapter.initializeVault();
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('Capacitor image assets: atomic sibling rename and interruption safety', () => {
  it('writes to a same-directory temp and swaps with rename, never writing the target directly', async () => {
    const note = await adapter.createNote('inbox', '# image note');
    // Ignore the note-creation write/rename and isolate image asset operations.
    fs.writes = [];
    fs.renames = [];
    const asset = await adapter.saveImageAsset(note.id, new Blob([PNG_BYTES], { type: 'image/png' }), 'png');
    const targetPhysical = `inkstone-vault/${asset.relativePath}`;

    expect(fs.writes.every((entry) => entry.path !== targetPhysical)).toBe(true);
    expect(fs.renames).toHaveLength(1);
    const { from, to } = fs.renames[0];
    expect(to).toBe(targetPhysical);
    expect(from).toMatch(/^inkstone-vault\/assets\/img-[^/]+\.png\.tmp-[a-z0-9]+$/i);
    expect(from.slice(0, from.lastIndexOf('/'))).toBe(to.slice(0, to.lastIndexOf('/')));
    expect(fs.files.has(from)).toBe(false);
    const stored = fs.files.get(to)!;
    expect(await sha256Hex(decodeBase64(stored.data))).toBe(await sha256Hex(PNG_BYTES));
    expect(await adapter.getAssetByRelativePath(asset.relativePath)).toMatchObject({
      id: asset.id,
      contentHash: await sha256Hex(PNG_BYTES),
    });
    const blob = await adapter.readAssetBlob(asset.id);
    expect(blob).not.toBeNull();
    expect(Array.from(await blobToUint8Array(blob!))).toEqual(Array.from(PNG_BYTES));
  });

  it('keeps the verified temp when rename is interrupted mid-target, records no asset, and succeeds on retry', async () => {
    const note = await adapter.createNote('inbox', '# interrupted image');
    // Ignore the note-creation write/rename and isolate image asset operations.
    fs.writes = [];
    fs.renames = [];
    fs.flags.corruptRenameTargetOnce = true;
    await expect(adapter.saveImageAsset(note.id, new Blob([PNG_BYTES], { type: 'image/png' }), 'png'))
      .rejects.toThrow('power loss during rename');

    expect(fs.renames).toHaveLength(1);
    const { from, to } = fs.renames[0];
    expect(fs.files.has(from)).toBe(true);
    expect(await sha256Hex(decodeBase64(fs.files.get(from)!.data))).toBe(await sha256Hex(PNG_BYTES));
    expect(await sha256Hex(decodeBase64(fs.files.get(to)!.data))).not.toBe(await sha256Hex(PNG_BYTES));
    expect(await db.assets.count()).toBe(0);
    expect(await db.note_assets.count()).toBe(0);

    // The caller still owns the source Blob, so a retry publishes a verified asset.
    const asset = await adapter.saveImageAsset(note.id, new Blob([PNG_BYTES], { type: 'image/png' }), 'png');
    const finalPhysical = `inkstone-vault/${asset.relativePath}`;
    expect(finalPhysical).not.toBe(to);
    expect(await sha256Hex(decodeBase64(fs.files.get(finalPhysical)!.data))).toBe(await sha256Hex(PNG_BYTES));
    expect(fs.files.has(from)).toBe(true);
    expect(await db.assets.count()).toBe(1);
  });

  it('retains the verified temp and leaves the target absent when rename fails', async () => {
    const note = await adapter.createNote('inbox', '# failed rename');
    // Ignore the note-creation write/rename and isolate image asset operations.
    fs.writes = [];
    fs.renames = [];
    fs.flags.failRenameOnce = true;
    await expect(adapter.saveImageAsset(note.id, new Blob([PNG_BYTES], { type: 'image/png' }), 'png'))
      .rejects.toThrow('rename failed');

    expect(fs.renames).toHaveLength(1);
    const tempPath = fs.renames[0].from;
    expect(fs.writes.map((entry) => entry.path)).toEqual([tempPath]);
    expect([...fs.files.keys()].filter((key) => key.startsWith('inkstone-vault/assets/'))).toEqual([tempPath]);
    expect(await sha256Hex(decodeBase64(fs.files.get(tempPath)!.data))).toBe(await sha256Hex(PNG_BYTES));
    expect(await db.assets.count()).toBe(0);
  });

  it('does not delete an unverified temp or publish a target when temp read-back is corrupt', async () => {
    const note = await adapter.createNote('inbox', '# corrupt temp readback');
    // Ignore the note-creation write/rename and isolate image asset operations.
    fs.writes = [];
    fs.renames = [];
    fs.flags.corruptTempReadOnce = true;
    await expect(adapter.saveImageAsset(note.id, new Blob([PNG_BYTES], { type: 'image/png' }), 'png'))
      .rejects.toThrow('Image temp write verification failed');

    expect(fs.writes).toHaveLength(1);
    expect(fs.renames).toHaveLength(0);
    const tempPath = fs.writes[0].path;
    expect(fs.files.has(tempPath)).toBe(true);
    expect([...fs.files.keys()].filter((key) => key.startsWith('inkstone-vault/assets/'))).toEqual([tempPath]);
    expect(await db.assets.count()).toBe(0);
    expect(await db.note_assets.count()).toBe(0);
  });
});