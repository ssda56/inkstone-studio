import type { Table } from 'dexie';
import { sha256Hex } from '../core/hash';
import { collectTagRecords } from '../core/frontmatter';
import { assertDatabaseWritable, type InkstoneDatabase } from './db';
import type {
  AssetRecord,
  CommitNoteIndexPayload,
  NoteAssetRecord,
  NoteMeta,
  NoteTagRecord,
  NotebookRecord,
  PendingWriteRecord,
  RecoveryDraft,
  SnapshotRecord,
  StartupRecoveryItem,
  StartupRecoveryOptions,
  StartupRecoveryReport,
  TagSource,
} from './types';

export const INBOX_NOTEBOOK_ID = 'inbox';
export const INBOX_NOTEBOOK_NAME = '收件箱';
export const VAULT_ROOT = 'inkstone-vault';
export const ASSETS_ROOT = `${VAULT_ROOT}/assets`;
export const DEFAULT_MAX_AUTO_SNAPSHOTS = 10;
export const AUTO_SNAPSHOT_INTERVAL_MS = 2 * 60 * 1000;

export function createUuid(): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isSafeSlug(slug: string): boolean {
  return /^[\p{L}\p{N}_-]+$/u.test(slug) && slug !== '.' && slug !== '..';
}

export function slugifyNotebookName(name: string, id: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[\\/:*?"<>|.\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  const candidate = base && isSafeSlug(base) ? base : `nb-${id.slice(0, 8)}`;
  return candidate;
}

export function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, '').replace(/\s+/g, '-').toLowerCase();
}

