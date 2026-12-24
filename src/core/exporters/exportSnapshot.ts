import { getStorageAdapter } from '../../platform';
import type { SaveCoordinator, StorageAdapter, ThemeMode } from '../../platform/types';
import { getSaveCoordinator } from '../saveCoordinator';
import { sha256Hex } from '../hash';
import { extractTitle } from '../metrics';
import { captureAssetsForMarkdown } from './exportAssets';
import {
  ExportError,
  sanitizeDownloadFileName,
  throwIfAborted,
  type ExportArtifact,
  type NoteExportSnapshot,
} from './exportTypes';

export interface LockSnapshotOptions {
  storageAdapter?: StorageAdapter;
  coordinator?: Pick<SaveCoordinator, 'getLiveSnapshot'> | null;
  theme?: ThemeMode;
  signal?: AbortSignal;
}

function resolveCoordinator(options: LockSnapshotOptions): Pick<SaveCoordinator, 'getLiveSnapshot'> | null {
  if (options.coordinator !== undefined) return options.coordinator;
  try {
    return getSaveCoordinator();
  } catch {
    return null;
  }
}

/**
 * Locks an immutable export snapshot at click time.
 *
 * - Content is taken from SaveCoordinator.getLiveSnapshot() first (covers dirty
 *   in-memory typing that has not hit disk yet); falls back to authoritative storage.
 * - Asset bytes are read and Base64-encoded into the snapshot immediately, so
 *   subsequent edits, asset GC or notebook moves cannot mutate the in-flight export.
 */
export async function lockNoteExportSnapshot(
  noteId: string,
  options: LockSnapshotOptions = {},
): Promise<NoteExportSnapshot> {
  throwIfAborted(options.signal);
  const adapter = options.storageAdapter ?? getStorageAdapter();
  const coordinator = resolveCoordinator(options);
  // Read live fields synchronously: even the first metadata query yields to new input.
  const lockedAt = Date.now();
  const current = coordinator?.getLiveSnapshot(noteId);
  const live = current ? { ...current } : null;
  const [metas, notebooks] = await Promise.all([
    adapter.listNotes({ includeTrashed: true }),
    adapter.listNotebooks(),
  ]);
  throwIfAborted(options.signal);
  const found = metas.find((m) => m.id === noteId);
  if (!found) throw new ExportError('NOTE_NOT_FOUND', 'Target note was not found', { noteIdHash: noteId.slice(0, 8) });

  const content = live ? live.content : await adapter.readNoteContent(noteId);
  const warnings: string[] = [];
  const [contentHash, assets] = await Promise.all([
    sha256Hex(content),
    captureAssetsForMarkdown(adapter, content, warnings, options.signal),
  ]);
  throwIfAborted(options.signal);

  const meta = Object.freeze({ ...found, title: live ? extractTitle(content, found.title) : found.title });
  const notebook = notebooks.find((n) => n.id === found.notebookId);
  const frozenAssets = Object.freeze(
    assets.map((asset) => Object.freeze({ ...asset })),
  );

  return Object.freeze({
    noteId: found.id,
    content,
    contentHash,
    revision: live ? live.revision : found.committedRevision,
    committedRevision: found.committedRevision,
    fromLiveMemory: live !== null,
    lockedAt,
    warnings: Object.freeze(warnings),
    meta,
    notebook: notebook ? Object.freeze({ ...notebook }) : null,
    theme: options.theme ?? 'cobalt',
    assets: frozenAssets,
  });
}

export const createExportSnapshot = lockNoteExportSnapshot;

export function stripMarkdownExtension(title: string): string {
  return title.replace(/\.md(?:own)?$/i, '').trim();
}

export function buildNoteExportFileName(title: string, ext: string): string {
  const base = sanitizeDownloadFileName(stripMarkdownExtension(title) || '未命名文稿', 'note');
  const cleanExt = ext.replace(/^\./, '');
  return `${base}.${cleanExt}`;
}

/** Markdown export is byte-for-byte verbatim (preserves YAML frontmatter, CRLF, comments). */
export function exportMarkdownFromSnapshot(snapshot: NoteExportSnapshot): ExportArtifact {
  return {
    format: 'markdown',
    fileName: buildNoteExportFileName(snapshot.meta.title, 'md'),
    mimeType: 'text/markdown;charset=utf-8',
    data: snapshot.content,
    warnings: [...(snapshot.warnings ?? [])],
    revision: snapshot.revision,
    contentHash: snapshot.contentHash,
  };
}

export async function exportNoteMarkdown(
  noteId: string,
  options: LockSnapshotOptions = {},
): Promise<ExportArtifact> {
  const snapshot = await lockNoteExportSnapshot(noteId, options);
  return exportMarkdownFromSnapshot(snapshot);
}

/** Converts a locked asset list into a lookup map by canonical relativePath and fileName. */
export function buildSnapshotAssetResolver(snapshot: NoteExportSnapshot) {
  const byFileName = new Map<string, string>();
  for (const asset of snapshot.assets) {
    byFileName.set(asset.fileName.toLowerCase(), asset.dataUri);
    byFileName.set(asset.relativePath.toLowerCase(), asset.dataUri);
  }
  return (path: string): string | undefined => {
    const normalized = path.trim().replace(/^\.\//, '');
    const idx = normalized.lastIndexOf('assets/');
    const rel = (idx >= 0 ? normalized.slice(idx) : normalized).toLowerCase();
    const fileName = rel.split('/').pop() ?? '';
    return byFileName.get(rel) ?? byFileName.get(fileName) ?? byFileName.get(`assets/${fileName}`);
  };
}
