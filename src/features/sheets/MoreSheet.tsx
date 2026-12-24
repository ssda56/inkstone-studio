import { useEffect, useState } from 'react';
import {
  ChevronRight, FolderOpen, Hash, History as HistoryIcon, ListTree, LoaderCircle, Pin, Save, Search, Share2, Trash2, type LucideIcon,
} from 'lucide-react';
import { recordDiagnostic } from '@/platform/diagnostics';
import { vaultService } from '@/core/vaultService';
import { BottomSheet } from '@/features/common/BottomSheet';
import { formatDateTime } from '@/features/common/format';
import { getErrorCode, getErrorMessage } from '@/store/errors';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore, type SheetKind } from '@/store/uiStore';
import { useVaultStore } from '@/store/vaultStore';
import type { WorkspaceApi } from '@/features/workspace/workspaceApi';

interface NavTile {
  sheet: SheetKind;
  label: string;
  description: string;
  testId: string;
  icon: LucideIcon;
}

const NAV_TILES: NavTile[] = [
  { sheet: 'outline', label: '大纲与统计', description: '标题大纲、字数与阅读时长', testId: 'open-outline-sheet', icon: ListTree },
  { sheet: 'find', label: '查找替换', description: '纯文字匹配，替换经保存协调器提交', testId: 'open-find-sheet', icon: Search },
  { sheet: 'history', label: '历史快照', description: '对比版本、回滚与回滚前备份', testId: 'open-history-sheet', icon: HistoryIcon },
  { sheet: 'export', label: '导出与分享', description: 'Markdown / HTML / Word / PNG / ZIP', testId: 'open-export-sheet', icon: Share2 },
  { sheet: 'tags', label: '标签管理', description: 'YAML / 正文双源标签与来源确认', testId: 'open-tags-sheet', icon: Hash },
];

type BusyAction = 'rename' | 'pin' | 'move' | null;

