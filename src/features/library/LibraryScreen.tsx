import { useMemo, type ReactNode } from 'react';
import {
  BookOpen, LoaderCircle, Moon, Plus, RotateCw, Search, Settings, ShieldAlert, Sun, Trash2, X,
} from 'lucide-react';
import { retryAppInitialization } from '@/store/bootstrap';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';
import {
  ALL_NOTEBOOKS, TRASH_NOTEBOOK, filterVisibleNotes, useVaultStore, type NoteSummary,
} from '@/store/vaultStore';
import { NotebookChips } from './NotebookChips';
import { TagChips } from './TagChips';
import { NoteCard } from './NoteCard';
import { NotebookDialog } from './NotebookDialog';

function SkeletonCard() {
  return (
    <div className="ink-card animate-pulse rounded-2xl p-4" aria-hidden="true">
      <div className="h-4 w-2/3 rounded-full bg-wash" />
      <div className="mt-3 h-3 w-full rounded-full bg-wash" />
      <div className="mt-2 h-3 w-5/6 rounded-full bg-wash" />
      <div className="mt-4 flex items-center justify-between">
        <div className="h-2.5 w-24 rounded-full bg-wash" />
        <div className="h-5 w-12 rounded-full bg-wash" />
      </div>
    </div>
  );
}

