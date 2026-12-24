import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties } from 'react';
import { Archive, ArrowLeft, BookOpen, CircleAlert, LoaderCircle, MoreHorizontal, PenLine } from 'lucide-react';
import { LivePreviewEditor } from '@/editor/LivePreviewEditor';
import { KeyboardToolbar } from '@/editor/KeyboardToolbar';
import { ReadingView } from '@/editor/ReadingView';
import type { LivePreviewEditorHandle } from '@/editor/editorSession';
import type { MarkdownCommand } from '@/editor/markdownCommands';
import { saveCoordinator } from '@/core/saveCoordinator';
import { vaultService } from '@/core/vaultService';
import { recordDiagnostic } from '@/platform/diagnostics';
import { getErrorCode, getErrorMessage } from '@/store/errors';
import { computeDerivedMetrics } from '@/store/editorMetrics';
import { useEditorStore } from '@/store/editorStore';
import { useHistoryStore } from '@/store/historyStore';
import { useUiStore } from '@/store/uiStore';
import { useVaultStore } from '@/store/vaultStore';
import { ExportSheet } from '@/features/sheets/ExportSheet';
import { FindReplaceSheet } from '@/features/sheets/FindReplaceSheet';
import { HistorySheet } from '@/features/sheets/HistorySheet';
import { MoreSheet } from '@/features/sheets/MoreSheet';
import { OutlineSheet } from '@/features/sheets/OutlineSheet';
import { TagsSheet } from '@/features/sheets/TagsSheet';
import { blurActiveElement, flushEditorSafely } from './editorFlush';
import { vaultExternalMutex } from './externalMutex';
import { flushAllBeforeExternal } from './vaultExternal';
import { registerWorkspaceExitHandler } from './workspaceController';
import type { WorkspaceApi } from './workspaceApi';

