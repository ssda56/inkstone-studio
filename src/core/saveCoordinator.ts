import { getStorageAdapter, createUuid, type StorageAdapter } from '../platform';
import type {
  NoteMeta,
  NoteTagRecord,
  PendingWriteRecord,
  RecoveryDraft,
  SaveNoteResult,
  SaveStage,
  SnapshotRecord,
  SnapshotReason,
  StartupRecoveryItem,
  StartupRecoveryOptions,
  StartupRecoveryReport,
  CommitNoteIndexPayload,
} from '../platform/types';
import { sha256Hex } from './hash';
import {
  collectTagRecords,
  getYamlTags,
  normalizeTagList,
  normalizeTagName,
  removeInlineTagAt,
  removeYamlTag as removeYamlTagFromMarkdown,
  setYamlTags as setYamlTagsInMarkdown,
  addYamlTags as addYamlTagsToMarkdown,
  type InlineTagOccurrence,
} from './frontmatter';
import { parseNoteMetrics } from './metrics';

export type FlushReason = 'auto' | 'manual' | 'switch' | 'background';
export type ExternalMutationReason = 'replace' | 'tags' | 'restore';
export type ErrorContext = 'save' | 'draft' | 'cleanup';

export interface SaveCoordinatorOptions {
  now?: () => number;
  draftDebounceMs?: number;
  draftMaxWaitMs?: number;
  saveDebounceMs?: number;
  saveMaxWaitMs?: number;
  autoSnapshotIntervalMs?: number;
  maxAutoSnapshots?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  onError?: (noteId: string, error: unknown, context: ErrorContext) => void;
}

export interface SaveStatusSnapshot {
  noteId: string;
  stage: SaveStage;
  revision: number;
  committedRevision: number;
  dirty: boolean;
  saving: boolean;
  error: string | null;
  /** True when the last body read failed; all persistence and GC paths are blocked until reload. */
  unreadable: boolean;
  updatedAt: number;
}

export interface ConflictInfo {
  noteId: string;
  draft: RecoveryDraft;
  meta: NoteMeta;
  copyNoteId?: string;
  detectedAt: number;
}

export type SaveStatusListener = (status: SaveStatusSnapshot) => void;

type TimerHandle = ReturnType<typeof setTimeout>;

interface NoteState {
  noteId: string;
  meta: NoteMeta | null;
  content: string | null;
  revision: number;
  revisionAnchored: boolean;
  committedRevision: number;
  /** Highest revision durably settled, including no-op saves. */
  settledRevision: number;
  diskHash: string | null;
  baseHash: string;
  dirty: boolean;
  stage: SaveStage;
  error: string | null;
  /** Body could not be read/loaded: never auto-save, flush, snapshot-overwrite or GC this note. */
  unreadable: boolean;
  loadError: string | null;
  composing: boolean;
  updatedAt: number;
  drain: Promise<SaveNoteResult> | null;
  /** Serializes every recovery-draft write for this note (timers and pre-commit barriers). */
  draftChain: Promise<void>;
  pendingDraftWrites: number;
  lastPersistedDraftRevision: number;
  lastPersistedDraftHash: string | null;
  lastPersistedDraftBaseHash: string | null;
  draftIdleTimer: TimerHandle | null;
  draftMaxTimer: TimerHandle | null;
  saveIdleTimer: TimerHandle | null;
  saveMaxTimer: TimerHandle | null;
  retryTimer: TimerHandle | null;
  retryAttempt: number;
  externalChain: Promise<void>;
  swappedHash: string | null;
  swappedRevision: number | null;
  pendingSnapshot: SnapshotRecord | null;
  pendingSnapshotForHash: string | null;
  lastResult: SaveNoteResult | null;
}

const DEFAULT_DRAFT_DEBOUNCE_MS = 800;
const DEFAULT_DRAFT_MAX_WAIT_MS = 3000;
const DEFAULT_SAVE_DEBOUNCE_MS = 2500;
const DEFAULT_SAVE_MAX_WAIT_MS = 15000;
const DEFAULT_AUTO_SNAPSHOT_INTERVAL_MS = 2 * 60 * 1000;
const DEFAULT_MAX_AUTO_SNAPSHOTS = 10;
const DEFAULT_RETRY_BASE_MS = 1000;
const DEFAULT_RETRY_MAX_MS = 30000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cloneDraft(draft: RecoveryDraft): RecoveryDraft {
  return { ...draft };
}

function cloneMeta(meta: NoteMeta): NoteMeta {
  return { ...meta };
}

/**
 * Single write path for note bodies.
 *
 * - Every note owns a serial drain loop; only one commit is in flight per note.
 * - Revisions are monotonic per note. A new coordinator starts above wall-clock
 *   time so revisions stay ahead of those committed by a previous process.
 * - Commit order: pending_writes -> temp/readback/swap -> index transaction ->
 *   clear pending -> clear drafts with revision <= committedRevision.
 * - Drafts are throttled at 800ms idle / 3s max; formal saves at 2500ms / 15s.
 * - A failed commit keeps the dirty body, persists a recovery draft, and retries.
 */
export class InkstoneSaveCoordinator {
  private readonly adapter: StorageAdapter;
  private readonly options: SaveCoordinatorOptions;
  private readonly states = new Map<string, NoteState>();
  private readonly loads = new Map<string, Promise<NoteState>>();
  private readonly conflicts = new Map<string, ConflictInfo>();
  private readonly listeners = new Set<SaveStatusListener>();
  /** Per-note structural mutex (move/pin/trash/restore): no commit may start while held. */
  private readonly holds = new Map<string, { waiters: Array<() => void> }>();
  private readonly holdIdleWaiters = new Map<string, Array<() => void>>();
  private lastIssuedRevision = 0;
  private recoveryPromise: Promise<StartupRecoveryReport> | null = null;

