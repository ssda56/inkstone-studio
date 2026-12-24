import { create } from 'zustand';
import { getStorageAdapter } from '@/platform';
import { recordDiagnostic } from '@/platform/diagnostics';
import type { NoteMeta, NotebookRecord } from '@/platform/types';
import { SearchService, type SearchQuery, type SearchResultItem } from '@/core/searchService';
import { vaultService, type TagSummary } from '@/core/vaultService';
import { useEditorStore } from './editorStore';
import { useUiStore } from './uiStore';
import { getErrorCode, getErrorMessage } from './errors';

/** Library metadata projection: intentionally excludes plainText, filePath and hashes. */
export interface NoteSummary {
  id: string;
  notebookId: string;
  title: string;
  excerpt: string;
  wordCount: number;
  readingMinutes: number;
  isPinned: boolean;
  isTrashed: boolean;
  createdAt: number;
  updatedAt: number;
}

export function toNoteSummary(meta: NoteMeta): NoteSummary {
  return {
    id: meta.id,
    notebookId: meta.notebookId,
    title: meta.title.trim() || '未命名文稿',
    excerpt: meta.excerpt ?? '',
    wordCount: meta.wordCount,
    readingMinutes: meta.readingMinutes,
    isPinned: meta.isPinned,
    isTrashed: meta.isTrashed,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

export const ALL_NOTEBOOKS = 'all';
export const TRASH_NOTEBOOK = 'trash';
export const INBOX_ID = 'inbox';

/** Pure library filter used by the library screen (and unit tests). */
export function filterVisibleNotes(
  notes: readonly NoteSummary[],
  selectedNotebook: string,
  selectedTag: string | null,
  tagIndex: Record<string, string[]>,
): NoteSummary[] {
  return notes.filter((note) => {
    if (selectedNotebook === TRASH_NOTEBOOK) return note.isTrashed;
    if (note.isTrashed) return false;
    if (selectedNotebook !== ALL_NOTEBOOKS && note.notebookId !== selectedNotebook) return false;
    if (selectedTag && !(tagIndex[note.id] ?? []).includes(selectedTag)) return false;
    return true;
  });
}

interface VaultState {
  initialized: boolean;
  loading: boolean;
  error: string | null;
  notebooks: NotebookRecord[];
  notes: NoteSummary[];
  tags: TagSummary[];
  tagIndex: Record<string, string[]>;
  selectedNotebook: string;
  selectedTag: string | null;
  searchQuery: string;
  searchResults: SearchResultItem[];
  searching: boolean;
  searchTotal: number;
  searchScanned: number;
  searchError: string | null;
  creatingNote: boolean;

  loadLibrary: () => Promise<void>;
  refreshAfterMutation: () => Promise<void>;
  selectNotebook: (id: string) => void;
  selectTag: (tag: string | null) => void;
  setSearchQuery: (query: string) => void;
  runSearch: () => Promise<void>;
  clearSearch: () => void;
  createNote: () => Promise<void>;
  openNote: (noteId: string) => void;
  setPinned: (noteId: string, pinned: boolean) => Promise<void>;
  moveToTrash: (noteId: string) => Promise<void>;
  restoreNote: (noteId: string) => Promise<void>;
  permanentlyDeleteNote: (noteId: string) => Promise<void>;
  emptyTrash: () => Promise<void>;
}

let searchService: SearchService | null = null;
function getSearchService(): SearchService {
  if (!searchService) searchService = new SearchService(getStorageAdapter());
  return searchService;
}

let loadSeq = 0;
let searchSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;

function cancelPendingSearchTimer(): void {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
}

function buildSearchQuery(state: Pick<VaultState, 'selectedNotebook' | 'selectedTag' | 'searchQuery'>): SearchQuery {
  const query: SearchQuery = { text: state.searchQuery.trim() };
  if (state.selectedNotebook === TRASH_NOTEBOOK) {
    query.onlyTrashed = true;
    query.includeTrashed = true;
  } else if (state.selectedNotebook !== ALL_NOTEBOOKS) {
    query.notebookId = state.selectedNotebook;
  }
  if (state.selectedTag) query.tag = state.selectedTag;
  return query;
}

export const useVaultStore = create<VaultState>((set, get) => ({
  initialized: false,
  loading: false,
  error: null,
  notebooks: [],
  notes: [],
  tags: [],
  tagIndex: {},
  selectedNotebook: ALL_NOTEBOOKS,
  selectedTag: null,
  searchQuery: '',
  searchResults: [],
  searching: false,
  searchTotal: 0,
  searchScanned: 0,
  searchError: null,
  creatingNote: false,

  loadLibrary: async () => {
    const seq = ++loadSeq;
    set({ loading: true });
    try {
      const notebooks = await vaultService.listNotebooks();
      const notes = await vaultService.listNotes({ includeTrashed: true });
      const tags = await vaultService.listTags();
      if (seq !== loadSeq) return;
      const tagIndex: Record<string, string[]> = {};
      for (const summary of tags) {
        for (const noteId of summary.noteIds) {
          (tagIndex[noteId] ??= []).push(summary.tag);
        }
      }
      set({
        initialized: true,
        loading: false,
        error: null,
        notebooks,
        notes: notes.map(toNoteSummary),
        tags,
        tagIndex,
      });
      const after = get();
      if (after.selectedNotebook !== ALL_NOTEBOOKS && after.selectedNotebook !== TRASH_NOTEBOOK
        && !notebooks.some((notebook) => notebook.id === after.selectedNotebook)) {
        set({ selectedNotebook: ALL_NOTEBOOKS });
      }
      if (after.selectedTag && !tags.some((summary) => summary.tag === after.selectedTag)) {
        set({ selectedTag: null });
      }
    } catch (error) {
      if (seq !== loadSeq) return;
      await recordDiagnostic('error', 'storage', `storage read failed code=${getErrorCode(error)}`);
      set({ initialized: true, loading: false, error: getErrorMessage(error, '读取文稿库失败') });
    }
  },

  refreshAfterMutation: async () => {
    await get().loadLibrary();
    if (get().searchQuery.trim()) {
      cancelPendingSearchTimer();
      await get().runSearch();
    }
  },

  selectNotebook: (id) => {
    if (get().selectedNotebook === id) return;
    set({ selectedNotebook: id, ...(id === TRASH_NOTEBOOK ? { selectedTag: null } : {}) });
    if (get().searchQuery.trim()) {
      cancelPendingSearchTimer();
      void get().runSearch();
    }
  },

  selectTag: (tag) => {
    const next = tag !== null && get().selectedTag === tag ? null : tag;
    set({ selectedTag: next });
    if (get().searchQuery.trim()) {
      cancelPendingSearchTimer();
      void get().runSearch();
    }
  },

  setSearchQuery: (query) => {
    cancelPendingSearchTimer();
    searchSeq += 1;
    getSearchService().cancel();
    if (!query.trim()) {
      set({ searchQuery: query, searchResults: [], searchTotal: 0, searchScanned: 0, searching: false, searchError: null });
      return;
    }
    set({ searchQuery: query, searching: true, searchError: null, searchResults: [], searchTotal: 0, searchScanned: 0 });
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void get().runSearch();
    }, 140);
  },

  runSearch: async () => {
    const state = get();
    const text = state.searchQuery.trim();
    if (!text) {
      set({ searchResults: [], searching: false, searchTotal: 0, searchScanned: 0, searchError: null });
      return;
    }
    const seq = ++searchSeq;
    set({ searching: true, searchError: null });
    try {
      const response = await getSearchService().search(buildSearchQuery(state));
      if (seq !== searchSeq || get().searchQuery.trim() !== text) return;
      if (response.cancelled) return;
      set({
        searchResults: response.results,
        searchTotal: response.total,
        searchScanned: response.scanned,
        searching: false,
        searchError: null,
      });
    } catch (error) {
      if (seq !== searchSeq) return;
      await recordDiagnostic('error', 'storage', `storage read failed code=${getErrorCode(error)}`);
      set({ searching: false, searchError: getErrorMessage(error, '搜索暂时不可用，请重试') });
    }
  },

  clearSearch: () => {
    cancelPendingSearchTimer();
    searchSeq += 1;
    getSearchService().cancel();
    set({ searchQuery: '', searchResults: [], searchTotal: 0, searchScanned: 0, searching: false, searchError: null });
  },

  createNote: async () => {
    if (get().creatingNote) return;
    const state = get();
    const chosen = state.selectedNotebook;
    const notebookId = chosen !== ALL_NOTEBOOKS && chosen !== TRASH_NOTEBOOK
      && state.notebooks.some((notebook) => notebook.id === chosen) ? chosen : INBOX_ID;
    set({ creatingNote: true });
    try {
      const meta = await vaultService.createNote(notebookId, '');
      get().clearSearch();
      await get().loadLibrary();
      get().openNote(meta.id);
    } catch (error) {
      await recordDiagnostic('error', 'storage', `storage create failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast(`新建文稿失败：${getErrorMessage(error)}`, 'error');
    } finally {
      set({ creatingNote: false });
    }
  },

  openNote: (noteId) => {
    const ui = useUiStore.getState();
    ui.closeSheet();
    ui.setActiveScreen('editor');
    useEditorStore.getState().setCurrentNote(noteId);
  },

  setPinned: async (noteId, pinned) => {
    try {
      await vaultService.setPinned(noteId, pinned);
      await get().refreshAfterMutation();
      useUiStore.getState().showToast(pinned ? '已置顶' : '已取消置顶', 'success');
    } catch (error) {
      await recordDiagnostic('error', 'storage', `storage update failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast(`置顶操作失败：${getErrorMessage(error)}`, 'error');
    }
  },

  moveToTrash: async (noteId) => {
    try {
      await vaultService.trashNote(noteId);
      await get().refreshAfterMutation();
      useUiStore.getState().showToast('已移入废纸篓', 'success');
    } catch (error) {
      await recordDiagnostic('error', 'storage', `storage update failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast(`移入废纸篓失败：${getErrorMessage(error)}`, 'error');
    }
  },

  restoreNote: async (noteId) => {
    try {
      await vaultService.restoreNote(noteId);
      await get().refreshAfterMutation();
      useUiStore.getState().showToast('已恢复到文稿库', 'success');
    } catch (error) {
      await recordDiagnostic('error', 'storage', `storage update failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast(`恢复失败：${getErrorMessage(error)}`, 'error');
    }
  },

  permanentlyDeleteNote: async (noteId) => {
    try {
      await vaultService.permanentlyDeleteNote(noteId);
      await get().refreshAfterMutation();
      useUiStore.getState().showToast('已永久删除', 'success');
    } catch (error) {
      await recordDiagnostic('error', 'storage', `storage delete failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast(`永久删除失败：${getErrorMessage(error)}`, 'error');
    }
  },

  emptyTrash: async () => {
    try {
      await vaultService.emptyTrash();
      await get().refreshAfterMutation();
      useUiStore.getState().showToast('废纸篓已清空', 'success');
    } catch (error) {
      await recordDiagnostic('error', 'storage', `storage delete failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast(`清空废纸篓失败：${getErrorMessage(error)}`, 'error');
    }
  },
}));
