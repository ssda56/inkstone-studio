import type { StorageAdapter } from '../../platform/types';
import type { AssetRecord } from '../../platform/types';
import { blobToUint8Array } from '../../platform/storageShared';
import { sha256Hex } from '../hash';
import { ExportError, type ExportAssetSnapshot } from './exportTypes';

const IMAGE_REF_RE = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|!\[\[([^\]]+)\]\]/g;

interface ReferenceDestination {
  /** Offset of the destination target in the Markdown source (inside angle brackets when present). */
  start: number;
  end: number;
  target: string;
}

interface ParsedDestination {
  start: number;
  end: number;
  target: string;
  after: number;
}

/** Skips blockquote markers (">", "> >", ...) and returns the content offset plus nesting depth. */
function scanBlockquotePrefix(markdown: string, lineStart: number, lineEnd: number): { contentStart: number; depth: number } {
  let pos = lineStart;
  let depth = 0;
  while (pos < lineEnd) {
    let probe = pos;
    let spaces = 0;
    while (probe < lineEnd && markdown[probe] === ' ' && spaces < 3) { probe++; spaces++; }
    if (probe >= lineEnd || markdown[probe] !== '>') break;
    depth++;
    pos = probe + 1;
    if (pos < lineEnd && markdown[pos] === ' ') pos++;
  }
  return { contentStart: pos, depth };
}

/** Parses "[label]:" at the start of a line and returns the offset just after the colon. */
function parseReferenceLabel(line: string, start: number): number | null {
  if (line[start] !== '[') return null;
  let index = start + 1;
  while (index < line.length) {
    const char = line[index];
    if (char === '\\' && index + 1 < line.length) { index += 2; continue; }
    if (char === '[') return null;
    if (char === ']') break;
    index++;
  }
  if (index >= line.length || index === start + 1 || line[index + 1] !== ':') return null;
  return index + 2;
}

/** Parses a link destination at or after "from"; angle destinations keep their brackets outside the span. */
function parseReferenceDestination(text: string, from: number): ParsedDestination | null {
  let index = from;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++;
  if (index >= text.length) return null;
  if (text[index] === '<') {
    const close = text.indexOf('>', index + 1);
    if (close < 0) return null;
    const target = text.slice(index + 1, close);
    if (target.includes('<')) return null;
    return { start: index + 1, end: close, target, after: close + 1 };
  }
  const start = index;
  let depth = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === ' ' || char === '\t') break;
    if (char === '(') depth++;
    else if (char === ')') {
      if (depth === 0) break;
      depth--;
    } else if (char === '<' || char === '>') return null;
    index++;
  }
  if (index === start || depth !== 0) return null;
  return { start, end: index, target: text.slice(start, index), after: index };
}

/** True when the rest of the line is only optional whitespace and an optional quoted/bracketed title. */
function hasOnlyOptionalTitle(text: string, from: number): boolean {
  let index = from;
  const spaceStart = index;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++;
  if (index >= text.length) return true;
  if (index === spaceStart) return false;
  const opener = text[index];
  if (opener !== '"' && opener !== "'" && opener !== '(') return false;
  const closer = opener === '(' ? ')' : opener;
  index++;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) { index += 2; continue; }
    if (char === closer) break;
    if (opener === '(' && char === '(') return false;
    index++;
  }
  if (index >= text.length) return false;
  index++;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++;
  return index === text.length;
}

/**
 * Locates CommonMark-style link reference definitions, including destinations and
 * titles on following lines and definitions nested inside blockquotes. Each result
 * covers only the destination so labels, titles, indentation and line endings can
 * be preserved byte-for-byte when the destination is rewritten.
 */
