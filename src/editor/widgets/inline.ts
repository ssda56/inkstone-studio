import { isComposing } from '../composition';
import { WidgetType, type EditorView } from '@codemirror/view';
import { isSafeAssetUrl, renderMath, type AssetResolver } from '@/core/markdownEngine';

export class TaskWidget extends WidgetType {
  constructor(readonly checked: boolean) { super(); }
  eq(other: TaskWidget) { return this.checked === other.checked; }
  toDOM(view: EditorView) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.disabled = view.state.readOnly;
    box.setAttribute('aria-label', '切换任务完成状态');
    box.className = 'ink-task';
    box.addEventListener('mousedown', event => event.preventDefault());
    box.addEventListener('click', event => {
      if (isComposing(view) || view.state.readOnly) {
        event.preventDefault();
        return;
      }
      const start = view.posAtDOM(box);
      if (!/^\[[ xX]\]$/.test(view.state.sliceDoc(start, start + 3))) return;
      view.dispatch({ changes: { from: start + 1, to: start + 2, insert: this.checked ? ' ' : 'x' }, userEvent: 'input' });
    });
    return box;
  }
}

export class RuleWidget extends WidgetType {
  eq() { return true; }
  toDOM() {
    const rule = document.createElement('span');
    rule.className = 'ink-rule';
    rule.setAttribute('role', 'separator');
    return rule;
  }
  ignoreEvent() { return false; }
}

export class MathWidget extends WidgetType {
  constructor(readonly tex: string) { super(); }
  eq(other: MathWidget) { return this.tex === other.tex; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'ink-inline-math';
    span.textContent = this.tex;
    span.setAttribute('aria-label', this.tex);
    void renderMath(this.tex).then(html => { span.innerHTML = html; }).catch(() => { /* retain TeX */ });
    return span;
  }
  ignoreEvent() { return false; }
}

export class ImageWidget extends WidgetType {
  constructor(readonly path: string, readonly alt: string, readonly resolve?: AssetResolver) { super(); }
  eq(other: ImageWidget) { return this.path === other.path && this.alt === other.alt && this.resolve === other.resolve; }
  toDOM() {
    const card = document.createElement('span');
    card.className = 'ink-image-card';
    card.textContent = this.alt || '图片';
    const resolve = this.resolve;
    if (resolve) void Promise.resolve().then(() => resolve(this.path)).then(url => {
      if (!url || !isSafeAssetUrl(url)) return;
      const img = document.createElement('img');
      img.alt = this.alt;
      img.src = url;
      card.prepend(img);
    }).catch(() => { /* keep the caption when missing */ });
    return card;
  }
  ignoreEvent() { return false; }
}