interface EditorSeed {
  content: string;
  revision: number;
  epoch: number;
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_MIME = /^image\/(png|jpe?g|webp|gif)$/i;

function isReadOnlyProtected(noteId: string): boolean {
  if (useUiStore.getState().dbSafeMode || useEditorStore.getState().loadError) return true;
  return saveCoordinator.getStatus(noteId).unreadable;
}

export function WorkspaceScreen() {
  const noteId = useEditorStore((state) => state.noteId);
  const mode = useEditorStore((state) => state.mode);
  const loading = useEditorStore((state) => state.loading);
  const loadError = useEditorStore((state) => state.loadError);
  const status = useEditorStore((state) => state.status);
  const activeSheet = useUiStore((state) => state.activeSheet);
  const theme = useUiStore((state) => state.theme);
  const keyboardVisible = useUiStore((state) => state.keyboardVisible);
  const keyboardHeight = useUiStore((state) => state.keyboardHeight);
  const fontSize = useUiStore((state) => state.fontSize);
  const lineHeight = useUiStore((state) => state.lineHeight);
  const dbSafeMode = useUiStore((state) => state.dbSafeMode);
  const dbSafeModeError = useUiStore((state) => state.dbSafeModeError);

  const [seed, setSeed] = useState<EditorSeed | null>(null);
  const [readContent, setReadContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [externalBusy, setExternalBusy] = useState(false);
  const editorRef = useRef<LivePreviewEditorHandle | null>(null);
  const baseHashRef = useRef('');
  const busyRef = useRef(false);
  const externalPendingRef = useRef(0);
  const loadedRef = useRef(false);
  const derivedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const readingHostRef = useRef<HTMLDivElement | null>(null);

  /* ----------------------------- open / load ----------------------------- */
  useEffect(() => {
    if (!noteId) return;
    let cancelled = false;
    loadedRef.current = false;
    setSeed(null);
    setReadContent('');
    const store = useEditorStore.getState();
    store.setLoading(true);
    if (useUiStore.getState().dbSafeMode) {
      // Never start a read/editor session in database safe mode: only show an explicit guard.
      const reason = useUiStore.getState().dbSafeModeError;
      store.setStatus(saveCoordinator.getStatus(noteId));
      store.setLoading(false, `只读安全模式：${reason ? getErrorMessage(reason) : '数据库升级或打开失败，写入已停用'}`);
      return () => { cancelled = true; };
    }
    void (async () => {
      try {
        const meta = await vaultService.getNoteMeta(noteId);
        if (cancelled) return;
        if (!meta) throw new Error('文稿不存在或已被删除');
        const live = saveCoordinator.getLiveSnapshot(noteId);
        const content = live ? live.content : await vaultService.readPersistedContent(noteId);
        if (cancelled) return;
        baseHashRef.current = meta.contentHash;
        const currentStore = useEditorStore.getState();
        currentStore.applyMeta(noteId, meta);
        currentStore.setStatus(saveCoordinator.getStatus(noteId));
        currentStore.setDerived(computeDerivedMetrics(content));
        loadedRef.current = true;
        setReadContent(content);
        setSeed({ content, revision: live ? live.revision : meta.committedRevision, epoch: 1 });
        currentStore.setLoading(false);
      } catch (error) {
        if (cancelled) return;
        await recordDiagnostic('error', 'saver', `open failed code=${getErrorCode(error)}`);
        const currentStore = useEditorStore.getState();
        // Keep the coordinator's unreadable flag/status visible; never fabricate an empty draft.
        currentStore.setStatus(saveCoordinator.getStatus(noteId));
        currentStore.setLoading(false, getErrorMessage(error, '无法读取这篇文稿'));
      }
    })();
    return () => { cancelled = true; };
  }, [noteId, dbSafeMode]);

  /* ----------------------- save status subscription ---------------------- */
  useEffect(() => {
    if (!noteId) return;
    let lastCommitted = -1;
    const unsubscribe = saveCoordinator.subscribe((snapshot) => {
      if (snapshot.noteId !== noteId) return;
      const store = useEditorStore.getState();
      if (store.noteId !== noteId) return;
      store.setStatus(snapshot);
      if (snapshot.stage === 'saved' && !snapshot.dirty && snapshot.committedRevision !== lastCommitted) {
        lastCommitted = snapshot.committedRevision;
        void store.refreshMeta(noteId);
      }
    });
    return unsubscribe;
  }, [noteId]);

  useEffect(() => () => {
    if (derivedTimerRef.current !== null) {
      clearTimeout(derivedTimerRef.current);
      derivedTimerRef.current = null;
    }
  }, []);

  /* --------------------------- editor callbacks -------------------------- */
  const scheduleDerived = useCallback((content: string) => {
    if (derivedTimerRef.current !== null) clearTimeout(derivedTimerRef.current);
    derivedTimerRef.current = setTimeout(() => {
      derivedTimerRef.current = null;
      const store = useEditorStore.getState();
      if (store.noteId === noteId) store.setDerived(computeDerivedMetrics(content));
    }, 180);
  }, [noteId]);

  const handleChange = useCallback((content: string): number => {
    if (!noteId) return 0;
    // Defence in depth: even if a stale CM transaction fires after a read failed,
    // never hand a blank/stale document to the save coordinator.
    if (isReadOnlyProtected(noteId)) return editorRef.current?.getRevision() ?? 0;
    const assigned = saveCoordinator.notifyChange(noteId, content, baseHashRef.current);
    scheduleDerived(content);
    return assigned;
  }, [noteId, scheduleDerived]);

  const handleCompositionChange = useCallback((active: boolean) => {
    if (noteId) saveCoordinator.setComposing(noteId, active);
  }, [noteId]);

  const resolveAssetUrl = useCallback((path: string) => vaultService.resolveAssetUrl(path), []);

  const handleCommand = useCallback((command: MarkdownCommand) => {
    editorRef.current?.run(command);
  }, []);

  const handleDismissKeyboard = useCallback(() => {
    editorRef.current?.blur();
    blurActiveElement();
  }, []);

  /* ------------------------------ flush/save ----------------------------- */
  const flushManually = useCallback(async () => {
    if (!noteId || busyRef.current || externalPendingRef.current > 0) return;
    if (isReadOnlyProtected(noteId)) {
      useUiStore.getState().showToast('当前处于只读保护状态，不会保存或覆盖原文', 'info');
      return;
    }
    try {
      const editor = editorRef.current;
      if (editor) {
        const flushed = await flushEditorSafely(editor);
        if (!flushed) {
          useUiStore.getState().showToast('输入法正在组合文字，请完成后再保存', 'info');
          return;
        }
      }
      await saveCoordinator.flush(noteId, 'manual');
    } catch (error) {
      await recordDiagnostic('error', 'saver', `save failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast('保存失败，恢复草稿已保留，请重试', 'error');
    }
  }, [noteId]);

  /* ------------------------------ leave screen --------------------------- */
  const exitToLibrary = useCallback(async (): Promise<void> => {
    if (!noteId || busyRef.current || externalPendingRef.current > 0) return;
    busyRef.current = true;
    setBusy(true);
    const leave = async () => {
      if (derivedTimerRef.current !== null) {
        clearTimeout(derivedTimerRef.current);
        derivedTimerRef.current = null;
      }
      useHistoryStore.getState().reset();
      useEditorStore.getState().closeNote();
      const ui = useUiStore.getState();
      ui.closeSheet();
      ui.setActiveScreen('library');
      await useVaultStore.getState().refreshAfterMutation();
    };
    try {
      // Read-only protection never attempts a save; the user must always be able to leave.
      if (loadedRef.current && !isReadOnlyProtected(noteId)) {
        const editor = editorRef.current;
        if (editor) {
          const flushed = await flushEditorSafely(editor);
          if (!flushed) {
            useUiStore.getState().showToast('输入法正在组合文字，请完成后再返回', 'info');
            return;
          }
        }
        await saveCoordinator.flush(noteId, 'switch');
      }
      await leave();
    } catch (error) {
      await recordDiagnostic('error', 'saver', `save failed code=${getErrorCode(error)}`);
      if (!loadedRef.current) {
        await leave();
        return;
      }
      useUiStore.getState().showToast('保存失败，恢复草稿已保留，请重试返回', 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [noteId]);

  useEffect(() => registerWorkspaceExitHandler(() => exitToLibrary()), [exitToLibrary]);

  /* ---------------------- external mutations (sheets) -------------------- */
  const runExternal = useCallback(async function runExternalTask<T>(task: () => Promise<T>): Promise<T> {
    if (!noteId) throw new Error('当前没有打开的文稿');
    const before = editorRef.current;
    if (before?.isComposing()) throw new Error('输入法正在组合文字，请完成后再试');
    if (isReadOnlyProtected(noteId)) throw new Error('当前处于只读保护状态，无法修改或清理文稿');
    externalPendingRef.current += 1;
    setExternalBusy(true);
    before?.setReadOnly(true);
    try {
      // Serialize every external mutation (replace/tags/rename/move/rollback/delete/GC).
      // Wait our turn, publish pending CM text, then require a completely clean flushAll.
      return await vaultExternalMutex.run(async () => {
        const editor = editorRef.current;
        if (editor?.isComposing()) throw new Error('输入法正在组合文字，请完成后再试');
        if (editor) {
          const flushed = await flushEditorSafely(editor);
          if (!flushed) throw new Error('输入法正在组合文字，请完成后再试');
        }
        await flushAllBeforeExternal();
        return task();
      });
    } finally {
      try {
        const live = saveCoordinator.getLiveSnapshot(noteId);
        if (live) {
          const store = useEditorStore.getState();
          const editor = editorRef.current;
          if (editor) {
            if (live.content === editor.getContent()) {
              // Already identical: nothing to apply.
            } else if (!editor.isComposing() && !editor.applyExternal(live.content, live.revision, editor.getRevision())) {
              // Content changed outside CM6 without a new revision (e.g. asset-link rewrite on move) or typing raced the mutation: remount from live truth.
              setSeed({ content: live.content, revision: live.revision, epoch: Date.now() });
            }
          } else if (store.mode === 'read') {
            setReadContent(live.content);
          }
          store.setDerived(computeDerivedMetrics(live.content));
        }
      } catch (error) {
        // The coordinator still owns durable truth, but a failed UI sync must not be silent.
        await recordDiagnostic('error', 'saver', `editor sync failed code=${getErrorCode(error)}`);
        useUiStore.getState().showToast('正文显示同步失败，请重新打开文稿确认内容', 'error');
      }
      externalPendingRef.current = Math.max(0, externalPendingRef.current - 1);
      if (externalPendingRef.current === 0) {
        editorRef.current?.setReadOnly(isReadOnlyProtected(noteId));
        setExternalBusy(false);
      }
    }
  }, [noteId]);

  const refreshMeta = useCallback(async () => {
    if (noteId) await useEditorStore.getState().refreshMeta(noteId);
  }, [noteId]);

  const getLiveContent = useCallback(async () => (noteId ? vaultService.readLiveContent(noteId) : ''), [noteId]);

  const locateRange = useCallback((from: number, to: number): boolean => {
    const editor = editorRef.current;
    if (!editor || useEditorStore.getState().mode !== 'edit') return false;
    return editor.select(from, to);
  }, []);

  const locateOutlineHeading = useCallback((from: number, index: number) => {
    if (useEditorStore.getState().mode === 'edit') {
      editorRef.current?.select(from, from);
      return;
    }
    const headings = readingHostRef.current?.querySelectorAll('h1,h2,h3,h4,h5,h6');
    const target = headings ? headings[index] : undefined;
    target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, []);

  const api = useMemo<WorkspaceApi | null>(() => {
    if (!noteId) return null;
    return { noteId, runExternal, refreshMeta, getLiveContent, locateRange, locateOutlineHeading, exitToLibrary };
  }, [noteId, runExternal, refreshMeta, getLiveContent, locateRange, locateOutlineHeading, exitToLibrary]);

  /* ------------------------------- mode toggle --------------------------- */
  const toggleMode = useCallback(async () => {
    if (!noteId || busyRef.current || externalPendingRef.current > 0) return;
    if (isReadOnlyProtected(noteId)) {
      useUiStore.getState().showToast('当前处于只读保护状态，无法切换编辑', 'info');
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const store = useEditorStore.getState();
      if (store.mode === 'read') {
        const live = saveCoordinator.getLiveSnapshot(noteId);
        let content: string;
        let revision: number;
        if (live) {
          content = live.content;
          revision = live.revision;
        } else {
          const meta = await vaultService.getNoteMeta(noteId);
          content = await vaultService.readPersistedContent(noteId);
          revision = meta?.committedRevision ?? 0;
        }
        setSeed({ content, revision, epoch: Date.now() });
        store.setMode('edit');
        store.setDerived(computeDerivedMetrics(content));
        return;
      }
      const editor = editorRef.current;
      if (!editor) return;
      const flushed = await flushEditorSafely(editor);
      if (!flushed) {
        useUiStore.getState().showToast('输入法正在组合文字，请完成后再切换阅读', 'info');
        return;
      }
      setReadContent(flushed.content);
      store.setMode('read');
      store.setDerived(computeDerivedMetrics(flushed.content));
      try {
        await saveCoordinator.flush(noteId, 'switch');
      } catch (error) {
        await recordDiagnostic('error', 'saver', `save failed code=${getErrorCode(error)}`);
        useUiStore.getState().showToast('已切到阅读态，但保存遇到问题，恢复草稿已保留', 'error');
      }
    } catch (error) {
      useUiStore.getState().showToast(getErrorMessage(error, '切换阅读模式失败'), 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [noteId]);

  /* ------------------------------ image insert --------------------------- */
  const handleImageFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files && input.files.length > 0 ? input.files[0] : null;
    input.value = '';
    if (!file || !noteId) return;
    if (externalPendingRef.current > 0 || isReadOnlyProtected(noteId)) {
      useUiStore.getState().showToast('当前处于只读保护或外部操作中，暂不能插入图片', 'info');
      return;
    }
    if (!IMAGE_MIME.test(file.type)) {
      useUiStore.getState().showToast('请选择 PNG、JPEG、WebP 或 GIF 图片', 'error');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      useUiStore.getState().showToast('图片超过 20 MB，请压缩后再插入', 'error');
      return;
    }
    const editor = editorRef.current;
    if (!editor) {
      useUiStore.getState().showToast('编辑器尚未就绪，请稍后再试', 'info');
      return;
    }
    if (editor.isComposing()) {
      useUiStore.getState().showToast('请先完成输入法组字再插入图片', 'info');
      return;
    }
    try {
      const asset = await vaultService.saveImageAsset(noteId, file);
      const alt = file.name.replace(/\.[^.]+$/, '').trim().slice(0, 40) || '图片';
      // imageMarkdown() returns the full ![alt](relative/path) reference; the CM command
      // expects only the vault-relative asset path and builds the Markdown itself.
      const markdown = await vaultService.imageMarkdown(noteId, asset, alt);
      const target = /^!\[[^\]]*\]\(([^)]+)\)$/.exec(markdown)?.[1];
      if (!target) throw new Error('无法生成图片引用');
      const latest = editorRef.current;
      if (!latest) return;
      const inserted = latest.run('image', target);
      if (!inserted) {
        useUiStore.getState().showToast('未能插入图片，请先点按正文定位光标后重试', 'error');
        return;
      }
      scheduleDerived(latest.getContent());
      useUiStore.getState().showToast('图片已插入，正在保存', 'success');
    } catch (error) {
      await recordDiagnostic('error', 'saver', `asset insert failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast(`插入图片失败：${getErrorMessage(error)}`, 'error');
    }
  };

  /* --------------------------------- view -------------------------------- */
  const safeModeReason = dbSafeModeError ? getErrorMessage(dbSafeModeError) : '';
  const protectionError = dbSafeMode
    ? `数据库处于只读安全模式${safeModeReason ? `：${safeModeReason}` : ''}。为保护原始数据，写入已停用。`
    : loadError ?? (status.unreadable ? (status.error || '正文读取失败，已停止保存。') : null);
  const protectionActive = Boolean(protectionError);
  const openBackupSettings = () => {
    useHistoryStore.getState().reset();
    useUiStore.getState().setSettingsOpen(true);
  };
  const saveLabel = protectionActive
    ? '只读保护'
    : status.saving || status.stage === 'saving'
    ? '保存中…'
    : status.stage === 'error'
      ? '保存失败'
      : status.dirty || status.stage === 'dirty'
        ? '待保存'
        : '已保存';
  const dotClass = protectionActive || status.stage === 'error'
    ? 'bg-seal'
    : status.saving || status.stage === 'saving'
      ? 'bg-tint animate-pulse'
      : status.dirty || status.stage === 'dirty'
        ? 'bg-seal'
        : 'bg-[color:var(--success)]';
  const keyboardOffset = mode === 'edit' && keyboardVisible ? Math.max(0, keyboardHeight) : 0;
  const paneStyle = {
    '--editor-font-size': `${fontSize}px`,
    '--editor-line-height': String(lineHeight),
    paddingBottom: `calc(var(--safe-bottom) + ${keyboardOffset}px)`,
  } as CSSProperties;
  const editorReady = mode === 'edit' && seed !== null && !loading && !protectionActive;

  return (
    <section data-testid="workspace-screen" data-mode={mode} className="workspace-pane ink-desk relative flex h-full min-h-0 flex-col overflow-hidden" style={paneStyle}>
      <header className="ink-safe-top ink-safe-x shrink-0 border-b border-rule bg-paper backdrop-blur">
        <div className="mx-auto flex h-12 w-full max-w-3xl items-center gap-1 px-2 sm:px-4">
          <button
            type="button"
            data-testid="back-to-library"
            aria-label="返回文稿库"
            title={protectionActive ? '返回文稿库（只读保护，不会写入）' : '保存并返回文稿库'}
            disabled={busy || externalBusy}
            onClick={() => void exitToLibrary()}
            className="ink-tap grid h-10 w-10 shrink-0 place-items-center rounded-full text-ink-2 transition active:bg-wash disabled:opacity-50"
          >
            <ArrowLeft size={20} aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="save-status"
            data-stage={status.stage}
            data-dirty={status.dirty ? 'true' : 'false'}
            data-saving={status.saving ? 'true' : 'false'}
            data-readonly={protectionActive ? 'true' : 'false'}
            disabled={protectionActive || externalBusy}
            aria-label={protectionActive ? `保存已停用：${saveLabel}` : `保存状态：${saveLabel}。轻点立即保存`}
            title={protectionActive ? '只读保护中，不会保存或覆盖原文' : '轻点立即保存'}
            onClick={() => void flushManually()}
            className="ink-tap flex h-10 min-w-0 flex-1 items-center gap-1.5 rounded-full px-2 text-left transition active:bg-wash disabled:opacity-70"
          >
            <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
            <span className="ink-clamp-1 min-w-0 flex-1 text-[11px] tracking-wide text-ink-3">{saveLabel}</span>
          </button>
          <button
            type="button"
            data-testid="toggle-reading-mode"
            aria-label={mode === 'edit' ? '切换阅读模式' : '切换编辑模式'}
            aria-pressed={mode === 'read'}
            disabled={busy || externalBusy || loading || protectionActive || !seed}
            onClick={() => void toggleMode()}
            className="ink-tap inline-flex h-9 shrink-0 items-center gap-1 rounded-full border border-rule bg-paper px-2.5 text-xs font-medium text-ink-2 transition active:bg-wash disabled:opacity-45"
          >
            {mode === 'edit' ? (
              <><BookOpen size={15} className="text-tint" aria-hidden="true" /><span>阅读</span></>
            ) : (
              <><PenLine size={15} className="text-tint" aria-hidden="true" /><span>编辑</span></>
            )}
          </button>
          <button
            type="button"
            data-testid="open-more-sheet"
            aria-label="更多功能"
            title="更多功能"
            disabled={busy || externalBusy || loading || protectionActive || !seed}
            onClick={() => useUiStore.getState().openSheet('more')}
            className="ink-tap grid h-10 w-10 shrink-0 place-items-center rounded-full text-ink-2 transition active:bg-wash disabled:opacity-40"
          >
            <MoreHorizontal size={20} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div ref={readingHostRef} className="relative flex min-h-0 flex-1 flex-col px-2.5 pt-2.5 sm:px-4 sm:pt-3">
        {loading || (!seed && !protectionActive) ? (
          <div className="paper-sheet flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-2xl text-ink-3" role="status">
            <LoaderCircle size={22} className="ink-spin text-tint" aria-hidden="true" />
            <p className="text-sm">正在展开稿纸…</p>
          </div>
        ) : !seed && protectionActive ? (
          <div data-testid="workspace-error" data-state="read-only" className="paper-sheet flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-2xl p-6 text-center">
            <CircleAlert size={28} className="text-seal" aria-hidden="true" />
            <p data-testid="workspace-readonly" className="rounded-full bg-[color:var(--seal-soft)] px-3 py-1 text-[11px] font-semibold tracking-wide text-seal">只读保护</p>
            <p className="font-display text-lg text-ink">无法打开这篇文稿</p>
            <p role="alert" className="ink-break max-w-sm text-sm leading-relaxed text-seal">{protectionError}</p>
            <p data-testid="workspace-protection-tip" className="ink-break max-w-sm text-xs leading-relaxed text-ink-3">
              未能读取正文。为避免以空稿覆盖原文，砚台不会初始化编辑器，也不会保存或覆盖任何内容。请返回文稿库重试；如需保全现有数据，可前往「设置 → 备份与恢复」导出整库 ZIP 备份。
            </p>
            <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                data-testid="workspace-error-back"
                onClick={() => void exitToLibrary()}
                className="ink-tap inline-flex h-10 items-center rounded-full bg-tint px-5 text-sm font-semibold text-[color:var(--on-tint)]"
              >
                返回文稿库
              </button>
              <button
                type="button"
                data-testid="workspace-open-backup"
                onClick={openBackupSettings}
                className="ink-tap inline-flex h-10 items-center gap-1.5 rounded-full border border-rule bg-paper px-4 text-sm font-medium text-ink-2 active:bg-wash"
              >
                <Archive size={15} aria-hidden="true" />
                整库备份
              </button>
            </div>
          </div>
        ) : (
          <>
            {protectionActive && (
              <div data-testid="workspace-readonly" role="alert" className="mb-2 flex shrink-0 flex-col gap-2 rounded-2xl border border-[color:var(--seal-line)] bg-[color:var(--seal-soft)] px-3.5 py-3 text-left text-xs leading-relaxed text-seal">
                <div className="flex items-start gap-2">
                  <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">只读保护 · 正文暂不可写</p>
                    <p className="ink-break mt-0.5">{protectionError}</p>
                    <p className="ink-break mt-1 text-ink-2">
                      已停用编辑与保存，不会覆盖原文。可返回文稿库重试，或前往设置导出整库 ZIP 备份保全数据。
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="workspace-error-back"
                    onClick={() => void exitToLibrary()}
                    className="ink-tap inline-flex h-8 items-center rounded-full bg-tint px-3 text-xs font-semibold text-[color:var(--on-tint)]"
                  >
                    返回文稿库
                  </button>
                  <button
                    type="button"
                    data-testid="workspace-open-backup"
                    onClick={openBackupSettings}
                    className="ink-tap inline-flex h-8 items-center gap-1 rounded-full border border-rule bg-paper px-3 text-xs font-medium text-ink-2"
                  >
                    <Archive size={13} aria-hidden="true" />
                    整库备份
                  </button>
                </div>
              </div>
            )}
            {mode === 'edit' && seed && noteId ? (
              <div className="paper-sheet flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl">
                <LivePreviewEditor
                  key={`${noteId}:${seed.epoch}`}
                  ref={editorRef}
                  noteId={noteId}
                  initialContent={seed.content}
                  initialRevision={seed.revision}
                  readOnly={protectionActive || externalBusy}
                  onChange={handleChange}
                  onCompositionChange={handleCompositionChange}
                  resolveAssetUrl={resolveAssetUrl}
                />
              </div>
            ) : (
              <div className="paper-sheet workspace-reading flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl">
                <ReadingView content={readContent} theme={theme} resolveAssetUrl={resolveAssetUrl} />
              </div>
            )}
          </>
        )}
      </div>

      {editorReady && (
        <div className="ink-safe-x shrink-0" data-testid="keyboard-toolbar-host">
          <KeyboardToolbar
            onCommand={handleCommand}
            onImage={() => imageInputRef.current?.click()}
            onDismissKeyboard={handleDismissKeyboard}
            disabled={busy || externalBusy || protectionActive}
          />
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            data-testid="editor-image-input"
            aria-label="插入图片"
            tabIndex={-1}
            className="sr-only"
            onChange={(event) => void handleImageFile(event)}
          />
        </div>
      )}

      {api && activeSheet === 'more' && <MoreSheet api={api} />}
      {api && activeSheet === 'outline' && <OutlineSheet api={api} />}
      {api && activeSheet === 'find' && <FindReplaceSheet api={api} />}
      {api && activeSheet === 'history' && <HistorySheet api={api} />}
      {api && activeSheet === 'export' && <ExportSheet api={api} />}
      {api && activeSheet === 'tags' && <TagsSheet api={api} />}
    </section>
  );
}
