import { getStorageAdapter, type StorageAdapter } from '../platform';
import type {
  AssetRecord,
  NoteMeta,
  NoteQueryFilter,
  NoteTagRecord,
  NotebookRecord,
  PendingWriteRecord,
  RecoveryDraft,
  SaveNoteResult,
  SnapshotReason,
  SnapshotRecord,
  TagSource,
} from '../platform/types';
import { InkstoneSaveCoordinator, getSaveCoordinator } from './saveCoordinator';
import {
  addYamlTags as addYamlTagsToMarkdown,
  collectTagRecords,
  findInlineTagOccurrences,
  getYamlTags,
  normalizeTagList,
  normalizeTagName,
  parseFrontmatter,
  removeInlineTagAt,
  removeYamlTag as removeYamlTagFromMarkdown,
  setYamlTags as setYamlTagsInMarkdown,
  type InlineTagOccurrence,
} from './frontmatter';
import { extractHeadings } from './metrics';

export interface CreateNoteOptions {
  title?: string;
  content?: string;
}

export interface TagSummary {
  tag: string;
  count: number;
  yamlCount: number;
  inlineCount: number;
  bothCount: number;
  noteIds: string[];
}

export interface TagRemovalPlan {
  tag: string;
  source: TagSource | null;
  sources: TagSource[];
  yamlPresent: boolean;
  inlineOccurrences: InlineTagOccurrence[];
  requiresInlineConfirmation: boolean;
}

export interface RemoveTagOptions {
  /** Defaults to true when the tag exists in YAML. Explicit false keeps it. */
  removeYaml?: boolean;
  /** Must be explicitly chosen for inline/both tags. */
  removeInline?: boolean;
  /** Required (true) whenever inline text will be edited. */
  confirmed?: boolean;
  /** Optional single occurrence; omitted removes all confirmed occurrences. */
  occurrence?: InlineTagOccurrence;
}

export class InlineTagConfirmationRequiredError extends Error {
  readonly code = 'INLINE_TAG_CONFIRMATION_REQUIRED';
  readonly plan: TagRemovalPlan;

  constructor(plan: TagRemovalPlan, message = 'Inline tag changes require locating the tag and explicit user confirmation') {
    super(message);
    this.name = 'InlineTagConfirmationRequiredError';
    this.plan = plan;
  }
}

/**
 * Thrown instead of running a destructive permanent delete when the vault is
 * not provably stable. The adapter couples note-row deletion with an internal
 * asset GC, so the only safe option is to defer the whole operation.
 */
export class VaultCleanupDeferredError extends Error {
  readonly code = 'VAULT_CLEANUP_DEFERRED';
  constructor(message = '保存、读取或恢复稿尚未稳定，已暂缓永久删除以避免丢失共享图片；请稍后重试') {
    super(message);
    this.name = 'VaultCleanupDeferredError';
  }
}

export function buildTagRemovalPlan(content: string, rawTag: string): TagRemovalPlan {
  const tag = normalizeTagName(rawTag);
  const yamlPresent = normalizeTagList(getYamlTags(content)).includes(tag);
  const inlineOccurrences = findInlineTagOccurrences(content).filter((occurrence) => occurrence.tag === tag);
  const inlinePresent = inlineOccurrences.length > 0;
  const sources: TagSource[] = [];
  if (yamlPresent) sources.push('yaml');
  if (inlinePresent) sources.push('inline');
  const source: TagSource | null = yamlPresent && inlinePresent ? 'both' : yamlPresent ? 'yaml' : inlinePresent ? 'inline' : null;
  return {
    tag,
    source,
    sources,
    yamlPresent,
    inlineOccurrences,
    requiresInlineConfirmation: inlinePresent,
  };
}

function cleanTitle(title: string): string {
  return title.replace(/[\r\n]+/g, ' ').trim();
}