  constructor(adapter: StorageAdapter = getStorageAdapter(), options: SaveCoordinatorOptions = {}) {
    this.adapter = adapter;
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private createState(noteId: string, init: Partial<NoteState> = {}): NoteState {
    return {
      noteId,
      meta: null,
      content: null,
      revision: 0,
      revisionAnchored: false,
      committedRevision: 0,
      settledRevision: 0,
      diskHash: null,
      baseHash: '',
      dirty: false,
      stage: 'idle',
      error: null,
      unreadable: false,
      loadError: null,
      composing: false,
      updatedAt: this.now(),
      drain: null,
      draftChain: Promise.resolve(),
      pendingDraftWrites: 0,
      lastPersistedDraftRevision: 0,
      lastPersistedDraftHash: null,
      lastPersistedDraftBaseHash: null,
      draftIdleTimer: null,
      draftMaxTimer: null,
      saveIdleTimer: null,
      saveMaxTimer: null,
      retryTimer: null,
      retryAttempt: 0,
      externalChain: Promise.resolve(),
      swappedHash: null,
      swappedRevision: null,
      pendingSnapshot: null,
      pendingSnapshotForHash: null,
      lastResult: null,
      ...init,
    };
  }

  private allocateRevision(state: NoteState): number {
    let next: number;
    if (state.revisionAnchored) {
      next = Math.max(state.revision + 1, this.lastIssuedRevision + 1);
    } else {
      next = Math.max(state.revision + 1, this.now(), this.lastIssuedRevision + 1);
    }
    state.revision = next;
    state.revisionAnchored = true;
    this.lastIssuedRevision = Math.max(this.lastIssuedRevision, next);
    return next;
  }

  private statusOf(state: NoteState): SaveStatusSnapshot {
    return {
      noteId: state.noteId,
      stage: state.stage,
      revision: state.revision,
      committedRevision: state.committedRevision,
      dirty: state.dirty,
      saving: state.drain !== null,
      error: state.error,
      unreadable: state.unreadable,
      updatedAt: state.updatedAt,
    };
  }

  private emit(state: NoteState): void {
    const snapshot = this.statusOf(state);
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // UI listeners must never break a save.
      }
    }
  }

  private report(noteId: string, error: unknown, context: ErrorContext): void {
    try {
      this.options.onError?.(noteId, error, context);
    } catch {
      // Diagnostics callbacks are best-effort.
    }
  }

  subscribe(listener: SaveStatusListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /* ------------------------------------------------------------------ */
  /* Edit notifications and timers                                      */
  /* ------------------------------------------------------------------ */

  notifyChange(noteId: string, content: string, baseHash: string): number {
    if (!noteId) throw new Error('noteId is required');
    if (typeof content !== 'string') throw new Error('content must be a string');
    let state = this.states.get(noteId);
    if (!state) {
      state = this.createState(noteId, { baseHash: baseHash || '' });
      this.states.set(noteId, state);
    } else if (state.content === null && baseHash) {
      state.baseHash = state.baseHash || baseHash;
    }
    if (!state.baseHash && baseHash) state.baseHash = baseHash;
    if (state.unreadable) {
      // A note whose body failed to load must never be overwritten from a blank/stale editor.
      throw new Error('Note body is unavailable: ' + (state.loadError || 'read failed'));
    }
    const revision = this.allocateRevision(state);
    state.content = content;
    state.dirty = true;
    state.error = null;
    state.updatedAt = this.now();
    state.stage = state.drain ? 'saving' : 'dirty';
    this.clearRetryTimer(state);
    state.retryAttempt = 0;
    if (!state.composing) this.armTimers(state);
    this.emit(state);
    return revision;
  }

  private armTimers(state: NoteState): void {
    if (state.unreadable || state.composing || !state.dirty) return;
    const draftIdle = this.options.draftDebounceMs ?? DEFAULT_DRAFT_DEBOUNCE_MS;
    const draftMax = this.options.draftMaxWaitMs ?? DEFAULT_DRAFT_MAX_WAIT_MS;
    const saveIdle = this.options.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS;
    const saveMax = this.options.saveMaxWaitMs ?? DEFAULT_SAVE_MAX_WAIT_MS;
    if (state.draftIdleTimer !== null) clearTimeout(state.draftIdleTimer);
    state.draftIdleTimer = setTimeout(() => {
      state.draftIdleTimer = null;
      if (state.draftMaxTimer !== null) {
        clearTimeout(state.draftMaxTimer);
        state.draftMaxTimer = null;
      }
      this.fireDraft(state);
    }, draftIdle);
    if (state.draftMaxTimer === null) {
      state.draftMaxTimer = setTimeout(() => {
        state.draftMaxTimer = null;
        if (state.draftIdleTimer !== null) {
          clearTimeout(state.draftIdleTimer);
          state.draftIdleTimer = null;
        }
        this.fireDraft(state);
      }, draftMax);
    }
    if (state.saveIdleTimer !== null) clearTimeout(state.saveIdleTimer);
    state.saveIdleTimer = setTimeout(() => {
      state.saveIdleTimer = null;
      if (state.saveMaxTimer !== null) {
        clearTimeout(state.saveMaxTimer);
        state.saveMaxTimer = null;
      }
      this.fireFormalSave(state);
    }, saveIdle);
    if (state.saveMaxTimer === null) {
      state.saveMaxTimer = setTimeout(() => {
        state.saveMaxTimer = null;
        if (state.saveIdleTimer !== null) {
          clearTimeout(state.saveIdleTimer);
          state.saveIdleTimer = null;
        }
        this.fireFormalSave(state);
      }, saveMax);
    }
  }

  private fireDraft(state: NoteState): void {
    if (state.unreadable || state.composing || !state.dirty) return;
    this.persistDraft(state.noteId).catch((error) => this.report(state.noteId, error, 'draft'));
  }

  private fireFormalSave(state: NoteState): void {
    if (state.unreadable || state.composing || !state.dirty) return;
    this.startDrain(state, 'auto').catch(() => undefined);
  }

  private clearDraftTimers(state: NoteState): void {
    if (state.draftIdleTimer !== null) clearTimeout(state.draftIdleTimer);
    if (state.draftMaxTimer !== null) clearTimeout(state.draftMaxTimer);
    state.draftIdleTimer = null;
    state.draftMaxTimer = null;
  }

  private clearSaveTimers(state: NoteState): void {
    if (state.saveIdleTimer !== null) clearTimeout(state.saveIdleTimer);
    if (state.saveMaxTimer !== null) clearTimeout(state.saveMaxTimer);
    state.saveIdleTimer = null;
    state.saveMaxTimer = null;
  }

  private clearRetryTimer(state: NoteState): void {
    if (state.retryTimer !== null) clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }

  private clearAllTimers(state: NoteState): void {
    this.clearDraftTimers(state);
    this.clearSaveTimers(state);
    this.clearRetryTimer(state);
  }

  /**
   * Pauses draft/save timers while the editor reports an active IME
   * composition. Ending composition re-arms both pipelines for pending text.
   */
  setComposing(noteId: string, composing: boolean): void {
    let state = this.states.get(noteId);
    if (!state) {
      state = this.createState(noteId);
      this.states.set(noteId, state);
    }
    if (state.composing === composing) return;
    state.composing = composing;
    if (composing) {
      this.clearAllTimers(state);
    } else if (state.dirty) {
      if (state.retryAttempt > 0 && state.stage === 'error') {
        this.scheduleRetry(state);
      } else {
        this.armTimers(state);
      }
    }
    state.updatedAt = this.now();
    this.emit(state);
  }

  beginComposition(noteId: string): void {
    this.setComposing(noteId, true);
  }

  endComposition(noteId: string): void {
    this.setComposing(noteId, false);
  }

  /* ------------------------------------------------------------------ */
  /* Recovery drafts                                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Serializes every recovery-draft write for a note. Writes are monotonic:
   * an older revision can never overwrite a newer durable draft, and a draft
   * that belongs to an already-settled revision is never resurrected.
   */
  private enqueueDraftWrite(state: NoteState, draft: RecoveryDraft): Promise<void> {
    state.pendingDraftWrites += 1;
    const task = state.draftChain.then(async () => {
      if (draft.revision < state.lastPersistedDraftRevision) return;
      const same = draft.revision === state.lastPersistedDraftRevision
        && draft.contentHash === state.lastPersistedDraftHash
        && draft.baseHash === state.lastPersistedDraftBaseHash;
      if (same) return;
      if (state.committedRevision >= draft.revision || state.settledRevision >= draft.revision) return;
      await this.adapter.saveRecoveryDraft(draft);
      state.lastPersistedDraftRevision = draft.revision;
      state.lastPersistedDraftHash = draft.contentHash;
      state.lastPersistedDraftBaseHash = draft.baseHash;
      // A commit may have finished while this draft write was in flight.
      if (state.committedRevision >= draft.revision || state.settledRevision >= draft.revision) {
        try {
          await this.adapter.clearRecoveryDraftIfRevision(state.noteId, draft.revision);
        } catch (error) {
          this.report(state.noteId, error, 'cleanup');
        }
      }
    });
    state.draftChain = task.catch(() => undefined);
    return task.finally(() => {
      state.pendingDraftWrites = Math.max(0, state.pendingDraftWrites - 1);
    });
  }

  private async persistDraft(noteId: string): Promise<void> {
    const state = this.states.get(noteId);
    if (!state || state.unreadable || !state.dirty || state.content === null || state.composing) return;
    const content = state.content;
    const revision = state.revision;
    const baseHash = state.baseHash || state.diskHash || '';
    const contentHash = await sha256Hex(content);
    if (state.unreadable || state.composing || !state.dirty) return;
    if (state.committedRevision >= revision || state.settledRevision >= revision) return;
    const draft: RecoveryDraft = {
      noteId,
      content,
      contentHash,
      baseHash,
      revision,
      updatedAt: this.now(),
    };
    await this.enqueueDraftWrite(state, draft);
  }

  /**
   * Pre-commit write barrier: the exact target body/base/revision must be a
   * durable recovery draft before any pending row, temp file or formal swap is
   * touched. If this write fails the formal save is aborted, never attempted.
   */
  private async persistDraftForCommit(
    state: NoteState,
    targetContent: string,
    targetHash: string,
    targetRevision: number,
    baseHash: string,
  ): Promise<void> {
    const draft: RecoveryDraft = {
      noteId: state.noteId,
      content: targetContent,
      contentHash: targetHash,
      baseHash: baseHash || state.diskHash || '',
      revision: targetRevision,
      updatedAt: this.now(),
    };
    await this.enqueueDraftWrite(state, draft);
  }

  /* ------------------------------------------------------------------ */
  /* Commit pipeline                                                    */
  /* ------------------------------------------------------------------ */

  private unreadableError(state: NoteState): Error {
    return new Error('Note body is unavailable: ' + (state.loadError || state.error || 'read failed'));
  }

  private isHeld(noteId: string): boolean {
    return this.holds.has(noteId);
  }

  private acquireHold(noteId: string): Promise<void> {
    const existing = this.holds.get(noteId);
    if (!existing) {
      this.holds.set(noteId, { waiters: [] });
      return Promise.resolve();
    }
    return new Promise((resolve) => existing.waiters.push(resolve));
  }

  private releaseHold(noteId: string): void {
    const existing = this.holds.get(noteId);
    if (!existing) return;
    const next = existing.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.holds.delete(noteId);
    const idle = this.holdIdleWaiters.get(noteId);
    if (idle) {
      this.holdIdleWaiters.delete(noteId);
      for (const resolve of idle) resolve();
    }
  }

  private whenHoldIdle(noteId: string): Promise<void> {
    if (!this.holds.has(noteId)) return Promise.resolve();
    return new Promise((resolve) => {
      const list = this.holdIdleWaiters.get(noteId) ?? [];
      list.push(resolve);
      this.holdIdleWaiters.set(noteId, list);
    });
  }

  private startDrain(state: NoteState, reason: FlushReason): Promise<SaveNoteResult> {
    if (state.drain) return state.drain;
    if (state.unreadable) return Promise.reject(this.unreadableError(state));
    if (state.composing && state.dirty) {
      return Promise.reject(new Error('IME composition is active; wait for compositionend before saving'));
    }
    if (this.isHeld(state.noteId)) {
      return this.whenHoldIdle(state.noteId).then(() => {
        if (this.states.get(state.noteId) !== state) return this.currentResult(state);
        return this.startDrain(state, reason);
      });
    }
    return this.startDrainNow(state, reason);
  }

  private startDrainNow(state: NoteState, reason: FlushReason): Promise<SaveNoteResult> {
    if (state.drain) return state.drain;
    if (state.unreadable) return Promise.reject(this.unreadableError(state));
    if (!state.dirty || state.content === null) {
      return Promise.resolve(this.currentResult(state));
    }
    this.clearSaveTimers(state);
    this.clearRetryTimer(state);
    const tracked: Promise<SaveNoteResult> = this.runDrain(state, reason).finally(() => {
      if (state.drain === tracked) state.drain = null;
      this.emit(state);
    });
    state.drain = tracked;
    return tracked;
  }

  /**
   * Runs a structural metadata operation (move/pin/trash/restore) exclusively
   * for one note: pending edits are committed first, no new commit may start
   * while the task runs, and edits typed during the task stay live until the
   * hold is released. The next commit therefore resolves fresh file
   * coordinates and never writes a body to the path the move just left.
   */
  async runExclusive<T>(noteId: string, task: () => Promise<T>): Promise<T> {
    await this.acquireHold(noteId);
    try {
      let state = this.states.get(noteId);
      if (state?.drain) {
        try {
          await state.drain;
        } catch {
          // Re-checked below; a failed save leaves dirty state and is retried now.
        }
      }
      state = this.states.get(noteId);
      if (state?.unreadable) throw this.unreadableError(state);
      if (state && state.dirty && state.content !== null) {
        if (state.composing) throw new Error('IME composition is active; wait for compositionend before moving or updating this note');
        await this.startDrainNow(state, 'switch');
      }
      return await task();
    } finally {
      this.releaseHold(noteId);
      const state = this.states.get(noteId);
      if (state && !state.unreadable && !state.composing && state.dirty) {
        if (state.retryAttempt > 0 && state.stage === 'error') this.scheduleRetry(state);
        else this.armTimers(state);
      }
    }
  }

  private currentResult(state: NoteState): SaveNoteResult {
    if (state.lastResult && !state.dirty) return { ...state.lastResult, skippedNoop: true, snapshotCreated: false };
    return {
      noteId: state.noteId,
      committedRevision: state.committedRevision,
      contentHash: state.diskHash ?? state.meta?.contentHash ?? '',
      skippedNoop: true,
      snapshotCreated: false,
    };
  }

  private async runDrain(state: NoteState, reason: FlushReason): Promise<SaveNoteResult> {
    state.stage = 'saving';
    state.error = null;
    state.updatedAt = this.now();
    this.emit(state);
    let lastResult: SaveNoteResult | null = null;
    try {
      while (state.dirty && state.content !== null) {
        // Resolve metadata before locking the target. Cached metadata is kept in
        // sync after every commit and after vault move/refresh operations.
        const meta = await this.resolveMeta(state);
        if (!state.dirty || state.content === null) break;
        if (state.revision <= meta.committedRevision) {
          state.revision = meta.committedRevision + 1;
          state.revisionAnchored = true;
          this.lastIssuedRevision = Math.max(this.lastIssuedRevision, state.revision);
        }
        const targetContent = state.content;
        const targetRevision = state.revision;
        const targetBaseHash = state.baseHash || state.diskHash || meta.contentHash || '';
        const targetHash = await sha256Hex(targetContent);
        // Durable recovery copy FIRST. No pending row, temp file, swap or index
        // transaction is attempted unless this exact revision is recoverable.
        await this.persistDraftForCommit(state, targetContent, targetHash, targetRevision, targetBaseHash);
        if (state.unreadable) throw this.unreadableError(state);

        let nextMeta: NoteMeta;
        let result: SaveNoteResult;
        // A no-op may only be decided from the authoritative body + pending
        // journal, never from cached/index metadata alone. A failed index
        // transaction can leave the body at B while the index still describes
        // A; undoing to A then flushes A, which looks like a no-op against the
        // stale metadata even though the disk still holds B and a pending row
        // for B would be replayed as the winner on the next startup.
        let settledNoop = false;
        if (targetHash === meta.contentHash) {
          const diskContent = await this.adapter.readNoteContent(state.noteId);
          const diskHash = await sha256Hex(diskContent);
          const pendingWrites = await this.adapter.listPendingWrites();
          const hasPendingWrite = pendingWrites.some((item) => item.noteId === state.noteId);
          settledNoop = diskHash === targetHash && !hasPendingWrite;
        }
        if (settledNoop) {
          // No-op: the authoritative body holds exactly this text and no
          // pending row can override it. Never write, but still clear only
          // drafts whose revision has been reached.
          try {
            await this.adapter.clearRecoveryDraftIfRevision(state.noteId, targetRevision);
          } catch (error) {
            this.report(state.noteId, error, 'cleanup');
          }
          state.swappedHash = null;
          state.swappedRevision = null;
          state.pendingSnapshot = null;
          state.pendingSnapshotForHash = null;
          nextMeta = meta;
          result = {
            noteId: state.noteId,
            committedRevision: meta.committedRevision,
            contentHash: targetHash,
            skippedNoop: true,
            snapshotCreated: false,
          };
        } else {
          const committed = await this.commitOne(state, meta, targetContent, targetRevision, targetHash);
          nextMeta = committed.newMeta;
          result = committed.result;
        }

        state.meta = nextMeta;
        state.diskHash = targetHash;
        state.committedRevision = result.committedRevision;
        state.settledRevision = Math.max(state.settledRevision, targetRevision);
        state.baseHash = targetHash;
        state.lastResult = result;
        state.error = null;
        state.retryAttempt = 0;
        lastResult = result;
        const newer = state.revision > targetRevision || state.content !== targetContent;
        if (newer) {
          state.dirty = true;
          state.stage = 'saving';
          state.updatedAt = this.now();
          // A newer draft may already have been persisted while the older
          // commit was in flight. Refresh it through the serialized draft queue
          // so its baseHash points at the version just committed.
          if (!state.unreadable) {
            void this.persistDraft(state.noteId).catch((error) => this.report(state.noteId, error, 'draft'));
          }
          this.emit(state);
          continue;
        }
        state.dirty = false;
        state.stage = 'saved';
        state.updatedAt = this.now();
        this.clearAllTimers(state);
        this.emit(state);
        return result;
      }
      if (lastResult) return lastResult;
      const fallback = this.currentResult(state);
      if (state.dirty && state.content === null) {
        state.dirty = false;
        state.stage = 'saved';
        this.clearAllTimers(state);
        this.emit(state);
      }
      return fallback;
    } catch (error) {
      state.stage = 'error';
      state.error = errorText(error);
      state.dirty = state.content !== null;
      state.updatedAt = this.now();
      state.retryAttempt += 1;
      // Keep a recoverable copy as soon as a formal save fails. Failure to
      // write the draft itself is reported but never hides the original error.
      try {
        await this.persistDraft(state.noteId);
      } catch (draftError) {
        this.report(state.noteId, draftError, 'draft');
      }
      this.scheduleRetry(state);
      this.emit(state);
      this.report(state.noteId, error, 'save');
      void reason;
      throw error;
    }
  }

  private scheduleRetry(state: NoteState): void {
    if (state.unreadable || state.composing || !state.dirty) return;
    this.clearRetryTimer(state);
    const base = this.options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS;
    const max = this.options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_MS;
    const attempt = Math.max(0, state.retryAttempt - 1);
    const delay = Math.min(max, base * Math.pow(2, Math.min(attempt, 10)));
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (state.unreadable || !state.dirty || state.composing) return;
      this.startDrain(state, 'auto').catch(() => undefined);
    }, delay);
  }

  private async resolveMeta(state: NoteState): Promise<NoteMeta> {
    if (state.meta) return state.meta;
    const meta = await this.findMeta(state.noteId);
    if (!meta) throw new Error('Note not found: ' + state.noteId);
    state.meta = cloneMeta(meta);
    state.committedRevision = Math.max(state.committedRevision, meta.committedRevision);
    state.diskHash = state.diskHash ?? meta.contentHash;
    if (!state.baseHash) state.baseHash = meta.contentHash;
    return state.meta;
  }

  private async findMeta(noteId: string): Promise<NoteMeta | null> {
    const notes = await this.adapter.listNotes({ includeTrashed: true });
    const meta = notes.find((note) => note.id === noteId);
    return meta ? cloneMeta(meta) : null;
  }

  private makePendingRecord(
    noteId: string,
    targetRevision: number,
    targetHash: string,
    baseHash: string,
    tempBasePath: string,
    stage: PendingWriteRecord['stage'],
    startedAt: number,
  ): PendingWriteRecord {
    const suffix = String(targetRevision).replace(/[^a-zA-Z0-9_-]/g, '').slice(-24) || 'save';
    return {
      noteId,
      targetRevision,
      targetHash,
      baseHash,
      tempPath: tempBasePath + '.tmp-' + suffix,
      stage,
      startedAt,
    };
  }

  private async commitOne(
    state: NoteState,
    meta: NoteMeta,
    targetContent: string,
    targetRevision: number,
    targetHash: string,
  ): Promise<{ result: SaveNoteResult; newMeta: NoteMeta }> {
    const noteId = meta.id;
    const startedAt = this.now();
    const indexOnly = state.swappedHash === targetHash;
    let snapshot: SnapshotRecord | undefined =
      state.pendingSnapshot && state.pendingSnapshotForHash === targetHash ? state.pendingSnapshot : undefined;
    if (!indexOnly) {
      if (!snapshot) {
        snapshot = await this.maybeBuildAutoSnapshot(state, meta, startedAt);
        state.pendingSnapshot = snapshot ?? null;
        state.pendingSnapshotForHash = snapshot ? targetHash : null;
      }
      await this.adapter.putPendingWrite(
        this.makePendingRecord(noteId, targetRevision, targetHash, meta.contentHash, meta.filePath, 'prepared', startedAt),
      );
      await this.adapter.writeTempAndSwap(noteId, meta.filePath, targetContent, targetHash);
      state.swappedHash = targetHash;
      state.swappedRevision = targetRevision;
    }
    // From here on the target file (or Web note_contents record) holds the
    // complete new body. A crash before the index transaction is repaired on
    // startup from this pending_writes row.
    await this.adapter.putPendingWrite(
      this.makePendingRecord(noteId, targetRevision, targetHash, meta.contentHash, meta.filePath, 'file_swapped', startedAt),
    );
    const metrics = parseNoteMetrics(targetContent);
    const tags: NoteTagRecord[] = collectTagRecords(noteId, targetContent);
    const assetIds = await this.resolveAssetIds(targetContent);
    const newMeta: NoteMeta = {
      ...meta,
      title: metrics.title,
      excerpt: metrics.excerpt,
      plainText: metrics.plainText,
      wordCount: metrics.wordCount,
      readingMinutes: metrics.readingMinutes,
      contentHash: targetHash,
      committedRevision: targetRevision,
      updatedAt: this.now(),
    };
    const payload: CommitNoteIndexPayload = {
      note: newMeta,
      tags,
      assetIds,
      maxAutoSnapshots: this.options.maxAutoSnapshots ?? DEFAULT_MAX_AUTO_SNAPSHOTS,
      ...(snapshot ? { snapshot } : {}),
    };
    await this.adapter.commitNoteIndexTx(payload);
    const snapshotCreated = Boolean(snapshot);
    // Body + index are durable now. Cleanup failures are non-fatal: startup
    // recovery deduplicates drafts and pending rows by content hash.
    try {
      await this.adapter.clearPendingWrite(noteId);
    } catch (error) {
      this.report(noteId, error, 'cleanup');
    }
    try {
      await this.adapter.clearRecoveryDraftIfRevision(noteId, targetRevision);
    } catch (error) {
      this.report(noteId, error, 'cleanup');
    }
    state.swappedHash = null;
    state.swappedRevision = null;
    state.pendingSnapshot = null;
    state.pendingSnapshotForHash = null;
    return {
      newMeta,
      result: {
        noteId,
        committedRevision: targetRevision,
        contentHash: targetHash,
        skippedNoop: false,
        snapshotCreated,
      },
    };
  }

  private async maybeBuildAutoSnapshot(state: NoteState, meta: NoteMeta, now: number): Promise<SnapshotRecord | undefined> {
    const interval = this.options.autoSnapshotIntervalMs ?? DEFAULT_AUTO_SNAPSHOT_INTERVAL_MS;
    // Failing to read the previous body (or history) aborts the save: writing
    // the new body now could overwrite the only copy of the old version.
    const snapshots = await this.adapter.listSnapshots(meta.id);
    const auto = snapshots.filter((item) => item.reason === 'auto').sort((a, b) => b.createdAt - a.createdAt);
    if (auto.length > 0 && now - auto[0].createdAt < interval) return undefined;
    const oldContent = await this.adapter.readNoteContent(meta.id);
    if (oldContent === state.content) return undefined;
    const oldHash = await sha256Hex(oldContent);
    const assetIds = await this.resolveAssetIds(oldContent);
    return {
      id: createUuid(),
      noteId: meta.id,
      content: oldContent,
      contentHash: oldHash,
      assetRefsJson: JSON.stringify(assetIds),
      reason: 'auto',
      createdAt: now,
    };
  }

  private extractAssetFileNames(content: string): string[] {
    const files = new Set<string>();
    const patterns = [/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, /!\[\[([^\]]+)\]\]/g];
    for (const regex of patterns) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(content)) !== null) {
        const raw = (match[1] ?? '').trim().replace(/^\.\//, '');
        if (!raw || raw.startsWith('data:') || raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('blob:')) continue;
        const assetIndex = raw.indexOf('assets/');
        if (assetIndex < 0 && !raw.endsWith('.png') && !raw.endsWith('.jpg') && !raw.endsWith('.jpeg') && !raw.endsWith('.webp') && !raw.endsWith('.gif') && !raw.endsWith('.svg')) continue;
        const after = assetIndex >= 0 ? raw.slice(assetIndex + 'assets/'.length) : raw;
        const fileName = after.split('/').pop() ?? '';
        if (fileName) files.add(fileName);
      }
    }
    return Array.from(files);
  }

  private async resolveAssetIds(content: string): Promise<string[]> {
    const lookup = this.adapter.getAssetByRelativePath;
    if (!lookup) return [];
    const ids = new Set<string>();
    for (const fileName of this.extractAssetFileNames(content)) {
      try {
        const record = (await lookup.call(this.adapter, 'assets/' + fileName)) ?? (await lookup.call(this.adapter, fileName));
        if (record) ids.add(record.id);
      } catch {
        // Missing asset metadata must not block saving the note body.
      }
    }
    return Array.from(ids);
  }

  /* ------------------------------------------------------------------ */
  /* Public save / mutation API                                         */
  /* ------------------------------------------------------------------ */

  async flush(noteId: string, reason: FlushReason): Promise<SaveNoteResult> {
    const state = this.states.get(noteId);
    if (!state) {
      const meta = await this.findMeta(noteId);
      if (!meta) throw new Error('Note not found: ' + noteId);
      return {
        noteId,
        committedRevision: meta.committedRevision,
        contentHash: meta.contentHash,
        skippedNoop: true,
        snapshotCreated: false,
      };
    }
    if (state.unreadable) throw this.unreadableError(state);
    if (state.drain) return state.drain;
    if (state.composing && state.dirty) {
      throw new Error('IME composition is active; wait for compositionend before saving');
    }
    if (!state.dirty || state.content === null) return this.currentResult(state);
    return this.startDrain(state, reason);
  }

  /**
   * Flushes every pending note. Unreadable notes and notes with an active IME
   * composition are reported as rejected entries instead of being written
   * from partial/unknown content, so callers (GC, backup, background save)
   * can detect an unsafe vault state.
   */
  async flushAll(reason: FlushReason = 'background'): Promise<PromiseSettledResult<SaveNoteResult>[]> {
    const pending: Promise<SaveNoteResult>[] = [];
    for (const state of this.states.values()) {
      if (state.unreadable) {
        pending.push(Promise.reject(this.unreadableError(state)));
        continue;
      }
      if (state.composing && state.dirty && state.drain === null) {
        pending.push(Promise.reject(new Error('IME composition is active; note ' + state.noteId + ' was not flushed')));
        continue;
      }
      if (state.dirty || state.drain) pending.push(this.flush(state.noteId, reason));
    }
    return Promise.allSettled(pending);
  }

  private async ensureLoadedState(noteId: string): Promise<NoteState> {
    const existing = this.states.get(noteId);
    if (existing) {
      if (existing.unreadable) throw this.unreadableError(existing);
      return existing;
    }
    const loading = this.loads.get(noteId);
    if (loading) return loading;
    const promise = (async () => {
      let meta: NoteMeta | null;
      try {
        meta = await this.findMeta(noteId);
      } catch (error) {
        this.markUnreadable(noteId, error);
        throw error;
      }
      if (!meta) throw new Error('Note not found: ' + noteId);
      let content: string;
      try {
        content = await this.adapter.readNoteContent(noteId);
      } catch (error) {
        // Never synthesize an empty body on a failed read: block every write path.
        this.markUnreadable(noteId, error);
        throw error;
      }
      const raced = this.states.get(noteId);
      if (raced) {
        if (raced.unreadable) throw this.unreadableError(raced);
        return raced;
      }
      const state = this.createState(noteId, {
        meta,
        content,
        revision: meta.committedRevision,
        revisionAnchored: true,
        committedRevision: meta.committedRevision,
        diskHash: meta.contentHash,
        baseHash: meta.contentHash,
        stage: 'idle',
      });
      this.states.set(noteId, state);
      return state;
    })();
    this.loads.set(noteId, promise);
    try {
      return await promise;
    } finally {
      if (this.loads.get(noteId) === promise) this.loads.delete(noteId);
    }
  }

  /**
   * Replaces, tag-edits or restores a note body through the same serialized
   * SaveCoordinator pipeline used for typing. Mutations are queued per note so
   * two concurrent external edits never read the same stale base.
   */
  async applyExternalMutation(
    noteId: string,
    mutator: (current: string) => string | Promise<string>,
    reason: ExternalMutationReason,
  ): Promise<SaveNoteResult> {
    const state = await this.ensureLoadedState(noteId);
    const operation = async (): Promise<SaveNoteResult> => {
      if (state.unreadable) throw this.unreadableError(state);
      let current = state.content;
      if (current === null) {
        try {
          current = await this.adapter.readNoteContent(noteId);
        } catch (error) {
          this.markUnreadable(noteId, error);
          throw error;
        }
        if (state.content === null) state.content = current;
      }
      const next = await mutator(current);
      if (typeof next !== 'string') throw new Error('Mutation must return markdown text');
      void reason;
      if (next !== state.content) {
        this.notifyChange(noteId, next, state.baseHash || state.diskHash || '');
      }
      return this.flush(noteId, 'manual');
    };
    const next = state.externalChain.catch(() => undefined).then(operation);
    state.externalChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async replaceContent(noteId: string, content: string): Promise<SaveNoteResult> {
    return this.applyExternalMutation(noteId, () => content, 'replace');
  }

  getLiveSnapshot(noteId: string): { content: string; revision: number } | null {
    const state = this.states.get(noteId);
    if (!state || state.content === null) return null;
    return { content: state.content, revision: state.revision };
  }

  getStatus(noteId: string): SaveStatusSnapshot {
    const state = this.states.get(noteId);
    if (!state) {
      return {
        noteId,
        stage: 'idle',
        revision: 0,
        committedRevision: 0,
        dirty: false,
        saving: false,
        error: null,
        unreadable: false,
        updatedAt: 0,
      };
    }
    return this.statusOf(state);
  }

  /** Records a failed body read/load for this note and stops every timer/save path. */
  private markUnreadable(noteId: string, error: unknown): void {
    let state = this.states.get(noteId);
    if (!state) {
      state = this.createState(noteId);
      this.states.set(noteId, state);
    }
    state.unreadable = true;
    state.loadError = errorText(error);
    state.error = state.loadError;
    state.stage = 'error';
    state.updatedAt = this.now();
    this.clearAllTimers(state);
    this.emit(state);
  }

  /**
   * Called by VaultService when a direct persisted-body read fails. Live
   * unsaved text is still saveable, so only flag notes without live content.
   */
  reportLoadFailure(noteId: string, error: unknown): void {
    const state = this.states.get(noteId);
    if (state && state.content !== null && state.dirty) return;
    this.markUnreadable(noteId, error);
  }

  /** Called by VaultService when a persisted-body read succeeds again. */
  reportLoadSuccess(noteId: string, content?: string): void {
    const state = this.states.get(noteId);
    if (!state || !state.unreadable) return;
    if (state.dirty || state.drain) return;
    // A successful durable read is proof the note is readable again; reconcile
    // the cached clean body with what disk actually returned.
    if (content !== undefined) state.content = content;
    state.unreadable = false;
    state.loadError = null;
    state.error = null;
    state.stage = 'idle';
    state.updatedAt = this.now();
    this.emit(state);
  }

  /**
   * True when any note is unsaved, composing, saving, retrying, unreadable or
   * still has recovery-draft I/O in flight. Vault-wide GC must not run then.
   */
  hasUnsettledWork(): boolean {
    for (const state of this.states.values()) {
      if (state.unreadable || state.composing || state.dirty || state.drain !== null) return true;
      if (state.stage === 'error' || state.retryTimer !== null) return true;
      if (state.pendingDraftWrites > 0) return true;
    }
    return false;
  }

  hasPendingChanges(noteId?: string): boolean {
    if (noteId) {
      const state = this.states.get(noteId);
      return Boolean(state && (state.dirty || state.drain));
    }
    for (const state of this.states.values()) {
      if (state.dirty || state.drain) return true;
    }
    return false;
  }

  /** Refreshes cached metadata/body after a non-body operation such as move. */
  async refreshNoteMeta(noteId: string): Promise<NoteMeta | null> {
    let meta: NoteMeta | null;
    try {
      meta = await this.findMeta(noteId);
    } catch (error) {
      this.markUnreadable(noteId, error);
      throw error;
    }
    const state = this.states.get(noteId);
    if (!state) return meta;
    if (!meta) {
      this.releaseNote(noteId);
      return null;
    }
    if (state.dirty || state.drain) {
      state.meta = null;
      return meta;
    }
    let content: string;
    try {
      content = await this.adapter.readNoteContent(noteId);
    } catch (error) {
      // Keep cached body/hash untouched: it is known stale/incomplete, so mark
      // the note unreadable and refuse snapshots, saves and GC until reload.
      state.meta = null;
      this.markUnreadable(noteId, error);
      throw error;
    }
    if (state.dirty || state.drain) {
      state.meta = null;
      return meta;
    }
    state.meta = cloneMeta(meta);
    state.committedRevision = meta.committedRevision;
    state.diskHash = meta.contentHash;
    state.baseHash = meta.contentHash;
    state.revision = Math.max(state.revision, meta.committedRevision);
    state.revisionAnchored = true;
    state.content = content;
    state.unreadable = false;
    state.loadError = null;
    state.error = null;
    state.stage = 'idle';
    state.updatedAt = this.now();
    this.emit(state);
    return meta;
  }

  /** Clears all runtime state for a note. Call only after flush or deletion. */
  releaseNote(noteId: string): void {
    const state = this.states.get(noteId);
    if (state) {
      this.clearAllTimers(state);
      this.states.delete(noteId);
      this.emit({ ...state, dirty: false, stage: 'idle', unreadable: false, loadError: null });
    }
    this.conflicts.delete(noteId);
  }

  dispose(): void {
    for (const state of this.states.values()) this.clearAllTimers(state);
    this.states.clear();
    this.conflicts.clear();
    this.listeners.clear();
    for (const waiters of this.holdIdleWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    this.holdIdleWaiters.clear();
    this.holds.clear();
  }

  /* ------------------------------------------------------------------ */
  /* Snapshots and rollback                                             */
  /* ------------------------------------------------------------------ */

  async createSnapshot(noteId: string, reason: SnapshotReason = 'manual'): Promise<SnapshotRecord> {
    const existing = this.states.get(noteId);
    if (existing?.unreadable) throw this.unreadableError(existing);
    await this.flush(noteId, 'manual');
    if (typeof this.adapter.saveSnapshot !== 'function') throw new Error('StorageAdapter does not support snapshots');
    const state = this.states.get(noteId);
    let content: string;
    if (state && state.content !== null) {
      content = state.content;
    } else {
      try {
        content = await this.adapter.readNoteContent(noteId);
      } catch (error) {
        this.markUnreadable(noteId, error);
        throw error;
      }
    }
    if (state?.unreadable) throw this.unreadableError(state);
    return this.adapter.saveSnapshot(noteId, content, reason);
  }

  /**
   * Rolls back to a stored snapshot. Current body is first saved, then an
   * unconditional pre-restore snapshot is persisted before the rollback body is
   * queued through applyExternalMutation('restore').
   */
  async rollbackToSnapshot(noteId: string, snapshotId: string): Promise<SaveNoteResult> {
    if (typeof this.adapter.getSnapshot !== 'function' || typeof this.adapter.saveSnapshot !== 'function') {
      throw new Error('StorageAdapter does not support snapshot rollback');
    }
    const snapshot = await this.adapter.getSnapshot(snapshotId);
    if (!snapshot) throw new Error('Snapshot not found: ' + snapshotId);
    if (snapshot.noteId !== noteId) throw new Error('Snapshot does not belong to this note');
    const existing = this.states.get(noteId);
    if (existing?.unreadable) throw this.unreadableError(existing);
    // Rollback is structural: pending edits are flushed first, then the whole
    // pre-restore snapshot + restore commit runs under the per-note hold so a
    // keystroke racing the rollback cannot slip between the captured copy and
    // the overwrite. Text typed during the hold is captured by re-reading the
    // live coordinator body until the saved pre-restore copy is current.
    return this.runExclusive(noteId, async () => {
      const state = await this.ensureLoadedState(noteId);
      if (state.unreadable) throw this.unreadableError(state);
      if (state.composing) throw new Error('IME composition is active; wait for compositionend before rolling back');
      let current = state.content;
      if (current === null) {
        try {
          current = await this.adapter.readNoteContent(noteId);
        } catch (error) {
          this.markUnreadable(noteId, error);
          throw error;
        }
        if (state.content === null) state.content = current;
      }
      // The pre-restore copy must be the complete, current body. A failed read
      // above aborts before any snapshot or rollback write can overwrite disk.
      await this.adapter.saveSnapshot!(noteId, current, 'pre-restore');
      while (state.content !== null && state.content !== current) {
        current = state.content;
        await this.adapter.saveSnapshot!(noteId, current, 'pre-restore');
      }
      if (state.unreadable) throw this.unreadableError(state);
      if (state.composing) throw new Error('IME composition is active; wait for compositionend before rolling back');
      const previousHash = state.baseHash || state.diskHash || '';
      if (state.content !== snapshot.content) {
        this.notifyChange(noteId, snapshot.content, previousHash);
      }
      return this.startDrainNow(state, 'manual');
    });
  }

  async restoreSnapshot(noteId: string, snapshotId: string): Promise<SaveNoteResult> {
    return this.rollbackToSnapshot(noteId, snapshotId);
  }

  /* ------------------------------------------------------------------ */
  /* Tag editing helpers (all go through applyExternalMutation)          */
  /* ------------------------------------------------------------------ */

  async setYamlTags(noteId: string, tags: Iterable<string>): Promise<SaveNoteResult> {
    const list = normalizeTagList(tags);
    return this.applyExternalMutation(noteId, (current) => setYamlTagsInMarkdown(current, list), 'tags');
  }

  async addYamlTags(noteId: string, tags: Iterable<string>): Promise<SaveNoteResult> {
    const additions = normalizeTagList(tags);
    return this.applyExternalMutation(noteId, (current) => {
      const merged = [...getYamlTags(current), ...additions];
      return addYamlTagsToMarkdown(current, normalizeTagList(merged));
    }, 'tags');
  }

  async addYamlTag(noteId: string, tag: string): Promise<SaveNoteResult> {
    return this.addYamlTags(noteId, [tag]);
  }

  async removeYamlTag(noteId: string, tag: string): Promise<SaveNoteResult> {
    const target = normalizeTagName(tag);
    return this.applyExternalMutation(noteId, (current) => removeYamlTagFromMarkdown(current, target), 'tags');
  }

  async removeInlineTag(noteId: string, occurrence: InlineTagOccurrence, confirmed: boolean): Promise<SaveNoteResult> {
    if (confirmed !== true) throw new Error('Inline tag removal requires explicit user confirmation');
    return this.applyExternalMutation(noteId, (current) => removeInlineTagAt(current, occurrence), 'tags');
  }

  /* ------------------------------------------------------------------ */
  /* Startup recovery                                                   */
  /* ------------------------------------------------------------------ */

  recoverOnStartup(): Promise<StartupRecoveryReport> {
    if (this.recoveryPromise) return this.recoveryPromise;
    const promise = this.doRecoverOnStartup().finally(() => {
      if (this.recoveryPromise === promise) this.recoveryPromise = null;
    });
    this.recoveryPromise = promise;
    return promise;
  }

  private async doRecoverOnStartup(): Promise<StartupRecoveryReport> {
    if (this.adapter.isReadOnly) throw new Error('Storage is in read-only safe mode; export a backup before retrying');
    const options: StartupRecoveryOptions = {
      onAutoRecoverDraft: async (noteId, draft, meta) => {
        await this.adoptRecoveredDraft(noteId, draft, meta);
      },
      onConflictDraft: async (noteId, draft, meta, copyNoteId) => {
        this.conflicts.set(noteId, { noteId, draft: cloneDraft(draft), meta: cloneMeta(meta), copyNoteId, detectedAt: this.now() });
      },
    };
    let report: StartupRecoveryReport;
    if (typeof this.adapter.runStorageRecoveryCheck === 'function') {
      report = await this.adapter.runStorageRecoveryCheck(options);
    } else {
      report = await this.recoverWithAdapterPrimitives(options);
    }
    for (const item of report.items) {
      if (item.action === 'conflict_needs_user' && !this.conflicts.has(item.noteId)) {
        const draft = await this.adapter.getRecoveryDraft(item.noteId);
        const meta = await this.findMeta(item.noteId);
        if (draft && meta) {
          this.conflicts.set(item.noteId, { noteId: item.noteId, draft: cloneDraft(draft), meta: cloneMeta(meta), detectedAt: this.now() });
        }
      } else if (item.action === 'index_repaired') {
        const state = this.states.get(item.noteId);
        if (state && !state.dirty && !state.drain) await this.refreshNoteMeta(item.noteId).catch(() => undefined);
      }
    }
    return report;
  }

  private async adoptRecoveredDraft(noteId: string, draft: RecoveryDraft, meta: NoteMeta): Promise<void> {
    let state = this.states.get(noteId);
    if (!state) {
      state = this.createState(noteId);
      this.states.set(noteId, state);
    }
    // Never overwrite a newer live edit already held in this process.
    if (state.dirty && state.revision > draft.revision && state.content !== null) return;
    state.meta = cloneMeta(meta);
    state.diskHash = meta.contentHash;
    state.committedRevision = Math.max(state.committedRevision, meta.committedRevision);
    state.settledRevision = Math.max(state.settledRevision, meta.committedRevision);
    state.baseHash = meta.contentHash;
    state.content = draft.content;
    state.revision = Math.max(draft.revision, meta.committedRevision + 1, state.revision > 0 && state.revisionAnchored ? state.revision : 0);
    state.revisionAnchored = true;
    this.lastIssuedRevision = Math.max(this.lastIssuedRevision, state.revision);
    state.dirty = true;
    state.error = null;
    state.stage = 'dirty';
    state.updatedAt = this.now();
    this.emit(state);
    // Auto-recovered drafts are queued through the formal save path. The
    // storage layer intentionally keeps the draft until this commit clears it.
    try {
      await this.startDrain(state, 'auto');
    } catch {
      // runDrain already persisted the draft and scheduled a retry / emitted error.
    }
  }

  /**
   * Fallback recovery for third-party/test adapters that do not expose
   * runStorageRecoveryCheck. Mirrors the platform recovery order using only
   * the public StorageAdapter primitives.
   */
  private async recoverWithAdapterPrimitives(options: StartupRecoveryOptions): Promise<StartupRecoveryReport> {
    const items: StartupRecoveryItem[] = [];
    const notes = await this.adapter.listNotes({ includeTrashed: true });
    const byId = new Map(notes.map((note) => [note.id, note]));
    const pending = await this.adapter.listPendingWrites();
    for (const record of pending) {
      const meta = byId.get(record.noteId);
      let diskContent: string | null = null;
      if (meta) {
        try {
          diskContent = await this.adapter.readNoteContent(record.noteId);
        } catch {
          diskContent = null;
        }
      }
      const diskHash = diskContent !== null ? await sha256Hex(diskContent) : null;
      if (meta && diskContent !== null && diskHash === record.targetHash) {
        const metrics = parseNoteMetrics(diskContent);
        const repaired: NoteMeta = {
          ...meta,
          title: metrics.title,
          excerpt: metrics.excerpt,
          plainText: metrics.plainText,
          wordCount: metrics.wordCount,
          readingMinutes: metrics.readingMinutes,
          contentHash: record.targetHash,
          committedRevision: Math.max(meta.committedRevision, record.targetRevision),
          updatedAt: this.now(),
        };
        const tags = collectTagRecords(meta.id, diskContent);
        const assetIds = await this.resolveAssetIds(diskContent);
        await this.adapter.commitNoteIndexTx({ note: repaired, tags, assetIds });
        await this.adapter.clearPendingWrite(meta.id).catch((error) => this.report(meta.id, error, 'cleanup'));
        await this.adapter.cleanupTempFile?.(record.tempPath).catch(() => undefined);
        await this.adapter.clearRecoveryDraftIfRevision(meta.id, record.targetRevision).catch((error) => this.report(meta.id, error, 'cleanup'));
        items.push({ noteId: meta.id, action: 'index_repaired' });
      } else {
        await this.adapter.cleanupTempFile?.(record.tempPath).catch(() => undefined);
        await this.adapter.clearPendingWrite(record.noteId).catch((error) => this.report(record.noteId, error, 'cleanup'));
      }
    }
    const drafts = await this.adapter.listAllRecoveryDrafts();
    for (const draft of drafts) {
      const meta = byId.get(draft.noteId);
      if (!meta) {
        await this.adapter.clearRecoveryDraftIfRevision(draft.noteId, draft.revision).catch(() => undefined);
        continue;
      }
      let diskContent: string | null = null;
      try {
        diskContent = await this.adapter.readNoteContent(draft.noteId);
      } catch {
        diskContent = null;
      }
      const diskHash = diskContent !== null ? await sha256Hex(diskContent) : null;
      if (diskHash !== null && draft.contentHash === diskHash) {
        await this.adapter.clearRecoveryDraftIfRevision(draft.noteId, draft.revision);
        items.push({ noteId: draft.noteId, action: 'draft_deduplicated' });
      } else if (diskHash !== null && draft.baseHash === diskHash) {
        await options.onAutoRecoverDraft?.(draft.noteId, draft, meta);
        items.push({ noteId: draft.noteId, action: 'draft_recovered' });
      } else {
        let copyNoteId: string | undefined;
        const known = this.conflicts.get(draft.noteId);
        if (known && known.draft.contentHash === draft.contentHash) {
          copyNoteId = known.copyNoteId;
        } else {
          try {
            const copy = await this.adapter.createNote(meta.notebookId, draft.content);
            copyNoteId = copy.id;
          } catch (error) {
            this.report(draft.noteId, error, 'cleanup');
          }
        }
        await options.onConflictDraft?.(draft.noteId, draft, meta, copyNoteId);
        items.push({ noteId: draft.noteId, action: 'conflict_needs_user' });
      }
    }
    return { items };
  }

  getConflicts(): ConflictInfo[] {
    return Array.from(this.conflicts.values()).map((entry) => ({ ...entry, draft: cloneDraft(entry.draft), meta: cloneMeta(entry.meta) }));
  }

  getConflict(noteId: string): ConflictInfo | null {
    const entry = this.conflicts.get(noteId);
    return entry ? { ...entry, draft: cloneDraft(entry.draft), meta: cloneMeta(entry.meta) } : null;
  }

  /**
   * Explicit conflict resolution. 'disk' keeps the original note untouched and
   * dismisses the stale recovery draft (the conflict copy already holds it).
   * 'draft' writes the draft to the original after saving a pre-restore snapshot
   * of the disk body; the conflict copy is kept as an additional safety net.
   */
  async resolveConflict(noteId: string, choice: 'draft' | 'disk'): Promise<SaveNoteResult | null> {
    const entry = this.conflicts.get(noteId);
    if (!entry) throw new Error('No unresolved conflict for note: ' + noteId);
    if (choice === 'disk') {
      await this.adapter.clearRecoveryDraftIfRevision(noteId, entry.draft.revision);
      this.conflicts.delete(noteId);
      return null;
    }
    if (typeof this.adapter.saveSnapshot === 'function') {
      let disk: string;
      try {
        disk = await this.adapter.readNoteContent(noteId);
      } catch (error) {
        this.markUnreadable(noteId, error);
        throw error;
      }
      await this.adapter.saveSnapshot(noteId, disk, 'pre-restore');
    }
    const result = await this.applyExternalMutation(noteId, () => entry.draft.content, 'restore');
    await this.adapter.clearRecoveryDraftIfRevision(noteId, entry.draft.revision).catch(() => undefined);
    this.conflicts.delete(noteId);
    return result;
  }
}

/** Contract-compatible alias used by UI/store modules. */
export { InkstoneSaveCoordinator as SaveCoordinator };
export type { SaveNoteResult };

let defaultCoordinator: InkstoneSaveCoordinator | null = null;

export function getSaveCoordinator(): InkstoneSaveCoordinator {
  if (!defaultCoordinator) defaultCoordinator = new InkstoneSaveCoordinator(getStorageAdapter());
  return defaultCoordinator;
}

export function createSaveCoordinator(adapter: StorageAdapter = getStorageAdapter(), options: SaveCoordinatorOptions = {}): InkstoneSaveCoordinator {
  return new InkstoneSaveCoordinator(adapter, options);
}

/** Shared app-wide coordinator bound to the default StorageAdapter. */
export const saveCoordinator: InkstoneSaveCoordinator = getSaveCoordinator();

export default InkstoneSaveCoordinator;
