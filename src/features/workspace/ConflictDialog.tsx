import { useState } from 'react';
import { AlertTriangle, Clock, FileWarning } from 'lucide-react';
import { saveCoordinator } from '@/core/saveCoordinator';
import { recordDiagnostic } from '@/platform/diagnostics';
import { formatDateTime } from '@/features/common/format';
import { getErrorCode, getErrorMessage } from '@/store/errors';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';
import { useVaultStore } from '@/store/vaultStore';

/**
 * Startup conflict resolution. Only metadata summaries live in Zustand; the two
 * candidate bodies stay in the storage layer / SaveCoordinator until the user chooses.
 */
export function ConflictDialog() {
  const open = useEditorStore((state) => state.conflictDialogOpen);
  const conflicts = useEditorStore((state) => state.conflicts);
  const [busyNoteId, setBusyNoteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!open || conflicts.length === 0) return null;

  const dismiss = () => {
    if (busyNoteId) return;
    setError(null);
    useEditorStore.getState().dismissConflictDialog();
  };

  const resolve = async (noteId: string, choice: 'draft' | 'disk') => {
    if (busyNoteId) return;
    setBusyNoteId(noteId);
    useUiStore.getState().setDialogBusy(true);
    setError(null);
    try {
      await saveCoordinator.resolveConflict(noteId, choice);
      useEditorStore.getState().syncConflicts();
      await useVaultStore.getState().loadLibrary();
      useUiStore.getState().showToast(
        choice === 'draft' ? '已恢复草稿版本，冲突副本仍保留在文稿库' : '已保留磁盘版本，草稿副本仍保留在文稿库',
        'success',
      );
    } catch (caught) {
      await recordDiagnostic('error', 'saver', `recovery failed code=${getErrorCode(caught)}`);
      setError(getErrorMessage(caught, '处理冲突失败，两份内容均未丢失，请重试'));
    } finally {
      setBusyNoteId(null);
      useUiStore.getState().setDialogBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[75] flex items-end justify-center p-4 sm:items-center" role="presentation">
      <div aria-hidden="true" data-testid="conflict-backdrop" className="ink-fade-in absolute inset-0 bg-[color:var(--overlay)]" />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label="发现未保存的恢复草稿"
        data-testid="conflict-dialog"
        className="relative z-10 flex max-h-[88dvh] w-full max-w-md flex-col overflow-hidden rounded-3xl border border-rule bg-paper p-5 text-ink shadow-2xl"
      >
        <div className="flex items-start gap-3">
          <span className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl bg-[color:var(--seal-soft)] text-seal">
            <FileWarning size={21} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-[19px] leading-snug text-ink">发现未保存的恢复草稿</h2>
            <p className="mt-1.5 text-xs leading-relaxed text-ink-2">
              上次写作可能被意外中断。磁盘版本与恢复草稿不一致，砚台两份都没有覆盖，请你决定保留哪一份。
            </p>
          </div>
        </div>

        <div className="ink-scroll ink-scrollbar-none mt-4 min-h-0 flex-1 space-y-2.5 overflow-y-auto">
          {conflicts.map((conflict) => {
            const busy = busyNoteId === conflict.noteId;
            const anyBusy = busyNoteId !== null;
            return (
              <article
                key={conflict.noteId}
                data-testid="conflict-item"
                data-note-id={conflict.noteId}
                className="rounded-2xl border border-rule bg-wash p-3.5"
              >
                <h3 className="ink-break font-display text-[16px] font-medium leading-snug text-ink">《{conflict.title}》</h3>
                <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-ink-3">
                  <Clock size={12} aria-hidden="true" />
                  草稿形成于 {formatDateTime(conflict.updatedAt)}
                </p>
                <p className="mt-2 flex items-start gap-1.5 text-[11px] leading-relaxed text-ink-2">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0 text-seal" aria-hidden="true" />
                  <span className="min-w-0">
                    {conflict.copyNoteId
                      ? '草稿已另存为文稿库中的「冲突副本」，可随时打开查看。'
                      : '草稿仍保留在恢复仓中，尚未生成冲突副本。'}
                    “保留磁盘版本”保留当前磁盘正文；“恢复草稿版本”会用草稿更新这篇文稿，并在写入前另存当前磁盘版的回滚前备份。
                  </span>
                </p>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    data-testid="conflict-keep-disk"
                    aria-label={`保留磁盘版本：${conflict.title}`}
                    disabled={anyBusy}
                    onClick={() => void resolve(conflict.noteId, 'disk')}
                    className="ink-tap h-10 rounded-xl border border-rule bg-paper px-3 text-xs font-medium text-ink-2 active:bg-wash disabled:opacity-45"
                  >
                    {busy ? '处理中…' : '保留磁盘版本'}
                  </button>
                  <button
                    type="button"
                    data-testid="conflict-restore-draft"
                    aria-label={`恢复草稿版本：${conflict.title}`}
                    disabled={anyBusy}
                    onClick={() => void resolve(conflict.noteId, 'draft')}
                    className="ink-tap h-10 rounded-xl bg-tint px-3 text-xs font-semibold text-[color:var(--on-tint)] disabled:opacity-45"
                  >
                    {busy ? '正在恢复…' : '恢复草稿版本'}
                  </button>
                </div>
              </article>
            );
          })}
        </div>

        {error && (
          <p role="alert" className="mt-3 rounded-xl bg-[color:var(--seal-soft)] px-3 py-2 text-xs leading-relaxed text-seal">{error}</p>
        )}

        <div className="mt-4 flex items-center gap-3">
          <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink-3">稍后处理不会删除草稿；可从文稿库顶部的“处理冲突”再次打开。</p>
          <button
            type="button"
            data-testid="conflict-later"
            disabled={busyNoteId !== null}
            onClick={dismiss}
            className="ink-tap h-10 shrink-0 rounded-xl border border-rule px-4 text-sm font-medium text-ink-2 disabled:opacity-45"
          >
            稍后处理
          </button>
        </div>
      </div>
    </div>
  );
}
