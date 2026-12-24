import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { InkstoneDatabase } from '@/platform/db';
import { WebStorageAdapter } from '@/platform/storageWeb';


export function createIsolatedWebStorage(): { db: InkstoneDatabase; adapter: WebStorageAdapter; close: () => Promise<void> } {
  const db = new InkstoneDatabase('inkstone_test_exports_' + Math.random().toString(36).slice(2, 10));
  const adapter = new WebStorageAdapter(db);
  return {
    db,
    adapter,
    close: async () => {
      db.close();
      await db.delete();
    },
  };
}

// Standard 1x1 / custom-size real PNG encoder (pure JS deflate + CRC32) for tests.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

export function createRealPng(width = 2, height = 2, rgb: [number, number, number] = [34, 86, 166]): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width, false);
  view.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  const raw = new Uint8Array(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 3;
      raw[p] = rgb[0];
      raw[p + 1] = rgb[1];
      raw[p + 2] = rgb[2];
    }
  }
  const compressed = new Uint8Array(deflateSync(raw));
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', new Uint8Array(0))];
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export function readPngSize(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

export function toPngBlob(bytes: Uint8Array): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type: 'image/png' });
}

export function uint8ToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256HexOf(input: string | Uint8Array): Promise<string> {
  const { sha256Hex } = await import('@/core/hash');
  return sha256Hex(input);
}

/** Rebuilds a ZIP with a modified manifest or arbitrary extra entries for security tests. */
export async function mutateZip(
  source: Blob | Uint8Array,
  mutator: (zip: JSZip, manifest: Record<string, unknown>) => Promise<void> | void,
): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(source as Uint8Array);
  const mFile = zip.file('manifest.json');
  const manifest = mFile ? JSON.parse(await mFile.async('string')) as Record<string, unknown> : {};
  await mutator(zip, manifest);
  zip.file('manifest.json', JSON.stringify(manifest));
  return zip.generateAsync({ type: 'uint8array' });
}

export async function readZipManifest(zipBlobOrBytes: Blob | Uint8Array): Promise<Record<string, unknown>> {
  const zip = await JSZip.loadAsync(zipBlobOrBytes as Uint8Array);
  const f = zip.file('manifest.json');
  if (!f) throw new Error('no manifest.json');
  return JSON.parse(await f.async('string')) as Record<string, unknown>;
}

export async function snapshotVaultState({ adapter, db }: ReturnType<typeof createIsolatedWebStorage>) {
  const notebooks = (await adapter.listNotebooks()).map((n) => ({ ...n })).sort((a, b) => a.id.localeCompare(b.id));
  const notesMeta = (await adapter.listNotes({ includeTrashed: true })).map((n) => ({ ...n })).sort((a, b) => a.id.localeCompare(b.id));
  const contents: Record<string, string> = {};
  for (const n of notesMeta) contents[n.id] = await adapter.readNoteContent(n.id);
  const tags = await db.note_tags.toArray();
  const links = await db.note_assets.toArray();
  const drafts = await db.recovery_drafts.toArray();
  const snapshots = await db.snapshots.toArray();
  const assets = adapter.listAssets ? (await adapter.listAssets()).map((a) => a.id).sort() : [];
  const pending = await adapter.listPendingWrites();
  return { notebooks, notesMeta, contents, tags, links, drafts, snapshots, assets, pending };
}