function EmptyPanel({ icon, title, description, actionLabel, onAction }: {
  icon: ReactNode; title: string; description: string; actionLabel?: string; onAction?: () => void;
}) {
  return (
    <div data-testid="empty-state" className="flex flex-col items-center px-6 py-14 text-center">
      <div className="grid h-16 w-16 place-items-center rounded-3xl border border-rule bg-paper text-tint shadow-sm">{icon}</div>
      <h2 className="mt-4 font-display text-[18px] font-medium text-ink">{title}</h2>
      <p className="mt-2 max-w-[17rem] text-[13px] leading-relaxed text-ink-3">{description}</p>
      {actionLabel && onAction && (
        <button
          type="button"
          data-testid="empty-action"
          onClick={onAction}
          className="ink-tap mt-5 inline-flex h-10 items-center rounded-full bg-tint px-5 text-sm font-semibold text-[color:var(--on-tint)] shadow-sm active:scale-[0.98]"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}

export function LibraryScreen() {
  const theme = useUiStore((state) => state.theme);
  const toggleTheme = useUiStore((state) => state.toggleTheme);
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);
  const dbSafeMode = useUiStore((state) => state.dbSafeMode);
  const dbSafeModeError = useUiStore((state) => state.dbSafeModeError);
  const bootstrapWarning = useUiStore((state) => state.bootstrapWarning);

  const initialized = useVaultStore((state) => state.initialized);
  const loading = useVaultStore((state) => state.loading);
  const error = useVaultStore((state) => state.error);
  const notes = useVaultStore((state) => state.notes);
  const tagIndex = useVaultStore((state) => state.tagIndex);
  const selectedNotebook = useVaultStore((state) => state.selectedNotebook);
  const selectedTag = useVaultStore((state) => state.selectedTag);
  const searchQuery = useVaultStore((state) => state.searchQuery);
  const searchResults = useVaultStore((state) => state.searchResults);
  const searching = useVaultStore((state) => state.searching);
  const searchTotal = useVaultStore((state) => state.searchTotal);
  const searchScanned = useVaultStore((state) => state.searchScanned);
  const searchError = useVaultStore((state) => state.searchError);
  const creatingNote = useVaultStore((state) => state.creatingNote);
  const loadLibrary = useVaultStore((state) => state.loadLibrary);
  const selectNotebook = useVaultStore((state) => state.selectNotebook);
  const selectTag = useVaultStore((state) => state.selectTag);
  const setSearchQuery = useVaultStore((state) => state.setSearchQuery);
  const clearSearch = useVaultStore((state) => state.clearSearch);
  const runSearch = useVaultStore((state) => state.runSearch);
  const createNote = useVaultStore((state) => state.createNote);

  const conflicts = useEditorStore((state) => state.conflicts);
  const openConflictDialog = useEditorStore((state) => state.openConflictDialog);
  const openDialog = useUiStore((state) => state.openDialog);

  const visibleNotes = useMemo(
    () => filterVisibleNotes(notes, selectedNotebook, selectedTag, tagIndex),
    [notes, selectedNotebook, selectedTag, tagIndex],
  );
  const noteById = useMemo(() => new Map(notes.map((note) => [note.id, note])), [notes]);
  const searchingMode = searchQuery.trim().length > 0;
  const trashMode = selectedNotebook === TRASH_NOTEBOOK;
  const trashCount = useMemo(() => notes.filter((note) => note.isTrashed).length, [notes]);
  const hasFilters = selectedNotebook !== ALL_NOTEBOOKS || selectedTag !== null;

  const clearFilters = () => {
    selectTag(null);
    selectNotebook(ALL_NOTEBOOKS);
  };

  const askEmptyTrash = () => {
    openDialog({
      title: '清空废纸篓？',
      message: `将永久删除废纸篓中的 ${trashCount} 篇文稿及其历史快照，无法恢复。仍被其他文稿或快照引用的图片会保留。`,
      confirmLabel: '清空废纸篓',
      tone: 'danger',
      onConfirm: async () => { await useVaultStore.getState().emptyTrash(); },
    });
  };

  const summaryNote = (result: (typeof searchResults)[number]): NoteSummary => {
    const known = noteById.get(result.noteId);
    if (known) return known;
    return {
      id: result.noteId,
      notebookId: result.notebookId,
      title: result.title,
      excerpt: result.snippet,
      wordCount: result.wordCount,
      readingMinutes: result.wordCount > 0 ? Math.max(1, Math.ceil(result.wordCount / 400)) : 0,
      isPinned: result.isPinned,
      isTrashed: result.isTrashed,
      createdAt: result.updatedAt,
      updatedAt: result.updatedAt,
    };
  };

  return (
    <section data-testid="library-screen" className="ink-desk relative flex h-full min-h-0 flex-col overflow-hidden">
      <header className="ink-safe-top ink-safe-x shrink-0">
        <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-4 pb-2 pt-3">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-rule bg-paper shadow-sm">
            <img src="/brand-mark.svg" alt="" width={26} height={26} className="h-[26px] w-[26px]" />
          </div>
          <div className="min-w-0 flex-1 leading-tight">
            <h1 className="font-display text-[19px] font-medium tracking-[0.16em] text-ink">砚台</h1>
            <p className="mt-0.5 truncate text-[10px] tracking-[0.16em] text-ink-3">
              INKSTONE · {theme === 'cobalt' ? '青花日间稿纸' : '墨玉夜读纸面'}
            </p>
          </div>
          <button
            type="button"
            data-testid="theme-toggle"
            aria-label={theme === 'cobalt' ? '切换为墨玉夜读' : '切换为青花日间'}
            title={theme === 'cobalt' ? '切换为墨玉夜读' : '切换为青花日间'}
            onClick={toggleTheme}
            className="ink-tap grid h-10 w-10 shrink-0 place-items-center rounded-full border border-rule bg-paper text-ink-2 shadow-sm transition active:scale-95"
          >
            {theme === 'cobalt' ? <Moon size={17} aria-hidden="true" /> : <Sun size={17} aria-hidden="true" />}
          </button>
          <button
            type="button"
            data-testid="open-settings-button"
            aria-label="打开设置"
            title="设置"
            onClick={() => setSettingsOpen(true)}
            className="ink-tap grid h-10 w-10 shrink-0 place-items-center rounded-full border border-rule bg-paper text-ink-2 shadow-sm transition active:scale-95"
          >
            <Settings size={17} aria-hidden="true" />
          </button>
        </div>
        <div className="mx-auto w-full max-w-3xl px-4 pb-2.5">
          <div role="search" className="flex h-11 items-center gap-2 rounded-2xl border border-rule bg-paper px-3 shadow-sm focus-within:border-tint">
            <Search size={16} className="shrink-0 text-ink-3" aria-hidden="true" />
            <input
              data-testid="library-search-input"
              type="search"
              inputMode="search"
              enterKeyHint="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="搜索标题、正文与标签…"
              aria-label="搜索文稿"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={dbSafeMode}
              className="h-full min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3 disabled:opacity-50"
            />
            {searching && <LoaderCircle size={15} className="ink-spin shrink-0 text-tint" aria-hidden="true" />}
            {searchQuery.length > 0 && (
              <button
                type="button"
                data-testid="clear-search-button"
                aria-label="清除搜索"
                onClick={clearSearch}
                className="ink-tap grid h-8 w-8 shrink-0 place-items-center rounded-full text-ink-3 active:bg-wash"
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </header>

      {bootstrapWarning && (
        <div
          role="alert"
          data-testid="bootstrap-warning"
          className="mx-auto mb-2 flex w-[calc(100%-2rem)] max-w-3xl items-start gap-2 rounded-2xl border border-[color:var(--seal-line)] bg-paper px-3.5 py-2.5 text-xs leading-relaxed text-seal"
        >
          <ShieldAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p className="min-w-0 flex-1">{bootstrapWarning}</p>
          <button
            type="button"
            onClick={() => void retryAppInitialization()}
            className="ink-tap shrink-0 rounded-lg px-2 py-1 font-medium underline underline-offset-2"
          >
            重试初始化
          </button>
        </div>
      )}

      {conflicts.length > 0 && !dbSafeMode && (
        <div
          data-testid="conflict-banner"
          className="mx-auto mb-2 flex w-[calc(100%-2rem)] max-w-3xl items-center gap-2 rounded-2xl border border-[color:var(--seal-line)] bg-paper px-3.5 py-2.5 shadow-sm"
        >
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[color:var(--seal-soft)] text-seal">
            <RotateCw size={15} aria-hidden="true" />
          </span>
          <p className="min-w-0 flex-1 text-xs leading-snug text-ink-2">
            有 <strong className="text-seal">{conflicts.length}</strong> 份恢复草稿等待确认，尚未覆盖任何文稿。
          </p>
          <button
            type="button"
            data-testid="conflict-review-button"
            onClick={openConflictDialog}
            className="ink-tap shrink-0 rounded-full border border-[color:var(--seal-line)] px-3 py-1.5 text-xs font-medium text-seal active:bg-[color:var(--seal-soft)]"
          >
            处理冲突
          </button>
        </div>
      )}

      {!dbSafeMode && (
        <div className="shrink-0">
          <NotebookChips />
          <div className="mt-1.5"><TagChips /></div>
        </div>
      )}

      {!dbSafeMode && (
        <div className="mx-auto flex w-full max-w-3xl shrink-0 items-center justify-between gap-2 px-5 pb-1.5 pt-2.5">
          {searchingMode ? (
            <p data-testid="search-summary" className="ink-clamp-1 text-[11px] text-ink-3">
              {searching
                ? '正在查找…'
                : searchError
                  ? '搜索暂时不可用'
                  : `找到 ${searchTotal} 篇${searchScanned > 0 ? ` · 已检索 ${searchScanned} 篇` : ''}`}
            </p>
          ) : (
            <p data-testid="library-count" className="ink-clamp-1 text-[11px] text-ink-3">
              {trashMode ? `废纸篓 · ${visibleNotes.length} 篇` : `共 ${visibleNotes.length} 篇文稿`}
              {selectedTag ? ` · #${selectedTag}` : ''}
            </p>
          )}
          {trashMode && visibleNotes.length > 0 && !searchingMode && (
            <button
              type="button"
              data-testid="empty-trash-button"
              onClick={askEmptyTrash}
              className="ink-tap shrink-0 rounded-lg px-1.5 py-0.5 text-[11px] font-medium text-seal active:bg-[color:var(--seal-soft)]"
            >
              清空废纸篓
            </button>
          )}
        </div>
      )}

      <main className="ink-scroll ink-scrollbar-none min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div className="mx-auto w-full max-w-3xl px-4 pb-28">
          {dbSafeMode ? (
            <div data-testid="safe-mode-card" className="paper-sheet mt-4 rounded-3xl p-5">
              <div className="flex items-center gap-2.5">
                <span className="grid h-10 w-10 place-items-center rounded-2xl bg-[color:var(--seal-soft)] text-seal">
                  <ShieldAlert size={19} aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h2 className="font-display text-lg text-ink">只读安全模式</h2>
                  <p className="mt-0.5 text-[11px] text-ink-3">尚未清空任何本地数据</p>
                </div>
              </div>
              <p className="mt-3 text-[13px] leading-relaxed text-ink-2">
                数据库升级或打开时遇到异常，砚台已拒绝写入以保护原有文稿。请先查看诊断日志；如仍无法恢复，请勿卸载或清除应用数据。
              </p>
              {dbSafeModeError && (
                <p className="ink-break mt-2 rounded-xl bg-wash px-3 py-2 font-mono text-[11px] leading-relaxed text-ink-3">{dbSafeModeError}</p>
              )}
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="ink-tap h-10 rounded-xl bg-tint px-4 text-sm font-semibold text-[color:var(--on-tint)]"
                >
                  查看设置与诊断
                </button>
                <button
                  type="button"
                  onClick={() => void retryAppInitialization()}
                  className="ink-tap h-10 rounded-xl border border-rule px-4 text-sm font-medium text-ink-2"
                >
                  重新尝试打开
                </button>
              </div>
            </div>
          ) : error && notes.length === 0 ? (
            <div data-testid="error-state" className="mt-4 rounded-3xl border border-[color:var(--seal-line)] bg-paper p-5 text-center">
              <p className="text-sm leading-relaxed text-seal">读取文稿库失败：{error}</p>
              <button
                type="button"
                onClick={() => void loadLibrary()}
                className="ink-tap mt-4 inline-flex h-10 items-center gap-1.5 rounded-full bg-tint px-5 text-sm font-semibold text-[color:var(--on-tint)]"
              >
                <RotateCw size={15} aria-hidden="true" />
                重新加载
              </button>
            </div>
          ) : (
            <>
              {error && (
                <div role="alert" className="mb-3 flex items-center justify-between gap-2 rounded-2xl border border-[color:var(--seal-line)] bg-paper px-3.5 py-2.5 text-xs text-seal">
                  <span className="min-w-0 flex-1">刷新文稿库失败：{error}</span>
                  <button type="button" onClick={() => void loadLibrary()} className="shrink-0 font-medium underline underline-offset-2">重试</button>
                </div>
              )}
              {!initialized && loading ? (
                <div className="flex flex-col gap-3 pt-1" aria-label="正在加载文稿库" role="status">
                  <SkeletonCard />
                  <SkeletonCard />
                  <SkeletonCard />
                </div>
              ) : searchingMode ? (
                searching && searchResults.length === 0 ? (
                  <div role="status" aria-label="正在查找文稿" className="flex flex-col gap-3 pt-1">
                    <SkeletonCard />
                    <SkeletonCard />
                  </div>
                ) : searchError ? (
                  <EmptyPanel
                    icon={<Search size={25} aria-hidden="true" />}
                    title="搜索暂时不可用"
                    description={searchError}
                    actionLabel="重试搜索"
                    onAction={() => void runSearch()}
                  />
                ) : searchResults.length === 0 ? (
                  <EmptyPanel
                    icon={<Search size={25} aria-hidden="true" />}
                    title="没有找到匹配的文稿"
                    description="试试更短的关键词，或检查当前笔记本与标签筛选。"
                    actionLabel="清除搜索"
                    onAction={clearSearch}
                  />
                ) : (
                  <div data-testid="search-results" className="flex flex-col gap-3 pt-1">
                    {searchResults.map((result) => {
                      const note = summaryNote(result);
                      return (
                        <NoteCard
                          key={result.noteId}
                          note={note}
                          tags={result.tags.length > 0 ? result.tags : (tagIndex[result.noteId] ?? [])}
                          trashMode={trashMode}
                          searchHit={{ titleHtml: result.titleHighlighted, snippetHtml: result.highlightedSnippet }}
                        />
                      );
                    })}
                  </div>
                )
              ) : visibleNotes.length === 0 ? (
                trashMode ? (
                  <EmptyPanel
                    icon={<Trash2 size={24} aria-hidden="true" />}
                    title="废纸篓是空的"
                    description="移入废纸篓的文稿会暂存在这里，可随时恢复。"
                  />
                ) : selectedTag ? (
                  <EmptyPanel
                    icon={<BookOpen size={24} aria-hidden="true" />}
                    title={`没有带 #${selectedTag} 的文稿`}
                    description="换一个标签，或清除筛选查看全部文稿。"
                    actionLabel="清除筛选"
                    onAction={clearFilters}
                  />
                ) : hasFilters ? (
                  <EmptyPanel
                    icon={<BookOpen size={24} aria-hidden="true" />}
                    title="这本笔记本还没有文稿"
                    description="轻点右下角的新建按钮，在这本笔记本里写下第一篇。"
                    actionLabel="查看全部文稿"
                    onAction={clearFilters}
                  />
                ) : (
                  <EmptyPanel
                    icon={<BookOpen size={24} aria-hidden="true" />}
                    title="书桌还是空的"
                    description="所有文字只留在你的设备上。写下第一句话，砚台会安静地替你收好。"
                    actionLabel="新建第一篇文稿"
                    onAction={() => void createNote()}
                  />
                )
              ) : (
                <div data-testid="note-list" className="flex flex-col gap-3 pt-1">
                  {visibleNotes.map((note) => (
                    <NoteCard key={note.id} note={note} tags={tagIndex[note.id] ?? []} trashMode={trashMode} />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </main>

      {!dbSafeMode && (
        <button
          type="button"
          data-testid="new-note-fab"
          aria-label="新建文稿"
          title="新建文稿"
          disabled={creatingNote}
          onClick={() => void createNote()}
          style={{ bottom: 'calc(var(--safe-bottom) + 1.25rem)', right: 'max(1rem, var(--safe-right))' }}
          className="ink-tap absolute z-20 flex h-14 w-14 items-center justify-center rounded-full bg-tint text-[color:var(--on-tint)] shadow-[0_12px_28px_-8px_var(--tint)] transition active:scale-95 disabled:opacity-60"
        >
          {creatingNote ? <LoaderCircle size={23} className="ink-spin" aria-hidden="true" /> : <Plus size={26} aria-hidden="true" />}
        </button>
      )}

      <NotebookDialog />
    </section>
  );
}
