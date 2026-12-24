import { useEffect, useMemo, useState } from 'react';
import { ListTree, RefreshCw } from 'lucide-react';
import { extractHeadings, type HeadingItem } from '@/core/metrics';
import { BottomSheet } from '@/features/common/BottomSheet';
import { formatDateTime, formatReadingLabel } from '@/features/common/format';
import { computeDerivedMetrics } from '@/store/editorMetrics';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';
import type { WorkspaceApi } from '@/features/workspace/workspaceApi';

export function OutlineSheet({ api }: { api: WorkspaceApi }) {
  const closeSheet = useUiStore((state) => state.closeSheet);
  const meta = useEditorStore((state) => state.meta);
  const [content, setContent] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.getLiveContent()
      .then((text) => { if (!cancelled) setContent(text); })
      .catch(() => { if (!cancelled) setContent(''); });
    return () => { cancelled = true; };
  }, [api]);

  const headings = useMemo<HeadingItem[]>(() => (content === null ? [] : extractHeadings(content)), [content]);
  const stats = useMemo(() => (content === null ? null : computeDerivedMetrics(content)), [content]);

  const jump = (heading: HeadingItem, index: number) => {
    api.locateOutlineHeading(heading.from, index);
    closeSheet();
  };

  const statCards = stats
    ? [
        { label: '字数', value: String(stats.wordCount) },
        { label: '阅读', value: formatReadingLabel(stats.readingMinutes) },
        { label: '段落', value: String(stats.paragraphs) },
        { label: '标题', value: String(stats.headings) },
        { label: '汉字', value: String(stats.cjkCharacters) },
        { label: '英文词', value: String(stats.latinWords) },
      ]
    : [];

  return (
    <BottomSheet
      kind="outline"
      title="大纲与统计"
      subtitle={meta ? `${meta.title} · 更新于 ${formatDateTime(meta.updatedAt)}` : undefined}
      onClose={closeSheet}
    >
      {content === null || stats === null ? (
        <div role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-ink-3">
          <RefreshCw size={15} className="ink-spin" aria-hidden="true" />
          正在统计…
        </div>
      ) : (
        <>
          <div data-testid="outline-stats" className="grid grid-cols-3 gap-2">
            {statCards.map((card) => (
              <div key={card.label} className="rounded-2xl border border-rule bg-wash px-2 py-3 text-center">
                <div className="font-display text-[17px] leading-tight text-ink">{card.value}</div>
                <div className="mt-1 text-[10px] tracking-wide text-ink-3">{card.label}</div>
              </div>
            ))}
          </div>
          <div className="mt-5 flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-ink-2">
              <ListTree size={15} className="text-tint" aria-hidden="true" />
              标题大纲
            </h3>
            <span className="text-[11px] text-ink-3">共 {headings.length} 个标题</span>
          </div>
          {headings.length === 0 ? (
            <div data-testid="outline-empty" className="mt-3 rounded-2xl border border-dashed border-rule px-4 py-7 text-center">
              <p className="font-display text-[15px] text-ink">还没有可跳转的标题</p>
              <p className="mt-1.5 text-xs leading-relaxed text-ink-3">在正文中用 # 标题（如 ## 小节名）写下层次，大纲会在这里自动生成。</p>
            </div>
          ) : (
            <ol data-testid="outline-list" className="mt-2 space-y-0.5">
              {headings.map((heading, index) => (
                <li key={heading.id}>
                  <button
                    type="button"
                    data-testid="outline-item"
                    data-level={heading.level}
                    aria-label={`跳转到标题：${heading.text}`}
                    onClick={() => jump(heading, index)}
                    style={{ paddingLeft: `${8 + Math.min(heading.level - 1, 5) * 14}px` }}
                    className="ink-tap flex w-full items-start gap-2 rounded-xl py-2 pr-2 text-left transition active:bg-wash"
                  >
                    <span className="mt-[3px] shrink-0 font-mono text-[10px] text-tint">H{heading.level}</span>
                    <span className={`ink-break min-w-0 flex-1 leading-snug ${heading.level === 1 ? 'font-display text-[15px] font-medium text-ink' : heading.level === 2 ? 'text-[14px] font-medium text-ink' : 'text-[13px] text-ink-2'}`}>
                      {heading.text}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}
          <p className="mt-4 text-center text-[11px] leading-relaxed text-ink-3">轻点标题即可在稿纸中定位；阅读态同样适用。</p>
        </>
      )}
    </BottomSheet>
  );
}
