import { create } from 'zustand';
import type { NoteMeta, SaveStage } from '@/platform/types';
import { saveCoordinator, type SaveStatusSnapshot } from '@/core/saveCoordinator';
import { vaultService } from '@/core/vaultService';
import { recordDiagnostic } from '@/platform/diagnostics';
import { EMPTY_DERIVED_METRICS, type DerivedMetrics } from './editorMetrics';
import { getErrorCode } from './errors';
import { useUiStore } from './uiStore';

export type EditorMode = 'edit' | 'read';

/** Metadata projection kept in Zustand: deliberately excludes plainText / body content. */
export interface EditorNoteHeader {
  id: string;
  notebookId: string;
  title: string;
  excerpt: string;
  filePath: string;
  contentHash: string;
  committedRevision: number;
  wordCount: number;
  readingMinutes: number;
  isPinned: boolean;
  isTrashed: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface EditorSaveStatus {
  stage: SaveStage;
  dirty: boolean;
  saving: boolean;
  error: string | null;
  /** Body could not be read: the workspace is read-only and may not save or overwrite. */
  unreadable: boolean;
  revision: number;
  committedRevision: number;
  updatedAt: number;
}

export interface ConflictSummary {
  noteId: string;
  title: string;
  updatedAt: number;
  copyNoteId?: string;
}

export const IDLE_SAVE_STATUS: EditorSaveStatus = {
  stage: 'idle',
  dirty: false,
  saving: false,
  error: null,
  unreadable: false,
  revision: 0,
  committedRevision: 0,
  updatedAt: 0,
};

export function toEditorHeader(meta: NoteMeta | null): EditorNoteHeader | null {
  if (!meta) return null;
  return {
    id: meta.id,
    notebookId: meta.notebookId,
    title: meta.title,
    excerpt: meta.excerpt,
    filePath: meta.filePath,
    contentHash: meta.contentHash,
    committedRevision: meta.committedRevision,
    wordCount: meta.wordCount,
    readingMinutes: meta.readingMinutes,
    isPinned: meta.isPinned,
    isTrashed: meta.isTrashed,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

export function toEditorSaveStatus(status: SaveStatusSnapshot): EditorSaveStatus {
  return {
    stage: status.stage,
    dirty: status.dirty,
    saving: status.saving,
    error: status.error,
    unreadable: status.unreadable,
    revision: status.revision,
    committedRevision: status.committedRevision,
    updatedAt: status.updatedAt,
  };
}

interface EditorState {
  noteId: string | null;
  title: string;
  mode: EditorMode;
  meta: EditorNoteHeader | null;
  status: EditorSaveStatus;
  derived: DerivedMetrics;
  loading: boolean;
  loadError: string | null;
  conflicts: ConflictSummary[];
  conflictDialogOpen: boolean;

  setCurrentNote: (noteId: string) => void;
  setLoading: (loading: boolean, error?: string | null) => void;
  setMode: (mode: EditorMode) => void;
  setStatus: (status: SaveStatusSnapshot) => void;
  setDerived: (derived: DerivedMetrics) => void;
  applyMeta: (noteId: string, meta: NoteMeta | null) => void;
  refreshMeta: (noteId: string) => Promise<void>;
  closeNote: () => void;
  syncConflicts: () => void;
  openConflictDialog: () => void;
  dismissConflictDialog: () => void;
}

export const useEditorStore = create<EditorState>((set, get) => ({
  noteId: null,
  title: '',
  mode: 'edit',
  meta: null,
  status: IDLE_SAVE_STATUS,
  derived: EMPTY_DERIVED_METRICS,
  loading: false,
  loadError: null,
  conflicts: [],
  conflictDialogOpen: false,

  setCurrentNote: (noteId) => {
    set({
      noteId,
      title: '正在打开…',
      mode: 'edit',
      meta: null,
      status: toEditorSaveStatus(saveCoordinator.getStatus(noteId)),
      derived: EMPTY_DERIVED_METRICS,
      loading: true,
      loadError: null,
    });
  },

  setLoading: (loading, error = null) => set({ loading, loadError: error }),
  setMode: (mode) => set({ mode }),

  setStatus: (status) => {
    if (get().noteId !== status.noteId) return;
    set({ status: toEditorSaveStatus(status) });
  },

  setDerived: (derived) => set({ derived }),

  applyMeta: (noteId, meta) => {
    if (get().noteId !== noteId) return;
    if (!meta) {
      set({ meta: null });
      return;
    }
    set({ meta: toEditorHeader(meta), title: meta.title.trim() || '未命名文稿' });
  },

  refreshMeta: async (noteId) => {
    try {
      const meta = await vaultService.getNoteMeta(noteId);
      get().applyMeta(noteId, meta);
    } catch (error) {
      // Never swallow refresh failures: keep the local header but tell the user and diagnostics.
      await recordDiagnostic('error', 'storage', `meta refresh failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast('文稿信息刷新失败，正文不受影响，请稍后重试', 'error');
    }
  },

  closeNote: () => {
    set({
      noteId: null,
      title: '',
      mode: 'edit',
      meta: null,
      status: IDLE_SAVE_STATUS,
      derived: EMPTY_DERIVED_METRICS,
      loading: false,
      loadError: null,
    });
  },

  syncConflicts: () => {
    const conflicts: ConflictSummary[] = saveCoordinator.getConflicts().map((entry) => ({
      noteId: entry.noteId,
      title: entry.meta.title.trim() || '未命名文稿',
      updatedAt: entry.draft.updatedAt,
      ...(entry.copyNoteId ? { copyNoteId: entry.copyNoteId } : {}),
    }));
    set((state) => ({
      conflicts,
      conflictDialogOpen: conflicts.length === 0 ? false : state.conflictDialogOpen,
    }));
  },

  openConflictDialog: () => {
    if (get().conflicts.length > 0) set({ conflictDialogOpen: true });
  },
  dismissConflictDialog: () => set({ conflictDialogOpen: false }),
}));