export function isSafeRelativeVaultPath(path: string): boolean {
  if (!path || path.includes('\\') || path.startsWith('/') || /^[a-zA-Z]:/.test(path)) return false;
  const parts = path.split('/');
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

export class NoteContentReadError extends Error {
  readonly code = 'NOTE_CONTENT_UNAVAILABLE';
  constructor(readonly noteId: string, cause?: unknown) {
    super('Note content unavailable', { cause });
    this.name = 'NoteContentReadError';
  }
}

export async function pendingForSwap(db: InkstoneDatabase, noteId: string, path: string, hash: string) {
  const pending = await db.pending_writes.get(noteId);
  if (!pending) return undefined;
  const prefix = `${path}.tmp-`;
  if (pending.targetHash !== hash || !pending.tempPath.startsWith(prefix) ||
      !/^[a-zA-Z0-9_-]+$/.test(pending.tempPath.slice(prefix.length))) throw new Error('Invalid pending write');
  return pending;
}

export function tempPathForFile(filePath: string, suffix: string): string {
  if (!isSafeRelativeVaultPath(filePath)) {
    throw new Error('Unsafe note filePath');
  }
  const safeSuffix = suffix.replace(/[^a-zA-Z0-9_-]/g, '');
  return `${filePath}.tmp-${safeSuffix}`;
}

export function computeTextStats(plainText: string): { wordCount: number; readingMinutes: number } {
  const cjkCount = (plainText.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const latinWords = (plainText.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9_]+(?:'[A-Za-z]+)?/g) ?? []).length;
  const wordCount = cjkCount + latinWords;
  const readingMinutes = wordCount === 0 ? 0 : Math.max(1, Math.ceil(wordCount / 400));
  return { wordCount, readingMinutes };
}

export function toPlainText(markdown: string): string {
  return markdown
    .replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
    .replace(/(\*\*|__|\*\*|~~|\*|_|==)/g, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractInlineTags(markdown: string): string[] {
  const withoutFrontmatter = markdown.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '');
  const withoutCode = withoutFrontmatter.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');
  const tags = new Set<string>();
  const re = /(?:^|[\s\u3000(（])#([^#\s.,;:!?，。；：！？、（）()[\]【】{}"'`|/]{1,48})/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(withoutCode)) !== null) {
    const normalized = normalizeTag(match[1]);
    if (normalized && !/^\d+$/.test(normalized)) tags.add(normalized);
  }
  return Array.from(tags);
}

export function extractAssetRelativePaths(markdown: string): string[] {
  const paths = new Set<string>();
  const patterns = [/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, /!\[\[([^\]]+)\]\]/g];
  for (const re of patterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(markdown)) !== null) {
      const raw = match[1].trim().replace(/^\.\//, '');
      if (raw.startsWith('data:') || raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('blob:')) continue;
      const assetIdx = raw.indexOf('assets/');
      const rel = assetIdx >= 0 ? raw.slice(assetIdx) : raw;
      if (rel.startsWith(`${ASSETS_ROOT}/`) || rel.startsWith('assets/')) {
        paths.add(rel.startsWith('assets/') ? `${VAULT_ROOT}/${rel}` : rel);
      }
    }
  }
  return Array.from(paths);
}

export function rewriteAssetRelativePaths(content: string, fromPrefix: string, toPrefix: string): string {
  if (!content.includes(fromPrefix)) return content;
  return content.split(fromPrefix).join(toPrefix);
}

/** Rewrites any local assets/ references into canonical relative links for the given note filePath depth. */
export function normalizeNoteAssetLinks(content: string, noteFilePath: string): string {
  const depth = Math.max(1, noteFilePath.split('/').length - 1);
  const relPrefix = Array.from({ length: depth }, () => '..').join('/') + '/assets/';
  const replacements: string[] = [];
  const re = /!?\[[^\]]*\]\(([^)\s]+)(\s+"[^"]*")?\)|!\[\[([^\]]+)\]\]/g;
  let match: RegExpExecArray | null;
  let lastIndex = 0;
  while ((match = re.exec(content)) !== null) {
    const target = (match[1] ?? match[3] ?? '').trim();
    if (!target || target.startsWith('data:') || target.startsWith('http://') || target.startsWith('https://') || target.startsWith('blob:')) continue;
    const assetIdx = target.indexOf('assets/');
    const fileName = (assetIdx >= 0 ? target.slice(assetIdx + 7) : target).split('/').pop() ?? '';
    if (!fileName || /[^a-zA-Z0-9._-]/.test(fileName)) continue;
    if (assetIdx < 0 && !target.endsWith(fileName)) continue;
    const nextTarget = `${relPrefix}${fileName}`;
    const replaced = match[1] !== undefined
      ? match[0].replace(match[1], nextTarget)
      : '![' + '[' + nextTarget + ']]';
    replacements.push(content.slice(lastIndex, match.index) + replaced);
    lastIndex = match.index + match[0].length;
  }
  replacements.push(content.slice(lastIndex));
  return replacements.join('');
}

export interface ParsedNoteBody {
  title: string;
  excerpt: string;
  plainText: string;
  wordCount: number;
  readingMinutes: number;
  inlineTags: string[];
}

export function parseNoteBody(content: string, fallbackTitle = '未命名文稿'): ParsedNoteBody {
  const bodyWithoutFm = content.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '');
  const h1Match = bodyWithoutFm.match(/^#\s+(.+)$/m);
  const firstNonEmpty = bodyWithoutFm.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
  const rawTitle = (h1Match?.[1] ?? firstNonEmpty ?? fallbackTitle).trim();
  const plainTitle = toPlainText(rawTitle).slice(0, 120) || fallbackTitle;
  const plainText = toPlainText(content);
  const stats = computeTextStats(plainText);
  return {
    title: plainTitle,
    excerpt: plainText.slice(0, 160),
    plainText,
    wordCount: stats.wordCount,
    readingMinutes: stats.readingMinutes,
    inlineTags: extractInlineTags(content),
  };
}

export function normalizeTagRecords(noteId: string, tags: NoteTagRecord[]): NoteTagRecord[] {
  const map = new Map<string, { tag: string; sources: Set<TagSource> }>();
  for (const item of tags) {
    const tag = normalizeTag(item.tag);
    if (!tag) continue;
    const entry = map.get(tag) ?? { tag, sources: new Set<TagSource>() };
    entry.sources.add(item.source);
    map.set(tag, entry);
  }
  return Array.from(map.values()).map(({ tag, sources }) => {
    let source: TagSource;
    if (sources.has('both') || (sources.has('yaml') && sources.has('inline'))) source = 'both';
    else if (sources.has('yaml')) source = 'yaml';
    else source = 'inline';
    return { id: `${noteId}::${tag}`, noteId, tag, source };
  });
}

export async function resolveAssetIdsForContent(db: InkstoneDatabase, content: string): Promise<string[]> {
  const paths = extractAssetRelativePaths(content);
  const ids = new Set<string>();
  for (const p of paths) {
    const fileName = p.split('/').pop() ?? '';
    const candidates = [p, p.replace(`${VAULT_ROOT}/`, ''), `assets/${fileName}`, `${ASSETS_ROOT}/${fileName}`];
    let found: AssetRecord | undefined;
    for (const rel of candidates) {
      found = await db.assets.where('relativePath').equals(rel).first();
      if (found) break;
    }
    if (!found && fileName) {
      found = await db.assets.where('fileName').equals(fileName).first();
    }
    if (found) ids.add(found.id);
  }
  return Array.from(ids);
}

export function parseAssetRefsJson(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
    return [];
  } catch {
    return [];
  }
}

