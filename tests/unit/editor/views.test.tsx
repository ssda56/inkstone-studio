import { createRef, StrictMode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { LivePreviewEditor, type LivePreviewEditorHandle } from '@/editor/LivePreviewEditor';
import { KeyboardToolbar } from '@/editor/KeyboardToolbar';
import { ReadingView } from '@/editor/ReadingView';

describe('mobile editor React boundary', () => {
  it('retains the CM instance and unsaved content on status renders, recreates only for a new note', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const ref = createRef<LivePreviewEditorHandle>();
    const onChange = vi.fn();
    function render(id: string, content: string) {
      flushSync(() => root.render(<StrictMode>
        <LivePreviewEditor ref={ref} noteId={id} initialContent={content} onChange={onChange} />
        <KeyboardToolbar onCommand={command => ref.current?.run(command)} onImage={vi.fn()} onDismissKeyboard={vi.fn()} />
      </StrictMode>));
    }
    try {
      render('a', '甲');
      const view = ref.current!.getView();
      host.querySelector<HTMLButtonElement>('[aria-label=标题]')!.click();
      render('a', '过期正文');
      expect(ref.current?.getView()).toBe(view);
      expect(ref.current?.getContent()).toBe('# 甲');
      expect(onChange).toHaveBeenCalledTimes(1);
      render('b', '乙');
      expect(ref.current?.getView()).not.toBe(view);
      expect(ref.current?.getContent()).toBe('乙');
      expect(host.querySelectorAll('.cm-editor')).toHaveLength(1);
    } finally { root.unmount(); }
  });

  it('does not install a late image from another note or create editable HTML in reading mode', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    let finish!: (url: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    try {
      flushSync(() => root.render(<ReadingView content="![甲](../assets/one.png)" resolveAssetUrl={() => pending} />));
      flushSync(() => root.render(<ReadingView content="# 乙" />));
      finish('data:image/png;base64,AA==');
      await pending;
      expect(host.querySelector('h1')?.textContent).toBe('乙');
      expect(host.querySelector('img, [contenteditable], .cm-editor')).toBeNull();
    } finally { root.unmount(); }
  });
});