function findReferenceDestinations(markdown: string): ReferenceDestination[] {
  const found: ReferenceDestination[] = [];
  let lineStart = 0;
  while (lineStart <= markdown.length) {
    let lineEnd = markdown.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = markdown.length;
    let contentEnd = lineEnd;
    if (contentEnd > lineStart && markdown[contentEnd - 1] === '\r') contentEnd--;
    const { contentStart, depth } = scanBlockquotePrefix(markdown, lineStart, contentEnd);
    let labelStart = contentStart;
    let indent = 0;
    while (labelStart < contentEnd && markdown[labelStart] === ' ' && indent < 3) { labelStart++; indent++; }
    const afterLabel = parseReferenceLabel(markdown.slice(labelStart, contentEnd), 0);
    if (afterLabel !== null) {
      const afterColon = labelStart + afterLabel;
      const rest = markdown.slice(afterColon, contentEnd);
      if (rest.trim() !== '') {
        const dest = parseReferenceDestination(rest, 0);
        if (dest && hasOnlyOptionalTitle(rest, dest.after)) {
          found.push({ start: afterColon + dest.start, end: afterColon + dest.end, target: dest.target });
        }
      } else if (lineEnd < markdown.length) {
        const nextStart = lineEnd + 1;
        let nextEnd = markdown.indexOf('\n', nextStart);
        if (nextEnd < 0) nextEnd = markdown.length;
        let nextContentEnd = nextEnd;
        if (nextContentEnd > nextStart && markdown[nextContentEnd - 1] === '\r') nextContentEnd--;
        const next = scanBlockquotePrefix(markdown, nextStart, nextContentEnd);
        if (next.depth === depth) {
          const nextRest = markdown.slice(next.contentStart, nextContentEnd);
          const dest = parseReferenceDestination(nextRest, 0);
          if (dest && hasOnlyOptionalTitle(nextRest, dest.after)) {
            found.push({ start: next.contentStart + dest.start, end: next.contentStart + dest.end, target: dest.target });
          }
        }
      }
    }
    if (lineEnd >= markdown.length) break;
    lineStart = lineEnd + 1;
  }
  return found;
}

export function normalizeAssetFileName(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, '').split('"')[0].trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (/^(?:data|https?|blob|javascript|file|content):/i.test(lower)) return null;
  let candidate = trimmed.replace(/\\/g, '/');
  try { candidate = decodeURIComponent(candidate); } catch { /* keep literal */ }
  if (candidate.includes('\0') || /^[a-z]:/i.test(candidate) || candidate.startsWith('/')) return null;
  const assetIdx = candidate.lastIndexOf('assets/');
  if (assetIdx >= 0) {
    candidate = candidate.slice(assetIdx + 'assets/'.length);
  } else if (candidate.includes('/')) {
    return null;
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(candidate) || candidate === '.' || candidate === '..') return null;
  return candidate;
}

/** Extracts unique local asset file references (canonicalized to assets/<fileName>). */
export function extractLocalAssetReferences(markdown: string): Array<{ reference: string; fileName: string; relativePath: string }> {
  const seen = new Set<string>();
  const result: Array<{ reference: string; fileName: string; relativePath: string }> = [];
  const addReference = (raw: string): void => {
    const reference = raw.trim();
    const fileName = normalizeAssetFileName(reference);
    if (!fileName || seen.has(fileName)) return;
    seen.add(fileName);
    result.push({ reference, fileName, relativePath: `assets/${fileName}` });
  };
  IMAGE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IMAGE_REF_RE.exec(markdown)) !== null) {
    addReference(match[1] ?? match[2] ?? '');
  }
  for (const definition of findReferenceDestinations(markdown)) {
    addReference(definition.target);
  }
  return result;
}

function assetTargetFileName(target: string): string {
  let value = target.trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1);
  value = value.replace(/\\/g, '/').split(/[?#]/)[0];
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep the literal target.
  }
  return value.slice(value.lastIndexOf('/') + 1);
}

/**
 * Rewrites inline images, wiki embeds and reference-style image definitions whose
 * local basename is present in the mapping. Unrelated Markdown stays untouched.
 */