export async function applyCommitIndexTx(db: InkstoneDatabase, payload: CommitNoteIndexPayload): Promise<void> {
  const maxAuto = payload.maxAutoSnapshots ?? DEFAULT_MAX_AUTO_SNAPSHOTS;
  const normalizedTags = normalizeTagRecords(payload.note.id, payload.tags);
  const now = Date.now();
  await db.transaction(
    'rw',
    db.notes,
    db.note_tags,
    db.note_assets,
    db.snapshots,
    db.note_contents,
    async () => {
      const existing = await db.notes.get(payload.note.id);
      if (existing && payload.note.committedRevision < existing.committedRevision) {
        throw new Error(`Stale commit rejected for note (${existing.committedRevision} > ${payload.note.committedRevision})`);
      }
      await db.notes.put({ ...payload.note });
      await db.note_tags.where('noteId').equals(payload.note.id).delete();
      if (normalizedTags.length > 0) await db.note_tags.bulkPut(normalizedTags);

      const uniqueAssetIds = Array.from(new Set(payload.assetIds));
      const desiredAssetSet = new Set(uniqueAssetIds);
      const existingLinks = await db.note_assets.where('noteId').equals(payload.note.id).toArray();
      for (const link of existingLinks) {
        if (!desiredAssetSet.has(link.assetId)) await db.note_assets.delete(link.id);
      }
      const linksToPut: NoteAssetRecord[] = [];
      for (const assetId of uniqueAssetIds) {
        if (!existingLinks.some((l) => l.assetId === assetId)) {
          linksToPut.push({ id: `${payload.note.id}::${assetId}`, noteId: payload.note.id, assetId, updatedAt: now });
        }
      }
      if (linksToPut.length > 0) await db.note_assets.bulkPut(linksToPut);

      if (payload.snapshot) {
        await db.snapshots.put(payload.snapshot);
      }
      const allSnapshots = await db.snapshots.where('noteId').equals(payload.note.id).toArray();
      const autoSnapshots = allSnapshots
        .filter((s) => s.reason === 'auto')
        .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      const toDelete = autoSnapshots.slice(Math.max(0, maxAuto));
      if (toDelete.length > 0) await db.snapshots.bulkDelete(toDelete.map((s) => s.id));
    },
  );
}

export function snapshotReferencesAsset(asset: AssetRecord, snapshots: SnapshotRecord[]): boolean {
  for (const snap of snapshots) {
    const refs = parseAssetRefsJson(snap.assetRefsJson);
    if (refs.includes(asset.id) || refs.includes(asset.relativePath) || refs.includes(asset.fileName)) return true;
    if (snap.assetRefsJson.includes(asset.id)) return true;
  }
  return false;
}

/**
 * Runs inside a Dexie RW transaction over assets/note_assets/asset_blobs/snapshots.
 * Deletes metadata/blob rows for truly unreferenced assets and returns records whose physical files may be removed.
 */
export async function collectUnreferencedAssetsInTx(
  db: InkstoneDatabase,
  candidateAssetIds: string[],
): Promise<AssetRecord[]> {
  const allCandidates = candidateAssetIds.length === 0
    ? (await db.assets.toArray()).map((a) => a.id)
    : candidateAssetIds;
  const uniqueCandidates = Array.from(new Set(allCandidates.filter(Boolean)));
  if (uniqueCandidates.length === 0) return [];
  const snapshots = await db.snapshots.toArray();
  const removable: AssetRecord[] = [];
  for (const assetId of uniqueCandidates) {
    const asset = await db.assets.get(assetId);
    if (!asset) continue;
    const linkCount = await db.note_assets.where('assetId').equals(assetId).count();
    if (linkCount > 0) continue;
    if (snapshotReferencesAsset(asset, snapshots)) continue;
    await db.assets.delete(assetId);
    await db.asset_blobs.delete(assetId);
    removable.push(asset);
  }
  return removable;
}