export function MoreSheet({ api }: { api: WorkspaceApi }) {
  const closeSheet = useUiStore((state) => state.closeSheet);
  const openSheet = useUiStore((state) => state.openSheet);
  const openDialog = useUiStore((state) => state.openDialog);
  const showToast = useUiStore((state) => state.showToast);
  const title = useEditorStore((state) => state.title);
  const meta = useEditorStore((state) => state.meta);
  const derived = useEditorStore((state) => state.derived);
  const notebooks = useVaultStore((state) => state.notebooks);
  const [titleDraft, setTitleDraft] = useState(title);
  const [targetNotebook, setTargetNotebook] = useState(meta?.notebookId ?? 'inbox');
  const [busy, setBusy] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (busy === null) setTitleDraft(title);
  }, [title, busy]);

  useEffect(() => {
    if (meta?.notebookId) setTargetNotebook(meta.notebookId);
  }, [meta?.notebookId]);

  const orderedNotebooks = notebooks.slice().sort((a, b) => a.sortOrder - b.sortOrder);
  const currentNotebook = orderedNotebooks.find((notebook) => notebook.id === meta?.notebookId);

  const saveTitle = async () => {
    if (busy) return;
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setError('标题不能为空');
      return;
    }
    if (trimmed.length > 120) {
      setError('标题最多 120 个字符');
      return;
    }
    setBusy('rename');
    setError(null);
    try {
      await api.runExternal(() => vaultService.renameNote(api.noteId, trimmed));
      await api.refreshMeta();
      showToast('标题已更新', 'success');
    } catch (caught) {
      await recordDiagnostic('error', 'saver', `rename failed code=${getErrorCode(caught)}`);
      setError(getErrorMessage(caught, '重命名失败，请重试'));
    } finally {
      setBusy(null);
    }
  };

  const togglePin = async () => {
    if (!meta || busy) return;
    const next = !meta.isPinned;
    setBusy('pin');
    setError(null);
    try {
      await api.runExternal(() => vaultService.setPinned(api.noteId, next));
      await api.refreshMeta();
      showToast(next ? '已置顶' : '已取消置顶', 'success');
    } catch (caught) {
      await recordDiagnostic('error', 'storage', `storage update failed code=${getErrorCode(caught)}`);
      setError(getErrorMessage(caught, '置顶操作失败'));
    } finally {
      setBusy(null);
    }
  };

  const moveNote = async () => {
    if (!meta || busy) return;
    if (targetNotebook === meta.notebookId) {
      showToast('文稿已在这本笔记本中', 'info');
      return;
    }
    const targetName = orderedNotebooks.find((notebook) => notebook.id === targetNotebook)?.name ?? '收件箱';
    setBusy('move');
    setError(null);
    try {
      await api.runExternal(() => vaultService.moveNote(api.noteId, targetNotebook));
      await api.refreshMeta();
      showToast(`已移动到「${targetName}」`, 'success');
    } catch (caught) {
      await recordDiagnostic('error', 'storage', `storage move failed code=${getErrorCode(caught)}`);
      setError(getErrorMessage(caught, '移动失败，请重试'));
    } finally {
      setBusy(null);
    }
  };

  const askTrash = () => {
    if (!meta || busy) return;
    openDialog({
      title: '移入废纸篓？',
      message: `“${meta.title || '未命名文稿'}”将移入废纸篓，之后可在文稿库的废纸篓中恢复或永久删除。`,
      confirmLabel: '移入废纸篓',
      tone: 'danger',
      onConfirm: async () => {
        await api.runExternal(() => vaultService.trashNote(api.noteId));
        await api.refreshMeta();
        showToast('已移入废纸篓', 'success');
        await api.exitToLibrary();
      },
    });
  };

  const disabled = busy !== null;

  return (
    <BottomSheet
      kind="more"
      title="文稿功能"
      subtitle={currentNotebook ? `${title} · ${currentNotebook.name}` : title}
      onClose={closeSheet}
    >
      {error && (
        <p role="alert" className="mb-3 rounded-xl bg-[color:var(--seal-soft)] px-3 py-2 text-xs leading-relaxed text-seal">{error}</p>
      )}
      <div className="grid grid-cols-2 gap-2" data-testid="workspace-actions">
        {NAV_TILES.map((tile) => {
          const Icon = tile.icon;
          return (
            <button
              key={tile.sheet}
              type="button"
              data-testid={tile.testId}
              onClick={() => openSheet(tile.sheet)}
              className="ink-tap flex min-h-[100px] min-w-0 flex-col items-start rounded-2xl border border-rule bg-wash p-3 text-left transition active:scale-[0.98] active:bg-tint-soft"
            >
              <span className="flex w-full items-center justify-between">
                <span className="grid h-8 w-8 place-items-center rounded-xl bg-tint-soft text-tint">
                  <Icon size={16} aria-hidden="true" />
                </span>
                <ChevronRight size={15} className="text-ink-3" aria-hidden="true" />
              </span>
              <span className="mt-2 text-[13px] font-semibold leading-snug text-ink">{tile.label}</span>
              <span className="mt-0.5 text-[10px] leading-snug text-ink-3">{tile.description}</span>
            </button>
          );
        })}
      </div>

      <div className="mt-5 rounded-2xl border border-rule p-3.5">
        <h3 className="text-xs font-semibold tracking-wide text-ink-2">文稿信息</h3>
        <label htmlFor="rename-note-input" className="mt-3 block text-[11px] font-medium text-ink-3">文稿标题</label>
        <div className="mt-1.5 flex items-center gap-2">
          <input
            id="rename-note-input"
            data-testid="rename-input"
            aria-label="文稿标题"
            value={titleDraft}
            onChange={(event) => { setTitleDraft(event.target.value); setError(null); }}
            disabled={disabled}
            maxLength={120}
            autoComplete="off"
            className="h-11 min-w-0 flex-1 rounded-xl border border-rule bg-wash px-3 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-tint disabled:opacity-60"
          />
          <button
            type="button"
            data-testid="rename-save-button"
            aria-label="保存标题"
            disabled={disabled}
            onClick={() => void saveTitle()}
            className="ink-tap inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-tint px-3 text-xs font-semibold text-tint disabled:opacity-45"
          >
            {busy === 'rename' ? <LoaderCircle size={15} className="ink-spin" aria-hidden="true" /> : <Save size={15} aria-hidden="true" />}
            {busy === 'rename' ? '保存中…' : '保存标题'}
          </button>
        </div>
        <p className="mt-2 text-[10px] leading-relaxed text-ink-3">标题对应正文首个一级标题（# 标题）；没有时会自动补在新稿开头。</p>

        <label htmlFor="move-target-select" className="mt-4 block text-[11px] font-medium text-ink-3">移动到笔记本</label>
        <div className="mt-1.5 flex items-center gap-2">
          <div className="flex h-11 min-w-0 flex-1 items-center gap-1.5 rounded-xl border border-rule bg-wash px-2.5 focus-within:border-tint">
            <FolderOpen size={15} className="shrink-0 text-ink-3" aria-hidden="true" />
            <select
              id="move-target-select"
              data-testid="move-target-select"
              aria-label="移动到笔记本"
              value={targetNotebook}
              disabled={disabled}
              onChange={(event) => setTargetNotebook(event.target.value)}
              className="h-full min-w-0 flex-1 bg-transparent text-sm text-ink outline-none disabled:opacity-60"
            >
              {orderedNotebooks.map((notebook) => (
                <option key={notebook.id} value={notebook.id}>{notebook.name}</option>
              ))}
            </select>
          </div>
          <button
            type="button"
            data-testid="move-note-button"
            disabled={disabled || !meta}
            onClick={() => void moveNote()}
            className="ink-tap inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl bg-tint px-3.5 text-xs font-semibold text-[color:var(--on-tint)] disabled:opacity-45"
          >
            {busy === 'move' ? <LoaderCircle size={15} className="ink-spin" aria-hidden="true" /> : <FolderOpen size={15} aria-hidden="true" />}
            {busy === 'move' ? '移动中…' : '移动文稿'}
          </button>
        </div>
        <p className="mt-2 text-[10px] leading-relaxed text-ink-3">移动前会先保存正文；移动期间正文暂不可编辑，不会改写正文内容，完成后继续写在新位置。</p>

        <div className="mt-4 flex items-center gap-2">
          <button
            type="button"
            data-testid="toggle-pin-workspace-button"
            aria-pressed={Boolean(meta?.isPinned)}
            disabled={disabled || !meta}
            onClick={() => void togglePin()}
            className="ink-tap inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-rule px-3 text-xs font-medium text-ink-2 active:bg-wash disabled:opacity-45"
          >
            {busy === 'pin' ? <LoaderCircle size={15} className="ink-spin" aria-hidden="true" /> : <Pin size={15} fill={meta?.isPinned ? 'currentColor' : 'none'} className={meta?.isPinned ? 'text-tint' : ''} aria-hidden="true" />}
            {meta?.isPinned ? '取消置顶' : '置顶文稿'}
          </button>
          <button
            type="button"
            data-testid="trash-from-workspace-button"
            disabled={disabled || !meta}
            onClick={askTrash}
            className="ink-tap inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-[color:var(--seal-line)] px-3 text-xs font-medium text-seal active:bg-[color:var(--seal-soft)] disabled:opacity-45"
          >
            <Trash2 size={15} aria-hidden="true" />
            移入废纸篓
          </button>
        </div>
      </div>

      <p className="mt-4 text-center text-[11px] leading-relaxed text-ink-3">
        {derived.wordCount} 字 · 约 {derived.readingMinutes || 0} 分钟{meta?.updatedAt ? ` · 最近保存于 ${formatDateTime(meta.updatedAt)}` : ''}
      </p>
    </BottomSheet>
  );
}