export function rewriteLocalAssetReferences(
  markdown: string,
  mapping: ReadonlyMap<string, string>,
  hrefFor: (fileName: string) => string,
  onRewrite?: (originalFileName: string, renamedFileName: string) => void,
): string {
  const isExternalScheme = (target: string): boolean => /^(?:data|https?|blob|javascript|file|content):/i.test(target);
  const rewriteInline = (match: string, inlineTarget: string | undefined, wikiTarget: string | undefined): string => {
    const rawTarget = (inlineTarget ?? wikiTarget ?? '').trim();
    if (!rawTarget || isExternalScheme(rawTarget)) return match;
    const originalFileName = assetTargetFileName(rawTarget);
    const renamed = mapping.get(originalFileName);
    if (!renamed) return match;
    onRewrite?.(originalFileName, renamed);
    const href = hrefFor(renamed);
    if (inlineTarget !== undefined) {
      const open = match.indexOf('](');
      if (open < 0) return match;
      const start = open + 2;
      if (inlineTarget.startsWith('<') && inlineTarget.endsWith('>')) {
        return `${match.slice(0, start)}<${href}>${match.slice(start + inlineTarget.length)}`;
      }
      const at = match.indexOf(inlineTarget, start);
      if (at < 0) return match;
      return `${match.slice(0, at)}${href}${match.slice(at + inlineTarget.length)}`;
    }
    return `![[${href}]]`;
  };
  let rewritten = markdown.replace(IMAGE_REF_RE, rewriteInline);
  const replacements: Array<{ start: number; end: number; value: string }> = [];
  for (const definition of findReferenceDestinations(rewritten)) {
    const target = definition.target.trim();
    if (!target || isExternalScheme(target)) continue;
    const originalFileName = assetTargetFileName(target);
    const renamed = mapping.get(originalFileName);
    if (!renamed) continue;
    onRewrite?.(originalFileName, renamed);
    replacements.push({ start: definition.start, end: definition.end, value: hrefFor(renamed) });
  }
  for (let index = replacements.length - 1; index >= 0; index--) {
    const replacement = replacements[index];
    rewritten = rewritten.slice(0, replacement.start) + replacement.value + rewritten.slice(replacement.end);
  }
  return rewritten;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '').replace(/^.*base64,/, '');
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  return new Uint8Array(Buffer.from(clean, 'base64'));
}

export function decodeDataUri(uri: string): { mimeType: string; bytes: Uint8Array } | null {
  const match = /^data:([a-z0-9.+/-]+)(;base64)?,([\s\S]*)$/i.exec(uri);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const body = match[3];
  try {
    const bytes = match[2] ? base64ToBytes(body) : new TextEncoder().encode(decodeURIComponent(body));
    return { mimeType, bytes };
  } catch {
    return null;
  }
}

export function toSafeBlob(bytes: Uint8Array, mimeType: string): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy.buffer], { type: mimeType });
}

export function mimeToDocxImageType(mime: string, fileName: string): 'png' | 'jpg' | 'gif' | 'bmp' | null {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase();
  const m = mime.toLowerCase();
  if (m === 'image/png' || ext === 'png') return 'png';
  if (m === 'image/jpeg' || m === 'image/jpg' || ext === 'jpg' || ext === 'jpeg') return 'jpg';
  if (m === 'image/gif' || ext === 'gif') return 'gif';
  if (m === 'image/bmp' || ext === 'bmp') return 'bmp';
  return null;
}

export function extensionForMime(mimeType: string, fileName: string): string {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase().replace('jpeg', 'jpg');
  if (['png', 'jpg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) return ext;
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/svg+xml': 'svg',
  };
  return map[mimeType.toLowerCase()] ?? 'png';
}

export function readImageDimensions(bytes: Uint8Array, mimeType: string): { width: number; height: number } | null {
  try {
    // PNG IHDR
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0) return { width, height };
    }
    // GIF
    if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const width = view.getUint16(6, true);
      const height = view.getUint16(8, true);
      if (width > 0 && height > 0) return { width, height };
    }
    // JPEG SOF
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) { offset++; continue; }
        const marker = bytes[offset + 1];
        const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
        if (marker >= 0xc0 && marker <= 0xc3) {
          const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
          const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
          if (width > 0 && height > 0) return { width, height };
        }
        if (length < 2) break;
        offset += 2 + length;
      }
    }
    void mimeType;
  } catch {
    return null;
  }
  return null;
}