/** Replaces the first H1 or prepends one after frontmatter, preserving other content. */
export function replaceNoteTitle(markdown: string, title: string): string {
  const nextTitle = cleanTitle(title);
  if (!nextTitle) throw new Error('Title cannot be empty');
  const h1 = extractHeadings(markdown).find((heading) => heading.level === 1);
  if (h1) return markdown.slice(0, h1.from) + '# ' + nextTitle + markdown.slice(h1.to);
  const parsed = parseFrontmatter(markdown);
  const body = markdown.slice(parsed.bodyOffset).replace(/^\r?\n+/, '');
  const prefix = markdown.slice(0, parsed.bodyOffset);
  if (!body.trim()) return prefix + '# ' + nextTitle + '\n';
  return prefix + '# ' + nextTitle + '\n\n' + body;
}

/** Builds a markdown image reference relative to the note's current file path. */
export function buildAssetMarkdownRef(noteFilePath: string, assetOrFileName: AssetRecord | string, alt = '图片'): string {
  const fileName = typeof assetOrFileName === 'string' ? assetOrFileName : assetOrFileName.fileName;
  const depth = Math.max(1, noteFilePath.split('/').length - 1);
  const prefix = Array.from({ length: depth }, () => '..').join('/');
  return '![' + alt + '](' + prefix + '/assets/' + fileName + ')';
}

function extensionFor(file: Blob, explicit?: string): string {
  if (explicit) {
    const cleaned = explicit.trim().toLowerCase().replace(/^\./, '').replace(/[^a-z0-9]/g, '');
    if (cleaned) return cleaned === 'jpeg' ? 'jpg' : cleaned;
  }
  const name = (file as File).name;
  if (typeof name === 'string' && name.includes('.')) {
    const fromName = name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (fromName) return fromName === 'jpeg' ? 'jpg' : fromName;
  }
  const byMime: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
  };
  return byMime[file.type] ?? 'png';
}

/**
 * Domain service for notebooks, notes, dual-source tags, shared assets and
 * history. Every body mutation delegates to SaveCoordinator; only non-body
 * metadata operations call the StorageAdapter directly after flushing.
 */
export class VaultService {
  readonly adapter: StorageAdapter;
  readonly coordinator: InkstoneSaveCoordinator;

  constructor(adapter: StorageAdapter = getStorageAdapter(), coordinator?: InkstoneSaveCoordinator) {
    this.adapter = adapter;
    this.coordinator = coordinator ?? (adapter === getStorageAdapter() ? getSaveCoordinator() : new InkstoneSaveCoordinator(adapter));
  }

  /* --------------------------- Notebooks --------------------------- */

  listNotebooks(): Promise<NotebookRecord[]> {
    return this.adapter.listNotebooks();
  }

  createNotebook(name: string, color?: string): Promise<NotebookRecord> {
    return this.adapter.createNotebook(name, color);
  }

  renameNotebook(id: string, name: string): Promise<void> {
    return this.adapter.renameNotebook(id, name);
  }

  async deleteNotebook(id: string, moveNotesToInbox = true): Promise<void> {
    if (id === 'inbox') throw new Error('Inbox notebook cannot be deleted');
    const notes = await this.adapter.listNotes({ notebookId: id, includeTrashed: true });
    if (moveNotesToInbox) {
      // Move each note through the coordinator-held path so live edits can never
      // race the coordinate change; the adapter then only has to drop the
      // empty notebook row.
      for (const note of notes) await this.moveNote(note.id, 'inbox');
    } else {
      for (const note of notes) await this.permanentlyDeleteNote(note.id);
    }
    await this.adapter.deleteNotebook(id, moveNotesToInbox);
  }

  /* ----------------------------- Notes ----------------------------- */

  listNotes(filter?: NoteQueryFilter): Promise<NoteMeta[]> {
    return this.adapter.listNotes(filter);
  }

  async getNoteMeta(noteId: string): Promise<NoteMeta | null> {
    const notes = await this.adapter.listNotes({ includeTrashed: true });
    return notes.find((note) => note.id === noteId) ?? null;
  }

  getNote(noteId: string): Promise<NoteMeta | null> {
    return this.getNoteMeta(noteId);
  }

