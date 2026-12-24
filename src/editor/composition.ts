import type { EditorView } from '@codemirror/view';

// compositionStarted also covers the interval before the first text mutation.
const pending = new WeakSet<EditorView>();
export function isComposing(view: EditorView): boolean {
  return view.composing || view.compositionStarted || pending.has(view);
}

export function setComposing(view: EditorView, active: boolean) {
  if (active) pending.add(view);
  else pending.delete(view);
}
