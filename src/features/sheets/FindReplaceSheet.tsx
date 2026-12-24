import { useEffect, useMemo, useState } from 'react';
import { CaseSensitive, Replace, ReplaceAll, Search } from 'lucide-react';
import { saveCoordinator } from '@/core/saveCoordinator';
import { recordDiagnostic } from '@/platform/diagnostics';
import { BottomSheet } from '@/features/common/BottomSheet';
import { getErrorCode, getErrorMessage } from '@/store/errors';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';
import type { WorkspaceApi } from '@/features/workspace/workspaceApi';
import { findLiteralMatches, replaceAllMatches, replaceSingleMatch } from './findReplace';

type BusyAction = 'single' | 'all' | null;
interface Notice { tone: 'success' | 'error' | 'info'; text: string }

export function FindReplaceSheet({ api }: { api: WorkspaceApi }) {
  const closeSheet = useUiStore((state) => state.closeSheet);
  const showToast = useUiStore((state) => state.showToast);
  const mode = useEditorStore((state) => state.mode);
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [content, setContent] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.getLiveContent()
      .then((text) => { if (!cancelled) setContent(text); })
      .catch(() => { if (!cancelled) setContent(''); });
    return () => { cancelled = true; };
  }, [api]);

  const matches = useMemo(
    () => (content === null ? [] : findLiteralMatches(content, query, caseSensitive)),
    [content, query, caseSensitive],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, caseSensitive]);

  const safeIndex = matches.length === 0 ? 0 : Math.min(activeIndex, matches.length - 1);
  const editing = mode === 'edit';

  const move = (delta: number) => {
    if (matches.length === 0 || !editing) return;
    const next = (safeIndex + delta + matches.length) % matches.length;
    setActiveIndex(next);
    const target = matches[next];
    api.locateRange(target.from, target.to);
  };

  const refreshFromLive = async (fallback: string): Promise<string> => {
    try {
      const next = await api.getLiveContent();
      setContent(next);
      return next;
    } catch {
      setContent(fallback);
      return fallback;
    }
  };

  const replaceOne = async () => {
    if (!query || busy || content === null || matches.length === 0) return;
    const targetIndex = safeIndex;
    setBusy('single');
    setNotice(null);
    let replacedCount = 0;
    try {
      await api.runExternal(() => saveCoordinator.applyExternalMutation(api.noteId, (current) => {
        const outcome = replaceSingleMatch(current, query, replacement, caseSensitive, targetIndex);
        replacedCount = outcome.replaced;
        return outcome.replaced === 0 ? current : outcome.content;
      }, 'replace'));
      const next = await refreshFromLive(content);
      if (replacedCount === 0) {
        setNotice({ tone: 'error', text: '正文已变化，没有找到该处匹配，请重新查找。' });
      } else {
        const remaining = findLiteralMatches(next, query, caseSensitive).length;
        setActiveIndex((current) => Math.min(current, Math.max(0, remaining - 1)));
        setNotice({ tone: 'success', text: '已替换 1 处，修改已保存。' });
        showToast('已替换 1 处', 'success');
      }
    } catch (error) {
      await recordDiagnostic('error', 'saver', `replace failed code=${getErrorCode(error)}`);
      setNotice({ tone: 'error', text: getErrorMessage(error, '替换失败，正文未被修改') });
    } finally {
      setBusy(null);
    }
  };

  const replaceAll = async () => {
    if (!query || busy || content === null || matches.length === 0) return;
    setBusy('all');
    setNotice(null);
    let replacedCount = 0;
    try {
      await api.runExternal(() => saveCoordinator.applyExternalMutation(api.noteId, (current) => {
        const outcome = replaceAllMatches(current, query, replacement, caseSensitive);
        replacedCount = outcome.replaced;
        return outcome.replaced === 0 ? current : outcome.content;
      }, 'replace'));
      await refreshFromLive(content);
      setActiveIndex(0);
      if (replacedCount === 0) {
        setNotice({ tone: 'error', text: '正文已变化，没有可替换的匹配项。' });
      } else {
        setNotice({ tone: 'success', text: `已全部替换 ${replacedCount} 处，修改已保存。` });
        showToast(`已全部替换 ${replacedCount} 处`, 'success');
      }
    } catch (error) {
      await recordDiagnostic('error', 'saver', `replace failed code=${getErrorCode(error)}`);
      setNotice({ tone: 'error', text: getErrorMessage(error, '全部替换失败，正文未被修改') });
    } finally {
      setBusy(null);
    }
  };

  const actionsDisabled = busy !== null || content === null || query.length === 0 || matches.length === 0;
  const navDisabled = actionsDisabled || !editing;

  return (
    <BottomSheet kind="find" title="查找与替换" onClose={closeSheet}>
      <div className="space-y-3">
        <div>
          <label htmlFor="find-query-input" className="text-xs font-medium text-ink-3">查找</label>
          <div className="mt-1.5 flex h-11 items-center gap-2 rounded-xl border border-rule bg-wash px-3 focus-within:border-tint">
            <Search size={15} className="shrink-0 text-ink-3" aria-hidden="true" />
            <input
              id="find-query-input"
              data-testid="find-input"
              aria-label="查找内容"
              value={query}
              onChange={(event) => { setQuery(event.target.value); setNotice(null); }}
              disabled={busy !== null}
              placeholder="输入要查找的文字"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3 disabled:opacity-60"
            />
          </div>
        </div>
        <div>
          <label htmlFor="replace-with-input" className="text-xs font-medium text-ink-3">替换为</label>
          <div className="mt-1.5 flex h-11 items-center gap-2 rounded-xl border border-rule bg-wash px-3 focus-within:border-tint">
            <Replace size={15} className="shrink-0 text-ink-3" aria-hidden="true" />
            <input
              id="replace-with-input"
              data-testid="replace-input"
              aria-label="替换为"
              value={replacement}
              onChange={(event) => setReplacement(event.target.value)}
              disabled={busy !== null}
              placeholder="输入替换后的文字（留空表示删除）"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3 disabled:opacity-60"
            />
          </div>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span data-testid="find-count" aria-live="polite" className="text-xs text-ink-2">
          {content === null
            ? '正在读取正文…'
            : query.length === 0
              ? '输入文字后自动统计匹配处'
              : matches.length === 0
                ? '未找到匹配内容'
                : `第 ${safeIndex + 1} / ${matches.length} 处`}
        </span>
        <label className="ink-tap inline-flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-xs text-ink-2">
          <input
            type="checkbox"
            data-testid="find-case-sensitive"
            checked={caseSensitive}
            disabled={busy !== null}
            onChange={(event) => setCaseSensitive(event.target.checked)}
            className="h-4 w-4 rounded accent-[color:var(--tint)]"
          />
          <CaseSensitive size={14} aria-hidden="true" />
          区分大小写
        </label>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <button
          type="button"
          data-testid="find-prev"
          disabled={navDisabled}
          onClick={() => move(-1)}
          className="ink-tap h-10 rounded-xl border border-rule text-sm font-medium text-ink-2 disabled:opacity-40"
        >
          上一个匹配
        </button>
        <button
          type="button"
          data-testid="find-next"
          disabled={navDisabled}
          onClick={() => move(1)}
          className="ink-tap h-10 rounded-xl border border-rule text-sm font-medium text-ink-2 disabled:opacity-40"
        >
          下一个匹配
        </button>
      </div>
      {!editing && (
        <p className="mt-2 rounded-xl bg-tint-soft px-3 py-2 text-[11px] leading-relaxed text-tint">
          当前为纯阅读态：可直接替换或全部替换，结果会立即刷新到阅读纸面；定位匹配请切回编辑模式。
        </p>
      )}
      <div className="mt-3 grid grid-cols-2 gap-2">
        <button
          type="button"
          data-testid="replace-current"
          disabled={actionsDisabled || (busy !== null && busy !== 'single')}
          onClick={() => void replaceOne()}
          className="ink-tap inline-flex h-11 items-center justify-center gap-1.5 rounded-xl border border-tint px-3 text-sm font-semibold text-tint disabled:opacity-40"
        >
          {busy === 'single' ? <Replace size={15} className="ink-spin" aria-hidden="true" /> : <Replace size={15} aria-hidden="true" />}
          {busy === 'single' ? '替换中…' : '替换当前'}
        </button>
        <button
          type="button"
          data-testid="replace-all"
          disabled={actionsDisabled}
          onClick={() => void replaceAll()}
          className="ink-tap inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-tint px-3 text-sm font-semibold text-[color:var(--on-tint)] disabled:opacity-40"
        >
          {busy === 'all' ? <ReplaceAll size={15} className="ink-spin" aria-hidden="true" /> : <ReplaceAll size={15} aria-hidden="true" />}
          {busy === 'all' ? '替换中…' : '全部替换'}
        </button>
      </div>

      {notice && (
        <p
          data-testid="find-notice"
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={`mt-3 rounded-xl px-3 py-2 text-xs leading-relaxed ${notice.tone === 'error' ? 'bg-[color:var(--seal-soft)] text-seal' : notice.tone === 'success' ? 'bg-tint-soft text-tint' : 'bg-wash text-ink-2'}`}
        >
          {notice.text}
        </p>
      )}
      <p className="mt-4 text-[11px] leading-relaxed text-ink-3">
        查找为纯文字匹配（非正则）。每次替换都会经由 SaveCoordinator 串行提交并立即可恢复；输入法组合文字期间请先完成上屏。
      </p>
    </BottomSheet>
  );
}
