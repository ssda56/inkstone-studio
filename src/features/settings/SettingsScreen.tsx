import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import {
  AlertCircle, AlignJustify, Archive, ArrowLeft, CheckCircle2, Database, FileText, LoaderCircle, Moon, RefreshCw, Share2,
  ShieldAlert, Sun, Trash2, Type, Upload,
} from 'lucide-react';
import type { ZipImportResult, ZipImportStage } from '@/core/exporters';
import type { DiagnosticLevel, DiagnosticLogRecord, DiagnosticSource } from '@/platform/types';
import { getStorageAdapter } from '@/platform';
import { clearDiagnostics, formatDiagnosticsForExport, listDiagnostics, recordDiagnostic } from '@/platform/diagnostics';
import { nativeBridge } from '@/platform/native';
import { saveCoordinator } from '@/core/saveCoordinator';
import {
  FONT_SIZE_MAX, FONT_SIZE_MIN, FONT_SIZE_STEP, LINE_HEIGHT_MAX, LINE_HEIGHT_MIN, LINE_HEIGHT_STEP,
} from '@/store/preferences';
import { describeExportError, getErrorCode, getErrorMessage } from '@/store/errors';
import { useUiStore } from '@/store/uiStore';
import { useVaultStore } from '@/store/vaultStore';
import { formatBytes, formatDateTime } from '@/features/common/format';
import { collectStorageStats, type StorageStats } from './storageStats';
import { cleanupUnreferencedAssetsExclusive, runVaultExternal } from '@/features/workspace/vaultExternal';

const SOURCE_LABELS: Record<DiagnosticSource, string> = {
  editor: '编辑',
  saver: '保存',
  storage: '存储',
  native: '原生',
  export: '导出',
  window: '全局',
};

const LEVEL_STYLES: Record<DiagnosticLevel, string> = {
  info: 'bg-tint-soft text-tint',
  warn: 'bg-wash text-ink-2',
  error: 'bg-[color:var(--seal-soft)] text-seal',
};

const IMPORT_STAGE_LABELS: Record<ZipImportStage, string> = {
  preflight: '校验备份版本、路径与完整性…',
  staging: '在内存中暂存文稿与图片…',
  assets: '写入图片资源…',
  notebooks: '准备笔记本映射…',
  notes: '逐篇写入文稿…',
  commit: '提交索引并校验…',
  rollback: '遇到问题，正在回滚本次恢复…',
  done: '恢复完成',
};

type BackupBusy = 'external' | 'share' | 'import' | null;
interface BackupMessage { tone: 'success' | 'error' | 'info'; text: string }

function SectionCard({ icon, title, subtitle, action, children }: {
  icon: ReactNode; title: string; subtitle?: string; action?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="paper-sheet rounded-3xl p-4 sm:p-5">
      <div className="flex items-start gap-2.5">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-tint-soft text-tint">{icon}</span>
        <div className="min-w-0 flex-1">
          <h2 className="font-display text-[17px] font-medium leading-snug text-ink">{title}</h2>
          {subtitle && <p className="mt-0.5 text-[11px] leading-relaxed text-ink-3">{subtitle}</p>}
        </div>
        {action}
      </div>
      <div className="mt-3.5">{children}</div>
    </section>
  );
}

