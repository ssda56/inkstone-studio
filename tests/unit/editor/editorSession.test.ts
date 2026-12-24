import { markdown } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markdownExtensions } from '@/core/markdownEngine';
import { createEditorSession, type LivePreviewEditorHandle } from '@/editor/editorSession';
import { buildPreviewDecorations } from '@/editor/livePreviewPlugin';
import { ImageWidget, MathWidget, RuleWidget, TaskWidget } from '@/editor/widgets/inline';

function decorations(doc: string, anchor = 0, head = anchor, from = 0, to = doc.length) {
  const state = EditorState.create({ doc, selection: { anchor, head }, extensions: markdown({ extensions: markdownExtensions }) });
  const set = buildPreviewDecorations({ state, visibleRanges: [{ from, to }] });
  const result: Array<{ from: number; to: number; widget?: unknown; mark?: string }> = [];
  set.between(0, doc.length, (start, end, deco) => {
    result.push({ from: start, to: end, widget: deco.spec.widget, mark: deco.spec.class });
  });
  return result;
}

describe('viewport-only incremental preview', () => {
  it('bounds decorations to the requested viewport in a 100K document', () => {
    const doc = '# 前言\n\n**可见**\n\n' + '**后文**\n'.repeat(15000);
    const start = doc.indexOf('**可见');
    const end = doc.indexOf('**后文');
    const decos = decorations(doc, 0, 0, start, end);
    expect(decos.some(d => d.mark === 'ink-strong')).toBe(true);
    expect(decos.every(d => d.from >= start && d.to <= end)).toBe(true);
  });

  it('reveals raw syntax on every line touched by the selection', () => {
    const doc = '# 文稿\n**第一行**\n~~第二行~~\n第三行 *斜体*';
    const start = doc.indexOf('第一');
    const end = doc.indexOf('第二');
    const decos = decorations(doc, start, end);
    expect(decos.some(d => d.mark === 'ink-emphasis')).toBe(true);
    expect(decos.every(d => d.to < doc.indexOf('**') || d.from >= doc.indexOf('第三'))).toBe(true);
    expect(decorations('**光标在此**', 3)).toHaveLength(0);
  });

  it('uses compact widgets only; fences and display math stay source', () => {
    const doc = ['焦点', '', '- [x] 任务', '', '---', '', '![图片](../assets/test.png) $x$', '',
      '```mermaid', 'graph LR; $x$-->B', '```', '', '$$', '**重内容**', '$$'].join('\n');
    const decos = decorations(doc);
    const widgets = decos.filter(d => d.widget).map(d => d.widget?.constructor);
    expect(widgets).toEqual([TaskWidget, RuleWidget, ImageWidget, MathWidget]);
    expect(decos.every(d => d.to < doc.indexOf('```'))).toBe(true);
  });
});

describe('CM6 session', () => {
  let session: LivePreviewEditorHandle;
  afterEach(() => { session?.destroy(); document.body.replaceChildren(); });
  function open(initialContent = '开头', readOnly = false) {
    const onChange = vi.fn();
    const onCompositionChange = vi.fn();
    session = createEditorSession(document.body, {
      noteId: 'n', initialContent, initialRevision: 11, onChange, onCompositionChange, readOnly,
    });
    return { view: session.getView(), onChange, onCompositionChange };
  }

  it('defers writes and avoids rebuilding decorations until compositionend', async () => {
    const { view, onChange, onCompositionChange } = open('开头\n\n**原文**');
    const event = (type: string) => view.contentDOM.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
    expect(view.dom.querySelector('.ink-strong')).not.toBeNull();
    event('compositionstart');
    expect(session.isComposing()).toBe(true);
    view.dispatch({ changes: { from: 2, insert: 'pin' } });
    view.dispatch({ changes: { from: 2, to: 5, insert: '拼音' } });
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(view.dom.querySelector('.ink-strong')).not.toBeNull();
    expect(session.flush()).toBeNull();
    expect(session.applyExternal('旧稿', 12, 11)).toBe(false);
    expect(session.run('bold')).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    event('compositionend');
    await Promise.resolve();
    await Promise.resolve();
    expect(session.isComposing()).toBe(false);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('开头拼音\n\n**原文**', 12);
    expect(onCompositionChange.mock.calls).toEqual([[true], [false]]);
    expect(view.dom.querySelector('.ink-strong')).toBeNull();
  });

  it('requires a fresh, matching revision and does not echo external content', () => {
    const { view, onChange } = open();
    view.dispatch({ changes: { from: 2, insert: '一' } });
    const base = session.flush()!;
    view.dispatch({ changes: { from: 3, insert: '二' } });
    expect(session.applyExternal('慢结果', 20, base.revision)).toBe(false);
    expect(session.applyExternal('旧结果', 12, 13)).toBe(false);
    expect(session.getContent()).toBe('开头一二');
    expect(session.applyExternal('协调器替换', 14, 13)).toBe(true);
    expect(session.flush()).toEqual({ content: '协调器替换', revision: 14 });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('runs toolbar actions as undoable transactions and rejects unsafe images', () => {
    open('文稿');
    session.select(0, 2);
    expect(session.run('bold')).toBe(true);
    expect(session.getContent()).toBe('**文稿**');
    session.run('undo');
    expect(session.getContent()).toBe('文稿');
    session.run('task');
    expect(session.getContent()).toBe('- [ ] 文稿');
    expect(session.run('image', 'https://remote/file.jpg')).toBe(false);
    expect(session.run('image', '../assets/file.jpg')).toBe(true);
    expect(session.getContent()).toContain('](../assets/file.jpg)');
  });

  it('toggles a task through the document instead of a transient DOM state', () => {
    const { view, onChange } = open('标题\n\n- [ ] 事项');
    view.dom.querySelector<HTMLInputElement>('.ink-task')!.click();
    expect(session.getContent()).toBe('标题\n\n- [x] 事项');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('does not mutate a read-only note', () => {
    const { onChange } = open('只读', true);
    expect(session.run('heading')).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });
});
