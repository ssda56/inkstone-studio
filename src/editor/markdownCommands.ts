import { indentLess, indentMore, redo, undo } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { isLocalAssetPath } from '@/core/markdownEngine';
import { isComposing } from './composition';

const wrappers = { bold: '**', italic: '*', strike: '~~', code: '`' };
const prefixes = { heading: '# ', task: '- [ ] ', quote: '> ' };
const commands = { indent: indentMore, outdent: indentLess, undo, redo };
export type MarkdownCommand = keyof typeof wrappers | keyof typeof prefixes | keyof typeof commands |
  'link' | 'image' | 'table';

export function runMarkdownCommand(view: EditorView, command: MarkdownCommand, argument?: string): boolean {
  if (view.state.readOnly || isComposing(view)) return false;
  view.focus();
  if (command in commands) return commands[command as keyof typeof commands](view);
  const { state } = view;
  const { from, to } = state.selection.main;
  if (command in prefixes) {
    const prefix = prefixes[command as keyof typeof prefixes];
    const first = state.doc.lineAt(from).number;
    const last = state.doc.lineAt(to > from ? to - 1 : to).number;
    const lines = Array.from({ length: last - first + 1 }, (_, i) => state.doc.line(first + i));
    const remove = lines.every(line => line.text.startsWith(prefix));
    const changes = lines.map(line => remove ? { from: line.from, to: line.from + prefix.length } : { from: line.from, insert: prefix });
    const updated = state.changes(changes);
    view.dispatch({ changes: updated, selection: { anchor: updated.mapPos(from, 1), head: updated.mapPos(to, 1) },
      scrollIntoView: true, userEvent: 'input' });
    return true;
  }

  const text = state.sliceDoc(from, to);
  let insert: string;
  let anchor: number;
  let head: number;
  if (command === 'image') {
    if (!argument || !isLocalAssetPath(argument)) return false;
    insert = `![${text.replace(/[[\]\r\n]/g, '') || '图片'}](${argument})`;
    anchor = head = from + insert.length;
  } else if (command === 'table') {
    insert = '\n\n| 列一 | 列二 |\n| --- | --- |\n| 内容 | 内容 |\n\n';
    anchor = from + 4;
    head = anchor + 2;
  } else if (command === 'link') {
    insert = `[${text || '链接'}](https://)`;
    anchor = from + insert.indexOf('https://');
    head = anchor + 8;
  } else {
    const mark = wrappers[command as keyof typeof wrappers];
    insert = mark + text + mark;
    anchor = from + mark.length;
    head = anchor + text.length;
  }
  view.dispatch({ changes: { from, to, insert }, selection: { anchor, head }, scrollIntoView: true, userEvent: 'input' });
  return true;
}