export async function ensureInboxNotebook(db: InkstoneDatabase): Promise<NotebookRecord> {
  const existing = await db.notebooks.get(INBOX_NOTEBOOK_ID);
  if (existing) return existing;
  const now = Date.now();
  const inbox: NotebookRecord = {
    id: INBOX_NOTEBOOK_ID,
    name: INBOX_NOTEBOOK_NAME,
    slug: 'inbox',
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  };
  await db.notebooks.put(inbox);
  return inbox;
}

export function makeTempRelativePath(noteId: string): string {
  return `${VAULT_ROOT}/notebooks/inbox/.staging-${noteId}-${createUuid().slice(0, 8)}.tmp`;
}

/** Result of reading a staged temp file. `{ status: 'missing' }` must only be returned when absence is confirmed. */
export type TempReadResult = string | null | { status: 'missing' };

export interface StartupRecoveryReadError {
  noteId: string;
  tempPath: string;
  stage: PendingWriteRecord['stage'];
  message: string;
}

/** Startup report carrying temp-read failures that left their pending row and temp file untouched. */
export interface StartupRecoveryReportWithErrors extends StartupRecoveryReport {
  readErrors: StartupRecoveryReadError[];
}

export interface RecoveryStorageHooks {
  readDiskContent(noteId: string): Promise<string | null>;
  /**
   * Returns staged bytes when readable. Return `{ status: 'missing' }` only for confirmed absence.
   * Legacy `null` and rejected reads are unknown failures (native adapters collapse I/O errors to
   * null), so recovery keeps the pending row and temp file rather than risking data loss.
   */
  readTempContent?(tempPath: string): Promise<TempReadResult>;
  cleanupTempFile(tempPath: string): Promise<void>;
  listLeftoverTempPaths(): Promise<string[]>;
  writeContentForIndexRepair(noteId: string, content: string, hash: string): Promise<void>;
  createConflictCopy(meta: NoteMeta, draftContent: string): Promise<string>;
}

/**
 * Implements ARCHITECTURE.md §2.2 startup recovery order:
 * 1. pending_writes & leftover .tmp files (repair index if disk already swapped; otherwise clean temp & preserve draft).
 * 2. recovery_drafts: dedupe if hash matches disk; auto-recover (mark dirty, never silent disk overwrite) if baseHash matches;
 *    otherwise keep both disk version and a durable conflict copy without overwriting disk.
 */
