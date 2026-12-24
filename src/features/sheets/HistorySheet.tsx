import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, History as HistoryIcon, LoaderCircle } from 'lucide-react';
import type { SnapshotRecord, SnapshotReason } from '@/platform/types';
import { vaultService } from '@/core/vaultService';
import { BottomSheet } from '@/features/common/BottomSheet';
import { SNAPSHOT_REASON_LABELS, formatDateTime, formatReadingLabel } from '@/features/common/format';
import { getErrorMessage } from '@/store/errors';
import { useEditorStore } from '@/store/editorStore';
import { useHistoryStore, type SnapshotSummary } from '@/store/historyStore';
import { useUiStore } from '@/store/uiStore';
import type { WorkspaceApi } from '@/features/workspace/workspaceApi';
import { computeLineDiff, type DiffSummary } from './snapshotDiff';

const REASON_STYLES: Record<SnapshotReason, string> = {
  auto: 'bg-tint-soft text-tint',
  manual: 'bg-wash text-ink-2',
  'pre-restore': 'bg-[color:var(--seal-soft)] text-seal',
};

export function HistorySheet({ api }: { api: WorkspaceApi }) {
  const closeSheet = useUiStore((state) => state.closeSheet);
  const openDialog = useUiStore((state) => state.openDialog);
  const showToast = useUiStore((state) => state.showToast);
  const title = useEditorStore((state) => state.title);
  const snapshots = useHistoryStore((state) => state.snapshots);
  const loading = useHistoryStore((state) => state.loading);
  const error = useHistoryStore((state) => state.error);
  const busyAction = useHistoryStore((state) => state.busyAction);
  const loadSnapshots = useHistoryStore((state) => state.loadSnapshots);
  const createManualSnapshot = useHistoryStore((state) => state.createManualSnapshot);
  const rollbackToSnapshot = useHistoryStore((state) => state.rollbackToSnapshot);
  const deleteSnapshot = useHistoryStore((state) => state.deleteSnapshot);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<SnapshotRecord | null>(null);
  const [diff, setDiff] = useState<DiffSummary | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewSeq = useRef(0);

  useEffect(() => {
    void loadSnapshots(api.noteId);
    return () => { useHistoryStore.getState().reset(); };
  }, [api, loadSnapshots]);

  const totalWords = useMemo(() => snapshots.reduce((sum, item) => sum + item.wordCount, 0), [snapshots]);

  const clearPreview = () => {
    previewSeq.current += 1;
    setExpandedId(null);
    setPreview(null);
    setDiff(null);
    setPreviewError(null);
    setPreviewLoading(false);
  };

  const togglePreview = async (snapshot: SnapshotSummary) => {
    if (expandedId === snapshot.id) {
      clearPreview();
      return;
    }
    const seq = ++previewSeq.current;
    setExpandedId(snapshot.id);
    setPreview(null);
    setDiff(null);
    setPreviewError(null);
    setPreviewLoading(true);
    try {
      const [record, current] = await Promise.all([vaultService.getSnapshot(snapshot.id), api.getLiveContent()]);
      if (seq !== previewSeq.current) return;
      if (!record) {
        setPreviewError('这份快照已不存在');
        return;
      }
      setPreview(record);
      setDiff(computeLineDiff(record.content, current, 160));
    } catch (caught) {
      if (seq !== previewSeq.current) return;
      setPreviewError(getErrorMessage(caught, '读取快照失败'));
    } finally {
      if (seq === previewSeq.current) setPreviewLoading(false);
    }
  };

  const handleManual = async () => {
    if (busyAction) return;
    try {
      // Snapshot creation flushes pending edits and shares the vault external mutex.
      await api.runExternal(() => createManualSnapshot(api.noteId));
      showToast('已把当前版本存为快照', 'success');
    } catch (caught) {
      showToast(getErrorMessage(caught, '创建快照失败'), 'error');
    }
  };

  const askRollback = (snapshot: SnapshotSummary) => {
    openDialog({
      title: '回滚到这个历史版本？',
      message: `将用「${SNAPSHOT_REASON_LABELS[snapshot.reason]} · ${formatDateTime(snapshot.createdAt)}」覆盖当前正文。回滚前，当前正文会自动存为一份“回滚前备份”快照，可随时再次回滚。`,
      confirmLabel: '确认回滚',
      onConfirm: async () => {
        try {
          await api.runExternal(() => rollbackToSnapshot(api.noteId, snapshot.id));
          await api.refreshMeta();
          clearPreview();
          showToast('已回滚，回滚前版本已另存为快照', 'success');
        } catch (caught) {
          showToast(getErrorMessage(caught, '回滚失败，当前正文未丢失'), 'error');
          throw caught;
        }
      },
    });
  };

  const askDelete = (snapshot: SnapshotSummary) => {
    openDialog({
      title: '删除这份历史快照？',
      message: `将永久删除 ${formatDateTime(snapshot.createdAt)} 的「${SNAPSHOT_REASON_LABELS[snapshot.reason]}」，无法恢复。若它是某张图片的最后引用，对应图片也会被清理。`,
      confirmLabel: '删除快照',
      tone: 'danger',
      onConfirm: async () => {
        try {
          // Deletion can release the last image reference and trigger vault GC. Run it
          // under the shared external lock; runExternal already awaited a clean flushAll.
          await api.runExternal(() => deleteSnapshot(snapshot.id));
          if (expandedId === snapshot.id) clearPreview();
          showToast('已删除历史快照', 'success');
        } catch (caught) {
          showToast(getErrorMessage(caught, '删除快照失败'), 'error');
          throw caught;
        }
      },
    });
  };

  const busy = busyAction !== null;

  return (
    <BottomSheet
      kind="history"
      title="历史快照"
      subtitle={title ? `${title} · 共 ${snapshots.length} 份` : `共 ${snapshots.length} 份`}
      onClose={closeSheet}
      footer={(
        <div className="flex items-center gap-3">
          <p className="min-w-0 flex-1 text-[11px] leading-snug text-ink-3">
            每 2 分钟最多自动留一份，仅保留最近 10 份；回滚前一定另存备份。
          </p>
          <button
            type="button"
            data-testid="manual-snapshot-button"
            disabled={busy}
            onClick={() => void handleManual()}
            className="ink-tap inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-tint px-3.5 text-xs font-semibold text-[color:var(--on-tint)] disabled:opacity-60"
          >
            {busyAction === 'manual' ? <LoaderCircle size={15} className="ink-spin" aria-hidden="true" /> : <Camera size={15} aria-hidden="true" />}
            {busyAction === 'manual' ? '保存中…' : '保存当前为快照'}
          </button>
        </div>
      )}
    >
      {error && (
        <p role="alert" className="mb-3 rounded-xl bg-[color:var(--seal-soft)] px-3 py-2 text-xs leading-relaxed text-seal">{error}</p>
      )}
      {loading && snapshots.length === 0 ? (
        <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-ink-3">
          <LoaderCircle size={16} className="ink-spin" aria-hidden="true" />
          正在读取历史快照…
        </div>
      ) : snapshots.length === 0 ? (
        <div data-testid="history-empty" className="flex flex-col items-center rounded-2xl border border-dashed border-rule px-5 py-10 text-center">
          <div className="grid h-14 w-14 place-items-center rounded-2xl bg-tint-soft text-tint">
            <HistoryIcon size={24} aria-hidden="true" />
          </div>
          <p className="mt-3 font-display text-[16px] text-ink">还没有历史快照</p>
          <p className="mt-1.5 max-w-[17rem] text-xs leading-relaxed text-ink-3">
            继续写作时，内容发生变化且距上次自动快照满 2 分钟，砚台会自动留档；也可以点下方按钮立即保存当前版本。
          </p>
        </div>
      ) : (
        <>
          <div className="mb-2 flex items-center justify-between text-[11px] text-ink-3">
            <span>共 {snapshots.length} 份 · 累计 {totalWords} 字</span>
            {loading && <LoaderCircle size={13} className="ink-spin text-tint" aria-label="正在刷新" />}
          </div>
          <ul data-testid="snapshot-list" className="space-y-2.5">
            {snapshots.map((snapshot) => {
              const expanded = expandedId === snapshot.id;
              return (
                <li
                  key={snapshot.id}
                  data-testid="snapshot-item"
                  data-snapshot-id={snapshot.id}
                  data-reason={snapshot.reason}
                  className={`rounded-2xl border transition ${expanded ? 'border-[color:var(--tint-line)] bg-tint-soft' : 'border-rule bg-wash'}`}
                >
                  <div className="px-3.5 pb-3 pt-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${REASON_STYLES[snapshot.reason]}`}>
                        {SNAPSHOT_REASON_LABELS[snapshot.reason]}
                      </span>
                      <span className="text-[11px] text-ink-3">{formatDateTime(snapshot.createdAt)}</span>
                    </div>
                    <p className="mt-1.5 text-xs text-ink-2">
                      {snapshot.wordCount} 字 · 约 {formatReadingLabel(snapshot.readingMinutes)}
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="snapshot-preview-button"
                        aria-expanded={expanded}
                        aria-label={`${expanded ? '收起' : '预览'}快照 ${formatDateTime(snapshot.createdAt)}`}
                        onClick={() => void togglePreview(snapshot)}
                        className="ink-tap h-8 rounded-lg border border-rule px-2.5 text-xs font-medium text-ink-2 active:bg-wash"
                      >
                        {expanded ? '收起对比' : '预览与对比'}
                      </button>
                      <button
                        type="button"
                        data-testid="rollback-button"
                        aria-label={`回滚到 ${formatDateTime(snapshot.createdAt)} 的快照`}
                        disabled={busy}
                        onClick={() => askRollback(snapshot)}
                        className="ink-tap h-8 rounded-lg bg-tint px-2.5 text-xs font-semibold text-[color:var(--on-tint)] disabled:opacity-50"
                      >
                        {busyAction === 'rollback' ? '回滚中…' : '回滚到此版本'}
                      </button>
                      <button
                        type="button"
                        data-testid="delete-snapshot-button"
                        aria-label={`删除快照 ${formatDateTime(snapshot.createdAt)}`}
                        disabled={busy}
                        onClick={() => askDelete(snapshot)}
                        className="ink-tap ml-auto h-8 rounded-lg px-2 text-[11px] text-ink-3 active:bg-[color:var(--seal-soft)] active:text-seal disabled:opacity-50"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                  {expanded && (
                    <div data-testid="snapshot-detail" className="border-t border-rule px-3.5 pb-3.5 pt-3">
                      {previewLoading && (
                        <div role="status" className="flex items-center gap-2 text-xs text-ink-3">
                          <LoaderCircle size={14} className="ink-spin" aria-hidden="true" />
                          正在对比当前版本…
                        </div>
                      )}
                      {previewError && <p role="alert" className="text-xs text-seal">{previewError}</p>}
                      {preview && diff && (
                        <>
                          {diff.added === 0 && diff.removed === 0 ? (
                            <p data-testid="snapshot-diff-summary" className="rounded-xl bg-tint-soft px-3 py-2 text-xs text-tint">与当前版本完全一致。</p>
                          ) : (
                            <>
                              <p data-testid="snapshot-diff-summary" className="text-xs leading-relaxed text-ink-2">
                                与当前版本对比：
                                <span className="mx-1 font-medium text-tint">+{diff.added} 行新增</span>
                                <span className="font-medium text-seal">−{diff.removed} 行删除</span>
                              </p>
                              <div
                                data-testid="snapshot-diff"
                                className="ink-scroll ink-scrollbar-thin mt-2 max-h-56 overflow-auto rounded-xl border border-rule bg-paper p-2 font-mono text-[11px] leading-relaxed"
                              >
                                {diff.lines.map((line, index) => (
                                  <div
                                    key={index}
                                    className={`whitespace-pre-wrap break-words rounded px-1 ${line.type === 'added' ? 'bg-tint-soft text-tint' : line.type === 'removed' ? 'bg-[color:var(--seal-soft)] text-seal' : 'text-ink-3'}`}
                                  >
                                    <span aria-hidden="true" className="mr-1 inline-block w-3 select-none opacity-70">
                                      {line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ' '}
                                    </span>
                                    {line.text || ' '}
                                  </div>
                                ))}
                                {diff.truncated && (
                                  <p className="mt-1.5 px-1 text-[10px] text-ink-3">…仅显示前 {diff.lines.length} 行差异，完整快照可在回滚前查看原文。</p>
                                )}
                              </div>
                            </>
                          )}
                          <details data-testid="snapshot-raw" className="mt-2">
                            <summary className="cursor-pointer text-[11px] text-ink-3">查看这份快照的原文</summary>
                            <pre className="ink-break mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap rounded-xl border border-rule bg-paper p-2.5 font-mono text-[11px] leading-relaxed text-ink-2">{preview.content}</pre>
                          </details>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </BottomSheet>
  );
}