async function findAssetRecord(adapter: StorageAdapter, relativePath: string): Promise<AssetRecord | null> {
  const fileName = relativePath.split('/').pop() ?? relativePath;
  if (adapter.getAssetByRelativePath) {
    const direct = await adapter.getAssetByRelativePath(relativePath).catch(() => null);
    if (direct) return direct;
    const short = await adapter.getAssetByRelativePath(fileName).catch(() => null);
    if (short) return short;
  }
  if (adapter.listAssets) {
    const all = await adapter.listAssets().catch(() => [] as AssetRecord[]);
    return all.find((a) => a.fileName === fileName || a.relativePath === relativePath) ?? null;
  }
  return null;
}

async function readAssetRecordBytes(adapter: StorageAdapter, asset: AssetRecord | null, relativePath: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  if (asset && adapter.readAssetBlob) {
    const blob = await adapter.readAssetBlob(asset.id).catch(() => null);
    if (blob) {
      try {
        const bytes = await blobToUint8Array(blob);
        if (bytes.byteLength > 0 || asset.sizeBytes === 0) {
          return { bytes, mimeType: blob.type || asset.mimeType || 'image/png' };
        }
      } catch {
        // Fall through to resolveAssetUrl.
      }
    }
  }
  // Fallback: resolveAssetUrl (data:, blob: or local capacitor URL) - never fetch remote origins.
  try {
    const url = await adapter.resolveAssetUrl(relativePath);
    const data = decodeDataUri(url);
    if (data) return data;
    if (url.startsWith('blob:')) {
      const res = await fetch(url);
      const buf = await res.arrayBuffer();
      return { bytes: new Uint8Array(buf), mimeType: res.headers.get('content-type') || asset?.mimeType || 'image/png' };
    }
  } catch {
    return null;
  }
  return null;
}

/** Reads and freezes all local image references for an export snapshot. */
export async function captureAssetsForMarkdown(
  adapter: StorageAdapter,
  markdown: string,
  warnings: string[],
  signal?: AbortSignal,
): Promise<ExportAssetSnapshot[]> {
  const refs = extractLocalAssetReferences(markdown);
  const snapshots: ExportAssetSnapshot[] = [];
  for (const ref of refs) {
    if (signal?.aborted) throw new ExportError('EXPORT_ABORTED', 'Asset capture aborted');
    const asset = await findAssetRecord(adapter, ref.relativePath);
    const loaded = await readAssetRecordBytes(adapter, asset, ref.relativePath);
    if (!loaded) {
      warnings.push(`图片资源缺失或不可读，已跳过内嵌: ${ref.fileName}`);
      continue;
    }
    const hash = await sha256Hex(loaded.bytes);
    if (asset?.contentHash && asset.contentHash !== hash) {
      warnings.push(`图片资源哈希与索引不一致（按实际字节导出）: ${ref.fileName}`);
    }
    const base64 = bytesToBase64(loaded.bytes);
    const mimeType = (loaded.mimeType || 'image/png').split(';')[0].trim().toLowerCase();
    // Only raster image data URIs are permitted in offline HTML; SVG is never passed raw.
    const safeMime = /^image\/(?:png|jpeg|webp|gif)$/i.test(mimeType) ? mimeType : 'image/png';
    snapshots.push({
      reference: ref.reference,
      relativePath: ref.relativePath,
      fileName: ref.fileName,
      assetId: asset?.id ?? null,
      mimeType: safeMime,
      contentHash: hash,
      sizeBytes: loaded.bytes.byteLength,
      base64,
      dataUri: `data:${safeMime};base64,${base64}`,
    });
  }
  return snapshots;
}