  /**
   * Creates a blank note through the adapter bootstrap, then applies any
   * initial body/title through SaveCoordinator.applyExternalMutation.
   */
  async createNote(notebookId: string, initialContentOrOptions: string | CreateNoteOptions = ''): Promise<NoteMeta> {
    const options: CreateNoteOptions = typeof initialContentOrOptions === 'string'
      ? { content: initialContentOrOptions }
      : initialContentOrOptions;
    let content = options.content ?? '';
    const title = options.title ? cleanTitle(options.title) : '';
    if (title) {
      const hasH1 = extractHeadings(content).some((heading) => heading.level === 1);
      if (!hasH1) {
        content = content.trim().length > 0 ? '# ' + title + '\n\n' + content.replace(/^\r?\n+/, '') : '# ' + title + '\n';
      }
    }
    const meta = await this.adapter.createNote(notebookId, '');
    if (content.length > 0) {
      await this.coordinator.applyExternalMutation(meta.id, () => content, 'replace');
    }
    return (await this.getNoteMeta(meta.id)) ?? meta;
  }

  async renameNote(noteId: string, title: string): Promise<SaveNoteResult> {
    return this.coordinator.applyExternalMutation(noteId, (current) => replaceNoteTitle(current, title), 'replace');
  }

  /** Latest body: the live coordinator snapshot when present, otherwise disk. */
  async readLiveContent(noteId: string): Promise<string> {
    const live = this.coordinator.getLiveSnapshot(noteId);
    if (live) return live.content;
    return this.readPersistedContent(noteId);
  }

  readNoteContent(noteId: string): Promise<string> {
    return this.readLiveContent(noteId);
  }

  /**
   * Reads the durable body. Failures propagate and are reported to the
   * coordinator so a later blank/stale editor cannot auto-save over the note
   * and vault-wide GC/snapshot operations are blocked until a read succeeds.
   */
  async readPersistedContent(noteId: string): Promise<string> {
    try {
      const content = await this.adapter.readNoteContent(noteId);
      this.coordinator.reportLoadSuccess(noteId, content);
      return content;
    } catch (error) {
      this.coordinator.reportLoadFailure(noteId, error);
      throw error;
    }
  }

  async replaceContent(noteId: string, content: string): Promise<SaveNoteResult> {
    return this.coordinator.applyExternalMutation(noteId, () => content, 'replace');
  }

  /**
   * Structural metadata operations run under the coordinator's per-note hold:
   * pending edits are flushed first, no commit can start while the adapter
   * changes coordinates, and text typed meanwhile stays live in the original
   * coordinator and is committed only after the hold releases using the fresh
   * filePath/notebook. Bodies are never rewritten here.
   */
  async moveNote(noteId: string, targetNotebookId: string): Promise<void> {
    await this.coordinator.runExclusive(noteId, async () => {
      await this.adapter.moveNote(noteId, targetNotebookId);
      await this.coordinator.refreshNoteMeta(noteId);
    });
  }

  async setPinned(noteId: string, isPinned: boolean): Promise<void> {
    if (typeof this.adapter.setNotePinned !== 'function') throw new Error('StorageAdapter does not support pinning');
    await this.coordinator.runExclusive(noteId, async () => {
      await this.adapter.setNotePinned!(noteId, isPinned);
      await this.coordinator.refreshNoteMeta(noteId).catch(() => null);
    });
  }

  async trashNote(noteId: string): Promise<void> {
    await this.coordinator.runExclusive(noteId, async () => {
      await this.adapter.trashNote(noteId);
      await this.coordinator.refreshNoteMeta(noteId);
    });
  }

  async restoreNote(noteId: string): Promise<void> {
    await this.coordinator.runExclusive(noteId, async () => {
      await this.adapter.restoreNote(noteId);
      await this.coordinator.refreshNoteMeta(noteId).catch(() => null);
    });
  }

