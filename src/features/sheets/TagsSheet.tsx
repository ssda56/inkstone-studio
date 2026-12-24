import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Hash, LoaderCircle, Plus, X } from 'lucide-react';
import { collectTagRecords, normalizeTagName, type NoteTagRecord, type TagSource } from '@/core/frontmatter';
import { recordDiagnostic } from '@/platform/diagnostics';
import { vaultService, type RemoveTagOptions } from '@/core/vaultService';
import { BottomSheet } from '@/features/common/BottomSheet';
import { getErrorCode, getErrorMessage } from '@/store/errors';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';
import type { WorkspaceApi } from '@/features/workspace/workspaceApi';

const SOURCE_LABEL: Record<TagSource, string> = {
  yaml: 'YAML 文首',
  inline: '正文 #标签',
  both: '双来源',
};

const SOURCE_BADGE: Record<TagSource, string> = {
  yaml: 'bg-tint-soft text-tint',
  inline: 'bg-wash text-ink-2',
  both: 'bg-[color:var(--seal-soft)] text-seal',
};

export function TagsSheet({ api }: { api: WorkspaceApi }) {
  const closeSheet = useUiStore((state) => state.closeSheet);
  const openSheet = useUiStore((state) => state.openSheet);
  const openDialog = useUiStore((state) => state.openDialog);
  const showToast = useUiStore((state) => state.showToast);
  const title = useEditorStore((state) => state.title);
  const [content, setContent] = useState<string | null>(null);
  const [tags, setTags] = useState<NoteTagRecord[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const text = await api.getLiveContent();
    setContent(text);
    setTags(collectTagRecords(api.noteId, text));
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    void api.getLiveContent()
      .then((text) => {
        if (cancelled) return;
        setContent(text);
        setTags(collectTagRecords(api.noteId, text));
      })
      .catch((caught) => { if (!cancelled) { setContent(''); setError(getErrorMessage(caught, '读取标签失败')); } });
    return () => { cancelled = true; };
  }, [api]);

  const addTag = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    let normalized: string;
    try {
      normalized = normalizeTagName(input.trim());
    } catch {
      normalized = '';
    }
    if (!normalized) {
      setError('请输入有效的标签名称');
      return;
    }
    setBusy('add');
    setError(null);
    try {
      await api.runExternal(() => vaultService.addYamlTag(api.noteId, normalized));
      await refresh();
      setInput('');
      showToast(`已添加标签 #${normalized}`, 'success');
    } catch (caught) {
      await recordDiagnostic('error', 'saver', `tag add failed code=${getErrorCode(caught)}`);
      setError(getErrorMessage(caught, '添加标签失败，请检查标签名称'));
    } finally {
      setBusy(null);
    }
  };

  const applyRemoval = async (tag: string, options: RemoveTagOptions) => {
    setBusy(`remove:${tag}`);
    setError(null);
    try {
      await api.runExternal(() => vaultService.removeTag(api.noteId, tag, options));
      await refresh();
      showToast(`已移除标签 #${tag}`, 'success');
    } catch (caught) {
      await recordDiagnostic('error', 'saver', `tag remove failed code=${getErrorCode(caught)}`);
      setError(getErrorMessage(caught, '移除标签失败，请重试'));
      throw caught;
    } finally {
      setBusy(null);
    }
  };

  const requestRemove = async (tag: string) => {
    if (busy) return;
    let plan;
    try {
      plan = await vaultService.getTagRemovalPlan(api.noteId, tag);
    } catch (caught) {
      setError(getErrorMessage(caught, '读取标签来源失败'));
      return;
    }
    if (!plan.source) {
      await refresh().catch(() => undefined);
      return;
    }
    if (!plan.requiresInlineConfirmation) {
      void applyRemoval(tag, { removeInline: false }).catch(() => undefined);
      return;
    }
    const first = plan.inlineOccurrences[0];
    const count = plan.inlineOccurrences.length;
    const where = first ? `第 ${first.line} 行第 ${first.column} 列` : '正文中';
    const inlineNote = count > 1 ? `正文中共有 ${count} 处 #${tag}（首处在${where}）` : `正文中有一处 #${tag}（位于${where}）`;
    openDialog({
      title: `移除标签 #${tag}？`,
      message: plan.yamlPresent
        ? `${inlineNote}，文首 YAML 的 tags 里也记录了它。\n移除正文标签会改动文章语句，请选择范围：`
        : `${inlineNote}，仅来自正文。\n确认后只移除正文里的 #${tag} 写法，其他文字保持不变。`,
      ...(plan.yamlPresent
        ? {
            secondaryLabel: '仅移除 YAML 引用',
            onSecondary: () => applyRemoval(tag, { removeInline: false }),
          }
        : {}),
      confirmLabel: plan.yamlPresent ? '同时移除正文标签' : '移除正文标签',
      onConfirm: () => applyRemoval(tag, { removeInline: true, confirmed: true }),
    });
  };

  return (
    <BottomSheet
      kind="tags"
      title="标签管理"
      subtitle={title || undefined}
      onClose={closeSheet}
      onBack={() => openSheet('more')}
    >
      <form onSubmit={(event) => void addTag(event)} className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="new-tag-input" className="text-xs font-medium text-ink-3">添加标签（写入文首 YAML）</label>
          <div className="mt-1.5 flex h-11 items-center gap-1.5 rounded-xl border border-rule bg-wash px-3 focus-within:border-tint">
            <Hash size={15} className="shrink-0 text-ink-3" aria-hidden="true" />
            <input
              id="new-tag-input"
              data-testid="tag-input"
              aria-label="新标签"
              value={input}
              onChange={(event) => { setInput(event.target.value); setError(null); }}
              disabled={busy !== null}
              maxLength={40}
              placeholder="如：灵感、读书笔记"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-3 disabled:opacity-60"
            />
          </div>
        </div>
        <button
          type="submit"
          data-testid="tag-add-button"
          disabled={busy !== null || input.trim().length === 0}
          className="ink-tap inline-flex h-11 shrink-0 items-center gap-1 rounded-xl bg-tint px-3.5 text-sm font-semibold text-[color:var(--on-tint)] disabled:opacity-45"
        >
          {busy === 'add' ? <LoaderCircle size={15} className="ink-spin" aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}
          {busy === 'add' ? '添加中…' : '添加'}
        </button>
      </form>
      <p className="mt-2.5 text-[11px] leading-relaxed text-ink-3">
        正文里以 #标签 书写的词会自动识别为“正文”来源；同一个标签同时出现在 YAML 与正文时记为“双来源”。移除时会先告知来源并请你确认。
      </p>
      {error && (
        <p role="alert" className="mt-3 rounded-xl bg-[color:var(--seal-soft)] px-3 py-2 text-xs leading-relaxed text-seal">{error}</p>
      )}
      {content === null ? (
        <div role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-ink-3">
          <LoaderCircle size={15} className="ink-spin" aria-hidden="true" />
          正在读取标签…
        </div>
      ) : tags.length === 0 ? (
        <div data-testid="tags-empty" className="mt-4 rounded-2xl border border-dashed border-rule px-4 py-8 text-center">
          <p className="font-display text-[15px] text-ink">这篇文稿还没有标签</p>
          <p className="mt-1.5 text-xs leading-relaxed text-ink-3">在上方添加一个，或在正文里写下 #标签，它们都会汇总到文稿库的标签条。</p>
        </div>
      ) : (
        <>
          <div className="mb-1.5 mt-4 flex items-center justify-between text-[11px] text-ink-3">
            <span>当前标签</span>
            <span>{tags.length} 个</span>
          </div>
          <ul data-testid="tag-list" className="space-y-2">
            {tags.map((record) => (
              <li
                key={record.id}
                data-testid="tag-item"
                data-tag={record.tag}
                data-source={record.source}
                className="flex items-center gap-2 rounded-2xl border border-rule bg-wash px-3 py-2.5"
              >
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-tint-soft text-tint">
                  <Hash size={15} aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="ink-break text-sm font-medium leading-snug text-ink">{record.tag}</p>
                  <span data-testid="tag-source-badge" className={`mt-1 inline-block rounded-full px-1.5 py-0.5 text-[10px] font-medium ${SOURCE_BADGE[record.source]}`}>
                    {SOURCE_LABEL[record.source]}
                  </span>
                </div>
                <button
                  type="button"
                  data-testid="remove-tag-button"
                  aria-label={`移除标签 ${record.tag}`}
                  disabled={busy !== null}
                  onClick={() => void requestRemove(record.tag)}
                  className="ink-tap grid h-9 w-9 shrink-0 place-items-center rounded-full text-ink-3 active:bg-[color:var(--seal-soft)] active:text-seal disabled:opacity-40"
                >
                  {busy === `remove:${record.tag}` ? <LoaderCircle size={15} className="ink-spin" aria-hidden="true" /> : <X size={16} aria-hidden="true" />}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="mt-4 text-[11px] leading-relaxed text-ink-3">
        写入或移除 YAML 标签只会改动文首的 tags 字段，其余自定义字段、注释与正文格式保持不变；所有修改经 SaveCoordinator 提交，并保留历史快照。
      </p>
    </BottomSheet>
  );
}
