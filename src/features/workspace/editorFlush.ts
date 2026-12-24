import type { LivePreviewEditorHandle } from '@/editor/editorSession';

export interface EditorFlushResult {
  content: string;
  revision: number;
}

/**
 * Flush CM6 to SaveCoordinator. While an IME composition is active flush() returns null;
 * wait for compositionend and retry instead of snapshotting half-composed Pinyin.
 */
export async function flushEditorSafely(
  editor: LivePreviewEditorHandle | null,
  maxWaitMs = 1800,
): Promise<EditorFlushResult | null> {
  if (!editor) return null;
  const first = editor.flush();
  if (first) return first;
  const dom = editor.getView().contentDOM;
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    const result = await new Promise<EditorFlushResult | null>((resolve) => {
      let settled = false;
      const finish = (value: EditorFlushResult | null) => {
        if (settled) return;
        settled = true;
        dom.removeEventListener('compositionend', onCompositionEnd);
        window.clearTimeout(timer);
        resolve(value);
      };
      const onCompositionEnd = () => {
        const flushed = editor.flush();
        if (flushed) finish(flushed);
      };
      const timer = window.setTimeout(() => {
        finish(editor.flush());
      }, 90);
      dom.addEventListener('compositionend', onCompositionEnd);
    });
    if (result) return result;
  }
  return editor.flush();
}

export function blurActiveElement(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement) active.blur();
}