export function SettingsScreen() {
  const theme = useUiStore((state) => state.theme);
  const fontSize = useUiStore((state) => state.fontSize);
  const lineHeight = useUiStore((state) => state.lineHeight);
  const dbSafeMode = useUiStore((state) => state.dbSafeMode);

  const [stats, setStats] = useState<StorageStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [logs, setLogs] = useState<DiagnosticLogRecord[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [backupBusy, setBackupBusy] = useState<BackupBusy>(null);
  const [backupMessage, setBackupMessage] = useState<BackupMessage | null>(null);
  const [importStage, setImportStage] = useState<ZipImportStage | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const refreshStats = useCallback(async () => {
    setStatsLoading(true);
    setStatsError(null);
    try {
      setStats(await collectStorageStats());
    } catch (error) {
      setStatsError(getErrorMessage(error, '读取存储信息失败'));
    } finally {
      setStatsLoading(false);
    }
  }, []);

  const refreshLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      setLogs(await listDiagnostics(60));
    } finally {
      setLogsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStats();
    void refreshLogs();
  }, [refreshStats, refreshLogs]);

  const close = () => useUiStore.getState().setSettingsOpen(false);
  const ui = useUiStore.getState();

  const changeFontSize = (value: number) => ui.setFontSize(value);
  const changeLineHeight = (value: number) => ui.setLineHeight(value);

  const exportBackup = async (mode: 'external' | 'share') => {
    if (backupBusy) return;
    setBackupBusy(mode);
    setBackupMessage(null);
    try {
      const { exportZipAndSaveExternal } = await import('@/core/exporters');
      const result = await exportZipAndSaveExternal(nativeBridge, {
        storageAdapter: getStorageAdapter(),
        coordinator: saveCoordinator,
        saveToExternal: mode === 'external',
      });
      const counts = result.manifest.counts;
      setBackupMessage({
        tone: 'success',
        text: mode === 'external'
          ? `已生成整库备份 ${result.fileName}（${counts.notes} 篇文稿 · ${counts.notebooks} 个笔记本 · ${counts.assets} 张图片）。请确认系统保存位置位于应用之外。`
          : `已生成并分享整库备份 ${result.fileName}（${counts.notes} 篇文稿）。`,
      });
      useUiStore.getState().showToast('整库 ZIP 备份已生成', 'success');
    } catch (error) {
      await recordDiagnostic('error', 'export', `export failed code=${getErrorCode(error)}`);
      setBackupMessage({ tone: 'error', text: `备份失败：${describeExportError(error, '请稍后重试')}` });
      useUiStore.getState().showToast('整库备份失败，请重试', 'error');
    } finally {
      setBackupBusy(null);
      void refreshLogs();
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files && input.files.length > 0 ? input.files[0] : null;
    input.value = '';
    if (!file || backupBusy) return;
    if (!/\.zip$/i.test(file.name) && file.type !== 'application/zip') {
      setBackupMessage({ tone: 'error', text: '请选择由砚台导出的 .zip 整库备份文件。' });
      return;
    }
    setBackupBusy('import');
    setBackupMessage(null);
    setImportStage('preflight');
    try {
      const { importZipBackup } = await import('@/core/exporters');
      // Import is a vault-wide external mutation: hold the shared mutex and only start
      // after a verified flushAll. Rejected/blocked flushes surface here, never silently.
      const result = await runVaultExternal<ZipImportResult>(() => importZipBackup(file, {
        storageAdapter: getStorageAdapter(),
        onProgress: (stage: ZipImportStage) => setImportStage(stage),
      }));
      await useVaultStore.getState().loadLibrary();
      await refreshStats();
      setBackupMessage({
        tone: 'success',
        text: `已从备份恢复：导入 ${result.importedNotes} 篇文稿、${result.importedNotebooks} 个笔记本、${result.importedAssets} 张图片${result.collisionCopies > 0 ? `；${result.collisionCopies} 篇重名文稿已保留副本` : ''}。${result.warnings.length > 0 ? ` 提示：${result.warnings.join('；')}` : ''}`,
      });
      useUiStore.getState().showToast('整库备份已恢复', 'success');
      await recordDiagnostic('info', 'storage', 'import ok');
    } catch (error) {
      await recordDiagnostic('error', 'storage', `import failed code=${getErrorCode(error)}`);
      setBackupMessage({ tone: 'error', text: `恢复失败，原有文库未被破坏：${describeExportError(error, '请确认 ZIP 文件完整且版本受支持')}` });
      useUiStore.getState().showToast('备份恢复失败，原有文库未受影响', 'error');
    } finally {
      setBackupBusy(null);
      setImportStage(null);
      void refreshStats();
      void refreshLogs();
    }
  };

  const askClearLogs = () => {
    if (logs.length === 0) return;
    ui.openDialog({
      title: '清空诊断日志？',
      message: '只会清空本机的脱敏运行日志，不会影响文稿、历史快照或设置。',
      confirmLabel: '清空日志',
      tone: 'danger',
      onConfirm: async () => {
        await clearDiagnostics();
        await refreshLogs();
        useUiStore.getState().showToast('诊断日志已清空', 'success');
      },
    });
  };

  const shareLogs = async () => {
    if (logs.length === 0) {
      ui.showToast('暂无诊断日志可分享', 'info');
      return;
    }
    try {
      const text = formatDiagnosticsForExport(logs);
      await nativeBridge.shareFile({
        fileName: `inkstone-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`,
        mimeType: 'text/plain',
        data: text,
      });
    } catch (error) {
      await recordDiagnostic('error', 'native', `share failed code=${getErrorCode(error)}`);
      useUiStore.getState().showToast('分享诊断日志失败', 'error');
    }
  };

  const askCleanupOrphanAssets = () => {
    if (backupBusy || dbSafeMode) return;
    ui.openDialog({
      title: '清理未被引用的图片？',
      message: '会先保存全部待落盘修改，再扫描所有文稿、恢复草稿、历史快照与待提交记录，只删除已确认没有任何引用的图片。若仍有输入法组字、保存失败或正文无法读取，本次清理会自动跳过，不会冒险删除。',
      confirmLabel: '安全清理',
      onConfirm: async () => {
        try {
          const removed = await cleanupUnreferencedAssetsExclusive();
          useUiStore.getState().showToast(
            removed > 0 ? `已清理 ${removed} 张未被引用的图片` : '没有可安全清理的未引用图片',
            'success',
          );
        } catch (error) {
          await recordDiagnostic('error', 'storage', `asset cleanup skipped code=${getErrorCode(error)}`);
          useUiStore.getState().showToast(`清理未执行：${getErrorMessage(error, '请先处理保存问题后重试')}`, 'error');
          throw error;
        } finally {
          await refreshStats();
        }
      },
    });
  };

  const usagePercent = stats && stats.estimatedUsage !== null && stats.estimatedQuota
    ? Math.min(100, Math.max(0, (stats.estimatedUsage / stats.estimatedQuota) * 100))
    : null;
  const statsRows: Array<{ label: string; value: string }> = stats ? [
    { label: '运行模式', value: stats.mode === 'capacitor' ? 'Android 原生 · 文件系统 + 本地索引' : 'Web 调试 · 本地 IndexedDB' },
    { label: '文稿', value: `${stats.notesTotal} 篇${stats.notesTrashed > 0 ? `（废纸篓 ${stats.notesTrashed} 篇）` : ''}` },
    { label: '笔记本', value: `${stats.notebooks} 个` },
    { label: '历史快照', value: `${stats.snapshots} 份` },
    { label: '图片资产', value: `${stats.assets} 张 · ${formatBytes(stats.assetBytes)}` },
    { label: '待恢复草稿', value: `${stats.drafts} 份` },
    {
      label: '本地存储占用',
      value: stats.estimatedUsage !== null
        ? `${formatBytes(stats.estimatedUsage)}${stats.estimatedQuota ? ` / 可用配额 ${formatBytes(stats.estimatedQuota)}` : ''}`
        : '当前环境未提供估算值',
    },
  ] : [];

  return (
    <section data-testid="settings-screen" className="ink-desk ink-safe-bottom relative flex h-full min-h-0 flex-col overflow-hidden">
      <header className="ink-safe-top ink-safe-x shrink-0 border-b border-rule bg-paper backdrop-blur">
        <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-3 pb-2.5 pt-3 sm:px-4">
          <button
            type="button"
            data-testid="settings-back"
            aria-label="返回文稿库"
            onClick={close}
            className="ink-tap grid h-10 w-10 shrink-0 place-items-center rounded-full text-ink-2 transition active:bg-wash"
          >
            <ArrowLeft size={20} aria-hidden="true" />
          </button>
          <div className="min-w-0 flex-1 leading-tight">
            <h1 className="font-display text-[20px] font-medium tracking-wide text-ink">设置</h1>
            <p className="mt-0.5 text-[10px] tracking-[0.12em] text-ink-3">配色 · 排版 · 存储与整库备份 · 脱敏日志</p>
          </div>
        </div>
      </header>

      <main className="ink-scroll ink-scrollbar-none min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div className="mx-auto w-full max-w-3xl space-y-3.5 px-4 pb-8 pt-4">
          {dbSafeMode && (
            <div role="alert" className="flex items-start gap-2 rounded-2xl border border-[color:var(--seal-line)] bg-paper px-3.5 py-3 text-xs leading-relaxed text-seal">
              <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
              <p className="min-w-0">当前处于只读安全模式：数据库未能正常打开或升级，砚台没有清空任何数据。请先查看下方诊断日志并尝试导出备份，不要卸载或清除应用数据。</p>
            </div>
          )}

          <SectionCard icon={<Sun size={18} aria-hidden="true" />} title="外观与排版" subtitle="主题同时同步系统状态栏；字号与行距即时应用到编辑与纯阅读纸面。">
            <div role="group" aria-label="主题" className="grid grid-cols-2 gap-2">
              <button
                type="button"
                data-testid="settings-theme-cobalt"
                aria-pressed={theme === 'cobalt'}
                onClick={() => ui.setTheme('cobalt')}
                className={`ink-tap flex h-11 items-center justify-center gap-1.5 rounded-xl border text-sm font-medium transition ${theme === 'cobalt' ? 'ink-chip-active' : 'border-rule bg-wash text-ink-2'}`}
              >
                <Sun size={16} aria-hidden="true" />
                青花 · 日间
              </button>
              <button
                type="button"
                data-testid="settings-theme-jade"
                aria-pressed={theme === 'jade'}
                onClick={() => ui.setTheme('jade')}
                className={`ink-tap flex h-11 items-center justify-center gap-1.5 rounded-xl border text-sm font-medium transition ${theme === 'jade' ? 'ink-chip-active' : 'border-rule bg-wash text-ink-2'}`}
              >
                <Moon size={16} aria-hidden="true" />
                墨玉 · 夜读
              </button>
            </div>

            <div className="mt-4 space-y-4">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="settings-font-size" className="flex items-center gap-1.5 text-xs font-medium text-ink-2">
                    <Type size={14} className="text-tint" aria-hidden="true" />
                    字号
                  </label>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="font-size-decrease"
                      aria-label="减小字号"
                      disabled={fontSize <= FONT_SIZE_MIN}
                      onClick={() => changeFontSize(fontSize - FONT_SIZE_STEP)}
                      className="ink-tap grid h-8 w-8 place-items-center rounded-lg border border-rule text-sm font-semibold text-ink-2 disabled:opacity-40"
                    >
                      −
                    </button>
                    <output htmlFor="settings-font-size" data-testid="font-size-value" className="w-12 text-center font-mono text-xs text-ink">{fontSize}px</output>
                    <button
                      type="button"
                      data-testid="font-size-increase"
                      aria-label="增大字号"
                      disabled={fontSize >= FONT_SIZE_MAX}
                      onClick={() => changeFontSize(fontSize + FONT_SIZE_STEP)}
                      className="ink-tap grid h-8 w-8 place-items-center rounded-lg border border-rule text-sm font-semibold text-ink-2 disabled:opacity-40"
                    >
                      +
                    </button>
                  </div>
                </div>
                <input
                  id="settings-font-size"
                  data-testid="font-size-input"
                  aria-label="字号"
                  type="range"
                  min={FONT_SIZE_MIN}
                  max={FONT_SIZE_MAX}
                  step={FONT_SIZE_STEP}
                  value={fontSize}
                  onChange={(event) => changeFontSize(Number(event.target.value))}
                  className="mt-2 h-6 w-full"
                />
              </div>
              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="settings-line-height" className="flex items-center gap-1.5 text-xs font-medium text-ink-2">
                    <AlignJustify size={14} className="text-tint" aria-hidden="true" />
                    行距
                  </label>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="line-height-decrease"
                      aria-label="减小行距"
                      disabled={lineHeight <= LINE_HEIGHT_MIN}
                      onClick={() => changeLineHeight(lineHeight - LINE_HEIGHT_STEP)}
                      className="ink-tap grid h-8 w-8 place-items-center rounded-lg border border-rule text-sm font-semibold text-ink-2 disabled:opacity-40"
                    >
                      −
                    </button>
                    <output htmlFor="settings-line-height" data-testid="line-height-value" className="w-12 text-center font-mono text-xs text-ink">{lineHeight.toFixed(2)}</output>
                    <button
                      type="button"
                      data-testid="line-height-increase"
                      aria-label="增大行距"
                      disabled={lineHeight >= LINE_HEIGHT_MAX}
                      onClick={() => changeLineHeight(lineHeight + LINE_HEIGHT_STEP)}
                      className="ink-tap grid h-8 w-8 place-items-center rounded-lg border border-rule text-sm font-semibold text-ink-2 disabled:opacity-40"
                    >
                      +
                    </button>
                  </div>
                </div>
                <input
                  id="settings-line-height"
                  data-testid="line-height-input"
                  aria-label="行距"
                  type="range"
                  min={LINE_HEIGHT_MIN}
                  max={LINE_HEIGHT_MAX}
                  step={LINE_HEIGHT_STEP}
                  value={lineHeight}
                  onChange={(event) => changeLineHeight(Number(event.target.value))}
                  className="mt-2 h-6 w-full"
                />
              </div>
            </div>

            <div
              data-testid="typography-preview"
              className="reading-prose mt-2 rounded-2xl border border-rule bg-wash px-4 py-3"
              style={{ fontSize: `${fontSize}px`, lineHeight }}
            >
              <p className="font-display text-ink" style={{ fontSize: '1.02em', lineHeight: 1.6 }}>砚台 · 排版预览</p>
              <p className="mt-1.5">清晨推开窗，天光落在瓷白稿纸上。A quiet line, kept only on this device.</p>
            </div>
          </SectionCard>

          <SectionCard
            icon={<Database size={18} aria-hidden="true" />}
            title="存储"
            subtitle="本地数据库与文件占用概览；统计只包含数量与字节，不读取正文展示。"
            action={(
              <button
                type="button"
                data-testid="refresh-storage-stats"
                aria-label="刷新存储信息"
                title="刷新存储信息"
                onClick={() => void refreshStats()}
                className="ink-tap grid h-8 w-8 shrink-0 place-items-center rounded-full text-ink-3 active:bg-wash"
              >
                <RefreshCw size={14} className={statsLoading ? 'ink-spin' : ''} aria-hidden="true" />
              </button>
            )}
          >
            {statsError && (
              <p role="alert" className="mb-2 rounded-xl bg-[color:var(--seal-soft)] px-3 py-2 text-xs leading-relaxed text-seal">读取存储统计失败：{statsError}</p>
            )}
            {!stats && statsLoading ? (
              <div role="status" className="flex items-center gap-2 py-3 text-xs text-ink-3">
                <LoaderCircle size={14} className="ink-spin" aria-hidden="true" />
                正在统计本地存储…
              </div>
            ) : !stats ? (
              <p className="text-xs text-ink-3">暂未取得存储统计，可轻点右上角刷新重试。</p>
            ) : (
              <div data-testid="storage-stats">
                <dl className="divide-y divide-[color:var(--rule)] text-xs">
                  {statsRows.map((row) => (
                    <div key={row.label} className="flex items-start justify-between gap-3 py-2">
                      <dt className="shrink-0 text-ink-3">{row.label}</dt>
                      <dd className="ink-break min-w-0 text-right font-medium text-ink-2">{row.value}</dd>
                    </div>
                  ))}
                </dl>
                {usagePercent !== null && (
                  <div className="mt-2.5" aria-hidden="true">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-wash">
                      <div className="h-full rounded-full bg-tint" style={{ width: `${Math.max(2, usagePercent)}%` }} />
                    </div>
                    <p className="mt-1 text-right text-[10px] text-ink-3">约占可用存储配额的 {usagePercent.toFixed(1)}%</p>
                  </div>
                )}
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-rule pt-3">
              <button
                type="button"
                data-testid="cleanup-orphan-assets-button"
                disabled={backupBusy !== null || dbSafeMode}
                onClick={askCleanupOrphanAssets}
                className="ink-tap inline-flex h-10 items-center gap-1.5 rounded-xl border border-rule bg-wash px-3 text-xs font-medium text-ink-2 active:bg-tint-soft disabled:opacity-45"
              >
                <Trash2 size={14} aria-hidden="true" />
                清理未引用的图片
              </button>
              <p className="min-w-0 flex-1 text-[10px] leading-relaxed text-ink-3">先保存并确认文库稳定；只清理所有文稿、快照、草稿均不再引用的图片。</p>
            </div>
          </SectionCard>

          <section data-testid="uninstall-warning" aria-label="卸载与数据丢失风险提示" className="rounded-3xl border border-[color:var(--seal-line)] bg-[color:var(--seal-soft)] p-4 sm:p-5">
            <div className="flex items-start gap-2.5">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-paper text-seal">
                <ShieldAlert size={18} aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="font-display text-[17px] font-medium leading-snug text-seal">卸载或清除应用数据会删除全部本地文稿</h2>
                <p className="mt-2 text-xs leading-relaxed text-ink-2">
                  砚台把文稿、图片、历史快照与设置保存在 <strong className="font-semibold text-ink">Android 应用私有目录</strong>。卸载应用、在系统设置中「清除应用数据」或清除存储，会把这些内容一并删除，系统不会替你保留。
                </p>
                <p className="mt-2 text-xs leading-relaxed text-ink-2">
                  请在卸载、换机或清除数据之前，把整库 ZIP 备份导出到<strong className="font-semibold text-ink">应用之外</strong>（系统分享、电脑、U 盘或你的云盘），并确认文件确实可用。
                </p>
              </div>
            </div>
          </section>

          <SectionCard icon={<Archive size={18} aria-hidden="true" />} title="备份与恢复" subtitle="整库 ZIP 可在应用外部保存与搬移，离线完成全部校验和写入。">
            <div className="grid gap-2">
              <button
                type="button"
                data-testid="backup-zip-external"
                disabled={backupBusy !== null}
                onClick={() => void exportBackup('external')}
                className="ink-tap inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-tint px-3 text-sm font-semibold text-[color:var(--on-tint)] shadow-sm disabled:opacity-55"
              >
                {backupBusy === 'external' ? <LoaderCircle size={17} className="ink-spin" aria-hidden="true" /> : <Archive size={17} aria-hidden="true" />}
                {backupBusy === 'external' ? '正在生成整库备份…' : '备份整库到外部（ZIP）'}
              </button>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  data-testid="backup-zip-share"
                  disabled={backupBusy !== null}
                  onClick={() => void exportBackup('share')}
                  className="ink-tap inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-rule bg-paper px-3 text-sm font-medium text-ink-2 active:bg-wash disabled:opacity-55"
                >
                  {backupBusy === 'share' ? <LoaderCircle size={16} className="ink-spin" aria-hidden="true" /> : <Share2 size={16} aria-hidden="true" />}
                  {backupBusy === 'share' ? '正在生成…' : '导出整库 ZIP 并分享'}
                </button>
                <button
                  type="button"
                  data-testid="backup-import-button"
                  disabled={backupBusy !== null || dbSafeMode}
                  onClick={() => importInputRef.current?.click()}
                  className="ink-tap inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-tint bg-paper px-3 text-sm font-medium text-tint active:bg-tint-soft disabled:opacity-50"
                >
                  {backupBusy === 'import' ? <LoaderCircle size={16} className="ink-spin" aria-hidden="true" /> : <Upload size={16} aria-hidden="true" />}
                  {backupBusy === 'import' ? '正在恢复备份…' : '从 ZIP 备份恢复'}
                </button>
              </div>
              <input
                ref={importInputRef}
                id="zip-import-input"
                data-testid="zip-import-input"
                type="file"
                accept=".zip,application/zip"
                aria-label="选择 ZIP 备份文件恢复"
                disabled={backupBusy !== null || dbSafeMode}
                onChange={(event) => void handleImportFile(event)}
                className="sr-only"
              />
            </div>
            {backupBusy === 'import' && importStage && (
              <p role="status" data-testid="import-progress" className="mt-2.5 flex items-center gap-2 rounded-xl bg-tint-soft px-3 py-2 text-xs text-tint">
                <LoaderCircle size={14} className="ink-spin shrink-0" aria-hidden="true" />
                {IMPORT_STAGE_LABELS[importStage]}
              </p>
            )}
            {backupMessage && (
              <div
                data-testid="backup-result"
                role={backupMessage.tone === 'error' ? 'alert' : 'status'}
                className={`ink-break mt-2.5 flex items-start gap-2 rounded-2xl px-3.5 py-3 text-xs leading-relaxed ${backupMessage.tone === 'error' ? 'bg-[color:var(--seal-soft)] text-seal' : 'bg-tint-soft text-ink-2'}`}
              >
                {backupMessage.tone === 'error' ? (
                  <AlertCircle size={16} className="mt-0.5 shrink-0 text-seal" aria-hidden="true" />
                ) : (
                  <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-tint" aria-hidden="true" />
                )}
                <p className="min-w-0">{backupMessage.text}</p>
              </div>
            )}
            <p className="mt-3 text-[11px] leading-relaxed text-ink-3">
              整库 ZIP 包含全部笔记本与文稿（含废纸篓）、图片、标签以及 manifest.json 中的置顶、排序与校验和。恢复前会校验版本号、拦截路径穿越与超大解压、逐文件核对 SHA-256；导入分阶段进行，失败自动回滚，重名文稿保留副本而不覆盖原文库。
            </p>
          </SectionCard>

          <SectionCard
            icon={<FileText size={18} aria-hidden="true" />}
            title="诊断日志"
            subtitle={`仅保存阶段、错误码、堆栈与脱敏标记；最多循环保留 300 条。当前显示最近 ${logs.length} 条。`}
            action={(
              <button
                type="button"
                data-testid="refresh-logs-button"
                aria-label="刷新诊断日志"
                title="刷新诊断日志"
                onClick={() => void refreshLogs()}
                className="ink-tap grid h-8 w-8 shrink-0 place-items-center rounded-full text-ink-3 active:bg-wash"
              >
                <RefreshCw size={14} className={logsLoading ? 'ink-spin' : ''} aria-hidden="true" />
              </button>
            )}
          >
            <div className="mb-2.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="share-logs-button"
                disabled={logs.length === 0}
                onClick={() => void shareLogs()}
                className="ink-tap inline-flex h-9 items-center gap-1.5 rounded-xl border border-rule px-3 text-xs font-medium text-ink-2 active:bg-wash disabled:opacity-40"
              >
                <Share2 size={14} aria-hidden="true" />
                分享日志
              </button>
              <button
                type="button"
                data-testid="clear-logs-button"
                disabled={logs.length === 0}
                onClick={askClearLogs}
                className="ink-tap inline-flex h-9 items-center gap-1.5 rounded-xl border border-rule px-3 text-xs font-medium text-ink-2 active:bg-wash disabled:opacity-40"
              >
                <Trash2 size={14} aria-hidden="true" />
                清空日志
              </button>
            </div>
            <p className="mb-2.5 text-[11px] leading-relaxed text-ink-3">日志绝不写入文稿正文、标题明文或剪贴板内容；如遇异常可刷新后查看，或将脱敏日志分享给开发者。</p>
            {logsLoading && logs.length === 0 ? (
              <div role="status" className="flex items-center gap-2 py-4 text-xs text-ink-3">
                <LoaderCircle size={14} className="ink-spin" aria-hidden="true" />
                正在读取日志…
              </div>
            ) : logs.length === 0 ? (
              <p data-testid="diagnostic-log-empty" className="rounded-2xl border border-dashed border-rule px-3 py-5 text-center text-xs text-ink-3">暂无诊断日志，砚台运行平静。</p>
            ) : (
              <ul data-testid="diagnostic-log-list" className="space-y-2">
                {logs.map((log, index) => (
                  <li key={log.id ?? `${log.createdAt}-${index}`} data-testid="diagnostic-log-row" className="rounded-xl border border-rule bg-wash px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      <span className={`rounded px-1.5 py-0.5 font-semibold uppercase ${LEVEL_STYLES[log.level]}`}>{log.level}</span>
                      <span className="rounded bg-wash px-1.5 py-0.5 text-ink-3">{SOURCE_LABELS[log.source] ?? log.source}</span>
                      <span className="text-ink-3">{formatDateTime(log.createdAt)}</span>
                    </div>
                    <p className="ink-break mt-1.5 font-mono text-[11px] leading-relaxed text-ink-2">{log.message}</p>
                    {log.stack && (
                      <pre className="ink-break mt-1.5 whitespace-pre-wrap rounded-lg bg-paper px-2 py-1.5 font-mono text-[10px] leading-relaxed text-ink-3">{log.stack}</pre>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>

          <p className="pb-2 text-center text-[11px] leading-relaxed text-ink-3">
            砚台移动版 · 纯端侧离线写作。所有文稿、图片与日志只保存在这台设备上。
          </p>
        </div>
      </main>
    </section>
  );
}