  /**
   * Permanently removes a note. The adapter deletes its note_assets links and
   * snapshots, then GCs candidate assets internally. Because that internal GC
   * cannot be given a protection set, the whole delete is deferred unless the
   * vault is provably stable: every other live edit flushed, no IME
   * composition, no save/retry/draft in flight, no unreadable note, no pending
   * write (including an in-progress import) and no unresolved recovery draft.
   */
  async permanentlyDeleteNote(noteId: string): Promise<void> {
    await this.assertStableBeforePermanentDelete();
    await this.adapter.permanentlyDeleteNote(noteId);
    this.coordinator.releaseNote(noteId);
  }

  deleteNotePermanently(noteId: string): Promise<void> {
    return this.permanentlyDeleteNote(noteId);
  }

  async emptyTrash(): Promise<void> {
    const trashed = await this.adapter.listNotes({ onlyTrashed: true, includeTrashed: true });
    for (const note of trashed) {
      await this.permanentlyDeleteNote(note.id);
    }
  }

  /* ----------------------------- Tags ------------------------------ */

  async getNoteTags(noteId: string, content?: string): Promise<NoteTagRecord[]> {
    const body = content ?? (await this.readLiveContent(noteId));
    return collectTagRecords(noteId, body);
  }

  /** Aggregates YAML + inline tags across active notes without trusting stale indexes. */
  async listTags(options: { includeTrashed?: boolean } = {}): Promise<TagSummary[]> {
    const notes = await this.adapter.listNotes({ includeTrashed: options.includeTrashed ?? false });
    const map = new Map<string, TagSummary>();
    for (const note of notes) {
      let content: string;
      try {
        const live = this.coordinator.getLiveSnapshot(note.id);
        content = live ? live.content : await this.adapter.readNoteContent(note.id);
      } catch {
        continue;
      }
      for (const record of collectTagRecords(note.id, content)) {
        let summary = map.get(record.tag);
        if (!summary) {
          summary = { tag: record.tag, count: 0, yamlCount: 0, inlineCount: 0, bothCount: 0, noteIds: [] };
          map.set(record.tag, summary);
        }
        summary.count += 1;
        summary.noteIds.push(note.id);
        if (record.source === 'yaml') summary.yamlCount += 1;
        else if (record.source === 'inline') summary.inlineCount += 1;
        else {
          summary.bothCount += 1;
          summary.yamlCount += 1;
          summary.inlineCount += 1;
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-Hans-CN'));
  }

  getAllTags(options: { includeTrashed?: boolean } = {}): Promise<TagSummary[]> {
    return this.listTags(options);
  }

  async getTagRemovalPlan(noteId: string, tag: string): Promise<TagRemovalPlan> {
    return buildTagRemovalPlan(await this.readLiveContent(noteId), tag);
  }

  async locateInlineTags(noteId: string, tag?: string): Promise<InlineTagOccurrence[]> {
    const content = await this.readLiveContent(noteId);
    const occurrences = extractInlineTagOccurrencesSafe(content);
    if (!tag) return occurrences;
    const target = normalizeTagName(tag);
    return occurrences.filter((occurrence) => occurrence.tag === target);
  }

  setYamlTags(noteId: string, tags: Iterable<string>): Promise<SaveNoteResult> {
    const list = normalizeTagList(tags);
    return this.coordinator.applyExternalMutation(noteId, (current) => setYamlTagsInMarkdown(current, list), 'tags');
  }

  addYamlTags(noteId: string, tags: Iterable<string>): Promise<SaveNoteResult> {
    const additions = normalizeTagList(tags);
    return this.coordinator.applyExternalMutation(noteId, (current) => addYamlTagsToMarkdown(current, additions), 'tags');
  }

  addYamlTag(noteId: string, tag: string): Promise<SaveNoteResult> {
    return this.addYamlTags(noteId, [tag]);
  }

  removeYamlTag(noteId: string, tag: string): Promise<SaveNoteResult> {
    return this.coordinator.removeYamlTag(noteId, tag);
  }

  async removeInlineTag(
    noteId: string,
    occurrence: InlineTagOccurrence,
    confirmed: boolean,
  ): Promise<SaveNoteResult> {
    if (confirmed !== true) throw new Error('Inline tag removal requires explicit user confirmation');
    return this.coordinator.applyExternalMutation(noteId, (current) => removeInlineTagAt(current, occurrence), 'tags');
  }

  /**
   * Source-aware tag removal. For inline or dual-source tags the caller first
   * obtains the located occurrences from getTagRemovalPlan(), confirms with the
   * user, then passes removeInline: true and confirmed: true (optionally one
   * occurrence). YAML-only removal keeps every other YAML field and comment.
   */
  async removeTag(noteId: string, rawTag: string, options: RemoveTagOptions = {}): Promise<SaveNoteResult> {
    const target = normalizeTagName(rawTag);
    return this.coordinator.applyExternalMutation(noteId, (current) => {
      const plan = buildTagRemovalPlan(current, target);
      if (!plan.source) return current;
      if (plan.inlineOccurrences.length > 0) {
        if (options.removeInline === undefined) {
          throw new InlineTagConfirmationRequiredError(plan);
        }
        if (options.removeInline && options.confirmed !== true) {
          throw new InlineTagConfirmationRequiredError(plan, 'Removing an inline #tag from the body requires explicit confirmation');
        }
      }
      let next = current;
      if (options.removeInline && plan.inlineOccurrences.length > 0) {
        let targets = plan.inlineOccurrences;
        if (options.occurrence) {
          const chosen = targets.find(
            (item) => item.from === options.occurrence!.from && item.to === options.occurrence!.to && item.tag === plan.tag,
          );
          if (!chosen) throw new Error('Inline tag location is stale; locate and confirm again');
          targets = [chosen];
        }
        // Remove from the end so earlier UTF-16 offsets remain valid.
        for (const occurrence of [...targets].sort((a, b) => b.from - a.from)) {
          next = removeInlineTagAt(next, occurrence);
        }
      }
      const removeYaml = options.removeYaml ?? plan.yamlPresent;
      if (removeYaml && plan.yamlPresent) next = removeYamlTagFromMarkdown(next, plan.tag);
      return next;
    }, 'tags');
  }

  /* ---------------------------- Assets ----------------------------- */

  async saveImageAsset(noteId: string, file: Blob, ext?: string): Promise<AssetRecord> {
    return this.adapter.saveImageAsset(noteId, file, extensionFor(file, ext));
  }

  insertImage(noteId: string, file: Blob, ext?: string): Promise<AssetRecord> {
    return this.saveImageAsset(noteId, file, ext);
  }

  async imageMarkdown(noteId: string, asset: AssetRecord, alt = '图片'): Promise<string> {
    const meta = await this.getNoteMeta(noteId);
    if (!meta) throw new Error('Note not found: ' + noteId);
    return buildAssetMarkdownRef(meta.filePath, asset, alt);
  }

  resolveAssetUrl(relativePath: string): Promise<string> {
    return this.adapter.resolveAssetUrl(relativePath);
  }

  listAssets(): Promise<AssetRecord[]> {
    return typeof this.adapter.listAssets === 'function' ? this.adapter.listAssets() : Promise.resolve([]);
  }

  /**
   * Vault-wide asset GC. Passing [] scans every asset. Before any physical
   * cleanup: await coordinator.flushAll and refuse to run while anything can
   * still change (dirty/composing/saving/retry/unreadable/pending writes or an
   * import in flight). Protected ids are then recomputed from every note body
   * (live coordinator text or disk), recovery drafts, snapshots, and the
   * adapter re-checks note_assets links and snapshots inside its delete
   * transaction. Unsafe state returns 0 instead of risking a referenced image.
   */
  async cleanupUnreferencedAssets(candidateAssetIds: string[] = []): Promise<number> {
    return this.runGcSafely(candidateAssetIds);
  }

  gcUnreferencedAssets(candidateAssetIds: string[] = []): Promise<number> {
    return this.cleanupUnreferencedAssets(candidateAssetIds);
  }

  private async assertStableBeforePermanentDelete(): Promise<void> {
    let settled: PromiseSettledResult<SaveNoteResult>[];
    try {
      settled = await this.coordinator.flushAll('manual');
    } catch {
      throw new VaultCleanupDeferredError();
    }
    if (settled.some((result) => result.status === 'rejected') || this.coordinator.hasUnsettledWork()) {
      throw new VaultCleanupDeferredError();
    }
    let pending: PendingWriteRecord[];
    let drafts: RecoveryDraft[];
    try {
      pending = await this.adapter.listPendingWrites();
      drafts = await this.adapter.listAllRecoveryDrafts();
    } catch {
      throw new VaultCleanupDeferredError();
    }
    if (pending.length > 0 || drafts.length > 0 || this.coordinator.hasUnsettledWork()) {
      throw new VaultCleanupDeferredError();
    }
  }

  private async runGcSafely(requested: string[]): Promise<number> {
    if (this.adapter.isReadOnly) return 0;
    let settled: PromiseSettledResult<SaveNoteResult>[];
    try {
      settled = await this.coordinator.flushAll('manual');
    } catch {
      return 0;
    }
    if (settled.some((result) => result.status === 'rejected')) return 0;
    if (this.coordinator.hasUnsettledWork()) return 0;
    let candidates: string[] | null;
    try {
      candidates = await this.buildGcCandidatePlan(requested);
    } catch {
      return 0;
    }
    if (!candidates) return 0;
    // Final synchronous stability check before the adapter's delete transaction.
    if (this.coordinator.hasUnsettledWork()) return 0;
    if (candidates.length === 0) return 0;
    return this.adapter.gcUnreferencedAssets(candidates);
  }

  /**
   * Returns the ids that may be physically removed, or null when the vault is
   * not provably stable. Every await after the first flush is followed by
   * another stability/reference check so a keystroke, undo, import or read
   * failure racing the scan can only skip cleanup, never authorize a delete.
   */
  private async buildGcCandidatePlan(requested: string[]): Promise<string[] | null> {
    if (typeof this.adapter.listAssets !== 'function') return null;
    const notes = await this.adapter.listNotes({ includeTrashed: true });
    const assets = await this.adapter.listAssets();
    const pending = await this.adapter.listPendingWrites();
    if (pending.length > 0) return null;
    const drafts = await this.adapter.listAllRecoveryDrafts();
    const snapshots = typeof this.adapter.listAllSnapshots === 'function' ? await this.adapter.listAllSnapshots() : [];
    if (this.coordinator.hasUnsettledWork()) return null;

    const assetIds = new Set(assets.map((asset) => asset.id));
    const byFileName = new Map<string, string>();
    const byRelativePath = new Map<string, string>();
    const protectedIds = new Set<string>();
    for (const asset of assets) {
      byFileName.set(asset.fileName, asset.id);
      byRelativePath.set(asset.relativePath, asset.id);
    }
    const protectContent = (content: string | null | undefined): void => {
      if (!content) return;
      for (const fileName of extractAssetFileNames(content)) {
        const id = byFileName.get(fileName) ?? byRelativePath.get('assets/' + fileName);
        if (id) protectedIds.add(id);
      }
    };
    const protectSnapshot = (snapshot: SnapshotRecord): void => {
      for (const ref of parseAssetRefArray(snapshot.assetRefsJson)) {
        if (assetIds.has(ref)) {
          protectedIds.add(ref);
          continue;
        }
        const id = byRelativePath.get(ref) ?? byFileName.get(ref.split('/').pop() ?? ref);
        if (id) protectedIds.add(id);
      }
      protectContent(snapshot.content);
    };

    for (const draft of drafts) protectContent(draft.content);
    for (const snapshot of snapshots) protectSnapshot(snapshot);

    for (const note of notes) {
      const live = this.coordinator.getLiveSnapshot(note.id);
      if (live) {
        protectContent(live.content);
        continue;
      }
      let content: string;
      try {
        content = await this.adapter.readNoteContent(note.id);
      } catch {
        // A body that cannot be read may still reference any asset: never GC.
        return null;
      }
      protectContent(content);
    }

    // Late arrivals while bodies were being scanned: pending writes (an import
    // or commit in flight) make the plan unsafe; new drafts/snapshots must
    // contribute their references before anything is deleted.
    const latePending = await this.adapter.listPendingWrites();
    if (latePending.length > 0) return null;
    const lateSnapshots = typeof this.adapter.listAllSnapshots === 'function' ? await this.adapter.listAllSnapshots() : [];
    for (const snapshot of lateSnapshots) protectSnapshot(snapshot);
    const lateDrafts = await this.adapter.listAllRecoveryDrafts();
    for (const draft of lateDrafts) protectContent(draft.content);
    if (this.coordinator.hasUnsettledWork()) return null;

    const requestedUnique = Array.from(new Set(requested.filter(Boolean)));
    const candidates = requestedUnique.length > 0 ? requestedUnique : assets.map((asset) => asset.id);
    return candidates.filter((id) => assetIds.has(id) && !protectedIds.has(id));
  }

  /* -------------------------- Snapshots ---------------------------- */

  listSnapshots(noteId: string): Promise<SnapshotRecord[]> {
    return this.adapter.listSnapshots(noteId);
  }

  async getSnapshot(snapshotId: string): Promise<SnapshotRecord | null> {
    if (typeof this.adapter.getSnapshot !== 'function') throw new Error('StorageAdapter does not support snapshots');
    return this.adapter.getSnapshot(snapshotId);
  }

  createSnapshot(noteId: string, reason: SnapshotReason = 'manual'): Promise<SnapshotRecord> {
    return this.coordinator.createSnapshot(noteId, reason);
  }

  rollbackToSnapshot(noteId: string, snapshotId: string): Promise<SaveNoteResult> {
    return this.coordinator.rollbackToSnapshot(noteId, snapshotId);
  }

  restoreSnapshot(noteId: string, snapshotId: string): Promise<SaveNoteResult> {
    return this.coordinator.rollbackToSnapshot(noteId, snapshotId);
  }

  async deleteSnapshot(snapshotId: string): Promise<void> {
    if (typeof this.adapter.deleteSnapshot !== 'function') throw new Error('StorageAdapter does not support snapshots');
    // Land live undo/text before history changes so references from the editor
    // are already committed links; if this cannot settle, GC below refuses.
    await this.coordinator.flushAll('manual').catch(() => []);
    await this.adapter.deleteSnapshot(snapshotId);
    // Deleting history may release the last reference to a shared image. The
    // same vault-wide gate as permanent delete decides whether GC is safe; an
    // unstable vault skips physical cleanup instead of deleting an image a
    // live undo or recovery draft is about to reference again.
    await this.runGcSafely([]).catch(() => 0);
  }
}

function extractInlineTagOccurrencesSafe(content: string): InlineTagOccurrence[] {
  return findInlineTagOccurrences(content);
}

function parseAssetRefArray(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Extracts local asset basenames from standard/wiki markdown image links.
 * Mirrors the coordinator's index-time resolver so GC protection sees exactly
 * the files a future commit would link.
 */
function extractAssetFileNames(content: string): string[] {
  const files = new Set<string>();
  const patterns = [/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, /!\[\[([^\]]+)\]\]/g];
  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      const raw = (match[1] ?? '').trim().replace(/^\.\//, '');
      if (!raw || raw.startsWith('data:') || raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('blob:')) continue;
      const assetIndex = raw.indexOf('assets/');
      if (assetIndex < 0 && !/\.(png|jpe?g|webp|gif|svg)$/i.test(raw)) continue;
      const after = assetIndex >= 0 ? raw.slice(assetIndex + 'assets/'.length) : raw;
      const fileName = after.split('/').pop() ?? '';
      if (fileName) files.add(fileName);
    }
  }
  return Array.from(files);
}

export function createVaultService(adapter: StorageAdapter = getStorageAdapter(), coordinator?: InkstoneSaveCoordinator): VaultService {
  return new VaultService(adapter, coordinator);
}

export const vaultService = new VaultService();