export async function runStartupRecoveryForAdapter(
  db: InkstoneDatabase,
  hooks: RecoveryStorageHooks,
  options?: StartupRecoveryOptions,
): Promise<StartupRecoveryReportWithErrors> {
  const items: StartupRecoveryItem[] = [];
  const readErrors: StartupRecoveryReadError[] = [];
  const handledTempPaths = new Set<string>();

  const pendingWrites = await db.pending_writes.orderBy('startedAt').toArray();
  for (const pending of pendingWrites) {
    handledTempPaths.add(pending.tempPath);
    const meta = await db.notes.get(pending.noteId);
    const diskContent = meta ? await hooks.readDiskContent(pending.noteId) : null;
    const diskHash = diskContent !== null ? await sha256Hex(diskContent) : null;

    if (meta && diskContent !== null && diskHash === pending.targetHash) {
      const parsed = parseNoteBody(diskContent);
      const repaired: NoteMeta = {
        ...meta,
        title: parsed.title || meta.title,
        excerpt: parsed.excerpt,
        plainText: parsed.plainText,
        wordCount: parsed.wordCount,
        readingMinutes: parsed.readingMinutes,
        contentHash: pending.targetHash,
        committedRevision: Math.max(meta.committedRevision, pending.targetRevision),
        updatedAt: Date.now(),
      };
      // Rebuild note_tags from the authoritative body alone (YAML + inline), never merging
      // stale pre-crash rows: removed tags must disappear and YAML-only tags must appear,
      // matching SaveCoordinator's normal commit path (collectTagRecords). applyCommitIndexTx
      // replaces all existing note_tags rows for this note inside one transaction.
      const tags = collectTagRecords(meta.id, diskContent);
      const assetIds = Array.from(new Set(await resolveAssetIdsForContent(db, diskContent)));
      await applyCommitIndexTx(db, {
        note: repaired,
        tags,
        assetIds,
      });
      await hooks.writeContentForIndexRepair(pending.noteId, diskContent, pending.targetHash);
      await db.pending_writes.delete(pending.noteId);
      await hooks.cleanupTempFile(pending.tempPath).catch(() => undefined);
      await clearRecoveryDraftConditional(db.recovery_drafts, pending.noteId, pending.targetRevision);
      items.push({ noteId: pending.noteId, action: 'index_repaired' });
    } else {
      // Target .md not updated: salvage temp content into recovery_drafts if it matches targetHash and no newer draft exists.
      if (meta && pending.tempPath) {
        const salvage = await salvageTempIntoDraft(db, hooks, pending.noteId, pending.tempPath, pending.targetHash, pending.targetRevision, pending.baseHash);
        if (salvage.kind === 'salvaged') {
          await hooks.cleanupTempFile(pending.tempPath).catch(() => undefined);
        } else if (salvage.kind === 'unreadable') {
          // Unknown read failure: keep both the pending row and the temp file. handledTempPaths
          // also blocks the orphan sweep below; the next startup gets another chance to salvage.
          readErrors.push({ noteId: pending.noteId, tempPath: pending.tempPath, stage: pending.stage, message: salvage.message });
          continue;
        } else if (pending.stage !== 'prepared' || diskContent === null) {
          // Non-prepared stages may still own the only copy of the swap; never clear them here.
          continue;
        } else if (salvage.kind === 'corrupt') {
          // Read succeeded but hash differs: confirmed unusable temp for a prepared row. The
          // original manuscript and its index are untouched; only the bad temp + row are cleaned.
          await hooks.cleanupTempFile(pending.tempPath).catch(() => undefined);
        }
        // Confirmed missing prepared temp: nothing to salvage, so the stale reservation can go.
      } else {
        await hooks.cleanupTempFile(pending.tempPath).catch(() => undefined);
      }
      await db.pending_writes.delete(pending.noteId);
    }
  }

  // Clean orphan leftover .tmp files (not associated with an in-flight pending_writes row).
  const leftovers = await hooks.listLeftoverTempPaths().catch(() => [] as string[]);
  for (const tmpPath of leftovers) {
    if (!handledTempPaths.has(tmpPath)) {
      await hooks.cleanupTempFile(tmpPath).catch(() => undefined);
    }
  }

  const drafts = await db.recovery_drafts.orderBy('updatedAt').toArray();
  for (const draft of drafts) {
    const meta = await db.notes.get(draft.noteId);
    if (!meta) {
      await clearRecoveryDraftConditional(db.recovery_drafts, draft.noteId, draft.revision);
      continue;
    }
    const diskContent = await hooks.readDiskContent(draft.noteId);
    const diskHash = diskContent !== null ? await sha256Hex(diskContent) : null;
    const currentDraft = await db.recovery_drafts.get(draft.noteId);
    if (!currentDraft || currentDraft.revision !== draft.revision || currentDraft.contentHash !== draft.contentHash) {
      continue; // A newer draft arrived during recovery checks.
    }

    if (diskHash !== null && draft.contentHash === diskHash) {
      await clearRecoveryDraftConditional(db.recovery_drafts, draft.noteId, draft.revision);
      items.push({ noteId: draft.noteId, action: 'draft_deduplicated' });
    } else if (diskHash !== null && draft.baseHash === diskHash) {
      if (options?.onAutoRecoverDraft) {
        await options.onAutoRecoverDraft(draft.noteId, draft, meta);
      }
      items.push({ noteId: draft.noteId, action: 'draft_recovered' });
    } else {
      // Ambiguous baseHash: never overwrite disk. Preserve a durable conflict copy once (idempotent).
      const settingKey = `conflict_copy:${draft.noteId}`;
      let copyNoteId: string | undefined;
      const prev = await db.settings.get(settingKey);
      if (prev) {
        try {
          const parsed = JSON.parse(prev.valueJson) as { copyNoteId?: string; draftHash?: string };
          if (parsed.draftHash === draft.contentHash && parsed.copyNoteId && (await db.notes.get(parsed.copyNoteId))) {
            copyNoteId = parsed.copyNoteId;
          }
        } catch {
          // Ignore malformed previous setting.
        }
      }
      if (!copyNoteId) {
        copyNoteId = await hooks.createConflictCopy(meta, draft.content);
        await db.settings.put({
          key: settingKey,
          valueJson: JSON.stringify({ copyNoteId, draftHash: draft.contentHash }),
          updatedAt: Date.now(),
        });
      }
      if (options?.onConflictDraft) {
        await options.onConflictDraft(draft.noteId, draft, meta, copyNoteId);
      }
      items.push({ noteId: draft.noteId, action: 'conflict_needs_user' });
    }
  }

  return { items, readErrors };
}

