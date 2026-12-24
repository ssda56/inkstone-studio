import { useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  AlertCircle, Archive, CheckCircle2, ChevronRight, FileText, FileType, Globe, Image as ImageIcon, LoaderCircle, ShieldCheck,
} from 'lucide-react';
import type { ExportFormat } from '@/core/exporters';
import { nativeBridge } from '@/platform/native';
import { getStorageAdapter } from '@/platform';
import { saveCoordinator } from '@/core/saveCoordinator';
import { recordDiagnostic } from '@/platform/diagnostics';
import { BottomSheet } from '@/features/common/BottomSheet';
import { describeExportError, getErrorCode } from '@/store/errors';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';
import type { WorkspaceApi } from '@/features/workspace/workspaceApi';

interface FormatOption {
  id: ExportFormat;
  label: string;
  ext: string;
  description: string;
  testId: string;
  icon: LucideIcon;
}

const FORMATS: FormatOption[] = [
  {
    id: 'markdown',
    label: '导出 Markdown',
    ext: '.md',
    description: '完整保留 YAML Frontmatter、标签与正文',
    testId: 'export-markdown',
    icon: FileText,
  },
  {
    id: 'html',
    label: '导出离线 HTML',
    ext: '.html',
    description: '单文件自包含：内联图片、字体、公式与静态图表，禁止脚本与外链',
    testId: 'export-html',
    icon: Globe,
  },
  {
    id: 'docx',
    label: '导出 Word 文档',
    ext: '.docx',
    description: '标准 Word 文件，内嵌本地图片，可用 Word / WPS 打开',
    testId: 'export-docx',
    icon: FileType,
  },
  {
    id: 'png',
    label: '导出长图 PNG',
    ext: '.png',
    description: '750px 书卷稿纸，使用当前双境配色，超长时按段落自动分图',
    testId: 'export-png',
    icon: ImageIcon,
  },
  {
    id: 'zip',
    label: '导出整库 ZIP 备份',
    ext: '.zip',
    description: '打包全部笔记本、文稿、标签与图片，并保存到应用外部',
    testId: 'export-zip',
    icon: Archive,
  },
];

interface ExportResult { tone: 'success' | 'error'; text: string }

