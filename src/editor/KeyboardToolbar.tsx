import { ChevronDown, ImagePlus, IndentDecrease, IndentIncrease, Link, Redo2, Table2, Undo2 } from 'lucide-react';
import type { MarkdownCommand } from './markdownCommands';
import './editor.css';

export interface KeyboardToolbarProps {
  onCommand: (command: MarkdownCommand) => void;
  onImage: () => void;
  onDismissKeyboard: () => void;
  disabled?: boolean;
}

const actions = [
  ['heading', '标题', '#'], ['bold', '加粗', '**'], ['italic', '斜体', '*'], ['task', '任务列表', '- [ ]'],
  ['quote', '引用', '>'], ['code', '行内代码', '`'], ['link', '链接', Link], ['image', '插图', ImagePlus],
  ['indent', '增加缩进', IndentIncrease], ['outdent', '减少缩进', IndentDecrease],
  ['undo', '撤销', Undo2], ['redo', '重做', Redo2], ['table', '表格', Table2], ['strike', '删除线', '~~'],
 ] as const;

// Normal flow below the flexing editor. Only the workspace adjusts the viewport;
// never add Keyboard.height to an already resized WebView here.
export function KeyboardToolbar({ onCommand, onImage, onDismissKeyboard, disabled }: KeyboardToolbarProps) {
  return (
    <div className="ink-toolbar" role="toolbar" aria-label="编辑快捷栏" onMouseDown={event => event.preventDefault()}>
      <div className="ink-actions">
        {actions.map(([key, label, Icon]) => (
          <button key={key} type="button" disabled={disabled} aria-label={label} title={label}
            onClick={() => key === 'image' ? onImage() : onCommand(key)}>
            {typeof Icon === 'string' ? Icon : <Icon size={19} aria-hidden />}
          </button>
        ))}
      </div>
      <button type="button" aria-label="收起键盘" onClick={onDismissKeyboard}><ChevronDown size={21} aria-hidden /></button>
    </div>
  );
}

export default KeyboardToolbar;