async function clearRecoveryDraftConditional(
  table: Table<RecoveryDraft, string>,
  noteId: string,
  maxRevision: number,
): Promise<void> {
  await table.db.transaction('rw', [table], async () => {
    const existing = await table.get(noteId);
    if (existing && existing.revision <= maxRevision) {
      await table.delete(noteId);
    }
  });
}

type TempSalvageResult =
  | { kind: 'salvaged' }
  | { kind: 'missing' }
  | { kind: 'corrupt' }
  | { kind: 'unreadable'; message: string };

function describeTempReadFailure(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string' && error.trim()) return error;
  return 'Temp content read failed';
}

async function salvageTempIntoDraft(
  db: InkstoneDatabase,
  hooks: RecoveryStorageHooks,
  noteId: string,
  tempPath: string,
  expectedHash: string,
  targetRevision: number,
  baseHash: string,
): Promise<TempSalvageResult> {
  const tempReader = hooks.readTempContent;
  if (!tempReader) return { kind: 'unreadable', message: 'Temp content reader unavailable' };
  let raw: TempReadResult;
  try {
    raw = await tempReader(tempPath);
  } catch (error) {
    return { kind: 'unreadable', message: describeTempReadFailure(error) };
  }
  // Legacy adapters return null for both ENOENT and swallowed native I/O errors; never
  // interpret that ambiguous result as confirmed absence.
  if (raw === null) return { kind: 'unreadable', message: 'Temp content read returned no data (not confirmed missing)' };
  if (typeof raw !== 'string') {
    if (raw && typeof raw === 'object' && raw.status === 'missing') return { kind: 'missing' };
    return { kind: 'unreadable', message: 'Temp content read returned an unsupported result' };
  }
  if ((await sha256Hex(raw)) !== expectedHash) return { kind: 'corrupt' };
  const existing = await db.recovery_drafts.get(noteId);
  if (!existing || existing.revision <= targetRevision) {
    const draft: RecoveryDraft = {
      noteId,
      content: raw,
      contentHash: expectedHash,
      baseHash,
      revision: targetRevision,
      updatedAt: Date.now(),
    };
    await db.recovery_drafts.put(draft);
  }
  return { kind: 'salvaged' };
}

export function guardWritable(db: InkstoneDatabase, extraReadOnly?: boolean): void {
  assertDatabaseWritable(db);
  if (extraReadOnly) {
    throw new Error('StorageAdapter is in read-only safe mode');
  }
}

export async function sortNotebookRecords(db: InkstoneDatabase): Promise<NotebookRecord[]> {
  return db.notebooks.orderBy('sortOrder').toArray();
}
/** Reads a Blob into bytes across browser, Android WebView and jsdom environments (FileReader fallback). */
export async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  if (blob instanceof Uint8Array) return blob;
  if (blob instanceof ArrayBuffer) return new Uint8Array(blob);
  if (typeof blob.arrayBuffer === 'function') {
    try {
      return new Uint8Array(await blob.arrayBuffer());
    } catch {
      // Fall through to stream/FileReader.
    }
  }
  if (typeof blob.stream === 'function') {
    const reader = (blob.stream() as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  if (blob && typeof FileReader !== 'undefined') {
    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read Blob'));
        reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
        reader.readAsArrayBuffer(blob);
      });
    } catch {
      // Fall through to JSON-like fallback for environments with non-native Blob.
    }
  }
  throw new Error('Unsupported binary blob input');
}