export function ExportSheet({ api }: { api: WorkspaceApi }) {
  const closeSheet = useUiStore((state) => state.closeSheet);
  const showToast = useUiStore((state) => state.showToast);
  const title = useEditorStore((state) => state.title);
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);

  const handleExport = async (format: ExportFormat) => {
    if (busy) return;
    setBusy(format);
    setResult(null);
    try {
      const { exportNoteAndShare, exportZipAndSaveExternal, collectImageParts } = await import('@/core/exporters');
      if (format === 'zip') {
        const archive = await exportZipAndSaveExternal(nativeBridge, {
          storageAdapter: getStorageAdapter(),
          coordinator: saveCoordinator,
          saveToExternal: true,
        });
        const counts = archive.manifest.counts;
        setResult({
          tone: 'success',
          text: `已生成整库备份 ${archive.fileName}（${counts.notes} 篇文稿 · ${counts.notebooks} 个笔记本 · ${counts.assets} 张图片）。请确认已保存到应用之外的位置。`,
        });
        showToast('整库 ZIP 备份已生成', 'success');
      } else {
        const artifact = await exportNoteAndShare(api.noteId, format, nativeBridge, {
          theme: useUiStore.getState().theme,
          storageAdapter: getStorageAdapter(),
          coordinator: saveCoordinator,
        });
        const parts = format === 'png' ? collectImageParts(artifact) : [artifact];
        const names = parts.map((part) => part.fileName).join('、');
        const warnings = Array.from(new Set(parts.flatMap((part) => part.warnings ?? [])));
        const splitNote = format === 'png' && parts.length > 1 ? ` 篇幅较长，已自动拆为 ${parts.length} 张。` : '';
        setResult({
          tone: 'success',
          text: `已生成 ${names}。${splitNote}${warnings.length > 0 ? ` 注意：${warnings.join('；')}` : ''}`,
        });
        showToast(format === 'png' && parts.length > 1 ? `长图已生成，共 ${parts.length} 张` : '导出文件已生成', 'success');
      }
    } catch (error) {
      await recordDiagnostic('error', 'export', `export failed code=${getErrorCode(error)}`);
      setResult({ tone: 'error', text: `导出失败：${describeExportError(error, '生成文件时遇到问题，请重试')}` });
      showToast('导出失败，请重试', 'error');
    } finally {
      setBusy(null);
    }
  };

  const theme = useUiStore((state) => state.theme);

  return (
    <BottomSheet
      kind="export"
      title="导出与分享"
      subtitle={`${title || '未命名文稿'} · ${theme === 'cobalt' ? '青花配色' : '墨玉配色'}`}
      onClose={closeSheet}
    >
      <div className="flex items-start gap-2.5 rounded-2xl border border-rule bg-wash px-3.5 py-3 text-xs leading-relaxed text-ink-2">
        <ShieldCheck size={17} className="mt-0.5 shrink-0 text-tint" aria-hidden="true" />
        <p className="min-w-0">
          导出会锁定<strong className="font-semibold text-ink">点击瞬间</strong>的正文版本与图片引用；之后继续输入不会影响本次导出。全部文件在本机离线生成，随后交给系统分享或下载保存。
        </p>
      </div>

      <ul data-testid="export-formats" className="mt-3 space-y-2">
        {FORMATS.map((option) => {
          const Icon = option.icon;
          const active = busy === option.id;
          return (
            <li key={option.id}>
              <button
                type="button"
                data-testid={option.testId}
                aria-label={`${option.label}（${option.ext}）`}
                aria-busy={active}
                disabled={busy !== null}
                onClick={() => void handleExport(option.id)}
                className="ink-tap flex w-full items-center gap-3 rounded-2xl border border-rule bg-paper px-3 py-3 text-left shadow-sm transition active:scale-[0.995] active:bg-wash disabled:opacity-55"
              >
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-tint-soft text-tint">
                  <Icon size={19} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-baseline gap-x-1.5">
                    <span className="text-sm font-semibold text-ink">{option.label}</span>
                    <span className="font-mono text-[10px] text-ink-3">{option.ext}</span>
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-ink-3">{option.description}</span>
                </span>
                {active ? (
                  <LoaderCircle size={17} className="ink-spin shrink-0 text-tint" aria-hidden="true" />
                ) : (
                  <ChevronRight size={17} className="shrink-0 text-ink-3" aria-hidden="true" />
                )}
              </button>
            </li>
          );
        })}
      </ul>

      {busy && (
        <p role="status" className="mt-3 flex items-center gap-2 rounded-xl bg-tint-soft px-3 py-2 text-xs text-tint">
          <LoaderCircle size={14} className="ink-spin shrink-0" aria-hidden="true" />
          {busy === 'png' ? '正在排版并生成长图…（篇幅较长时可能需要数秒）' : busy === 'zip' ? '正在收集全部文稿与图片并生成 ZIP…' : '正在本地生成文件…'}
        </p>
      )}

      {result && (
        <div
          data-testid="export-result"
          role={result.tone === 'error' ? 'alert' : 'status'}
          className={`ink-break mt-3 flex items-start gap-2 rounded-2xl px-3.5 py-3 text-xs leading-relaxed ${result.tone === 'error' ? 'bg-[color:var(--seal-soft)] text-seal' : 'bg-tint-soft text-ink-2'}`}
        >
          {result.tone === 'error' ? (
            <AlertCircle size={16} className="mt-0.5 shrink-0 text-seal" aria-hidden="true" />
          ) : (
            <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-tint" aria-hidden="true" />
          )}
          <p className="min-w-0">{result.text}</p>
        </div>
      )}

      <p className="mt-4 text-[11px] leading-relaxed text-ink-3">
        提示：整库 ZIP 包含废纸篓与历史索引清单；恢复时先校验版本、路径与解压大小，重名文稿会保留副本，不会覆盖现有文库。可在「设置 → 备份与恢复」导入 ZIP。
      </p>
    </BottomSheet>
  );
}
