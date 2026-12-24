import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { Annotation, Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView, keymap, placeholder } from '@codemirror/view';
import { markdownExtensions, type AssetResolver } from '@/core/markdownEngine';
import { isComposing } from './composition';
import { livePreviewPlugin } from './livePreviewPlugin';
import { runMarkdownCommand, type MarkdownCommand } from './markdownCommands';

export interface EditorSessionOptions {
  noteId: string;
  initialContent: string;
  initialRevision?: number;
  readOnly?: boolean;
  resolveAssetUrl?: AssetResolver;
  onChange: (content: string, revision: number) => void | number;
  onCompositionChange?: (active: boolean) => void;
}

const external = Annotation.define<boolean>();
const access = new Compartment();
const accessMode = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];

export function createEditorSession(parent: HTMLElement, options: EditorSessionOptions) {
  let revision = options.initialRevision ?? 0;
  let deferred = false;
  let destroyed = false;
  function publish() {
    if (!deferred || destroyed || isComposing(view)) return;
    deferred = false;
    const assigned = options.onChange(view.state.doc.toString(), ++revision);
    if (typeof assigned === 'number' && assigned > revision) revision = assigned;
  }
  const view: EditorView = new EditorView({
    parent,
    doc: options.initialContent,
    extensions: [
      markdown({ extensions: markdownExtensions, pasteURLAsLink: false }),
      history(), EditorView.lineWrapping, access.of(accessMode(!!options.readOnly)),
      placeholder('写下此刻的想法…'),
      EditorView.contentAttributes.of({ 'aria-label': '文稿正文', autocapitalize: 'off', spellcheck: 'false' }),
      keymap.of([
        { key: 'Mod-b', run: editor => runMarkdownCommand(editor, 'bold') },
        { key: 'Mod-i', run: editor => runMarkdownCommand(editor, 'italic') },
        ...defaultKeymap, ...historyKeymap,
      ]),
      livePreviewPlugin({
        resolveAssetUrl: options.resolveAssetUrl,
        onCompositionChange(active) {
          if (!active) publish();
          options.onCompositionChange?.(active);
        },
      }),
      EditorView.updateListener.of(update => {
        if (!update.docChanged || update.transactions.some(tr => tr.annotation(external))) return;
        deferred = true;
        publish();
      }),
    ],
  });

  return {
    noteId: options.noteId,
    getView: () => view,
    getContent: () => view.state.doc.toString(),
    getRevision: () => revision,
    isComposing: () => isComposing(view),
    focus: () => view.focus(),
    blur: () => view.contentDOM.blur(),
    run: (command: MarkdownCommand, argument?: string) => !destroyed && runMarkdownCommand(view, command, argument),
    select(from: number, to = from) {
      if (destroyed || isComposing(view)) return false;
      const clamp = (n: number) => Math.max(0, Math.min(n, view.state.doc.length));
      view.dispatch({ selection: { anchor: clamp(from), head: clamp(to) }, scrollIntoView: true });
      view.focus();
      return true;
    },
    setReadOnly(readOnly: boolean) {
      if (!destroyed && view.state.readOnly !== readOnly) view.dispatch({ effects: access.reconfigure(accessMode(readOnly)) });
    },
    // Return null to postpone a boundary transition instead of snapshotting Pinyin.
    flush() {
      if (destroyed || isComposing(view)) return null;
      publish();
      return { content: view.state.doc.toString(), revision };
    },
    // Call only with a committed SaveCoordinator mutation. Compare-and-swap
    // against the pre-await revision; a slow result cannot replace later input.
    applyExternal(content: string, newRevision: number, expectedRevision: number) {
      if (destroyed || deferred || isComposing(view) || expectedRevision !== revision ||
          !Number.isSafeInteger(newRevision) || newRevision <= revision) return false;
      const old = view.state.doc;
      const next = view.state.toText(content);
      revision = newRevision;
      if (!old.eq(next)) {
        view.dispatch({
          changes: { from: 0, to: old.length, insert: next },
          selection: { anchor: Math.min(view.state.selection.main.head, next.length) },
          annotations: [external.of(true), Transaction.addToHistory.of(false)],
        });
      }
      return true;
    },
    destroy() {
      destroyed = true;
      view.destroy();
    },
  };
}

export type LivePreviewEditorHandle = ReturnType<typeof createEditorSession>;
