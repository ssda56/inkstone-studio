import { syntaxTree } from '@codemirror/language';
import { StateEffect, type Range } from '@codemirror/state';
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';
import { isLocalAssetPath, type AssetResolver } from '@/core/markdownEngine';
import { isComposing, setComposing } from './composition';
import { ImageWidget, MathWidget, RuleWidget, TaskWidget } from './widgets/inline';

const refresh = StateEffect.define<null>();
const hidden = Decoration.replace({});
const styles: Record<string, string> = {
  StrongEmphasis: 'ink-strong', Emphasis: 'ink-emphasis', Strikethrough: 'ink-strike',
  InlineCode: 'ink-code', Link: 'ink-link', TableHeader: 'ink-strong',
};
const marks = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark', 'HeaderMark', 'LinkMark']);

export function buildPreviewDecorations(
  view: Pick<EditorView, 'state' | 'visibleRanges'>, resolveAssetUrl?: AssetResolver,
): DecorationSet {
  const { state } = view;
  const tree = syntaxTree(state);
  const ranges: Range<Decoration>[] = [];
  const selected = state.selection.ranges.map(range => ({
    from: state.doc.lineAt(range.from).from, to: state.doc.lineAt(range.to).to,
  }));
  // Lezer also visits ancestors crossing a viewport edge. Never read their
  // full text or replace across a line break (not legal for a ViewPlugin).
  for (const { from: start, to: end } of view.visibleRanges) {
    tree.iterate({ from: start, to: end, enter(node) {
      const { name, from, to } = node;
      if (from === to || to <= start || from >= end) return false;
      if (name === 'FencedCode' || name === 'CodeBlock' || name === 'DisplayMath') return false;
      if (from < start || to > end) return;
      if (selected.some(line => from <= line.to && to >= line.from)) {
        if (styles[name] || name === 'Image' || name === 'InlineMath') return false;
        return;
      }
      if (name.startsWith('ATXHeading') || name.startsWith('SetextHeading')) {
        ranges.push(Decoration.mark({ class: `ink-heading ink-h${name.at(-1)}` }).range(from, to));
      } else if (name === 'QuoteMark') {
        const lineStart = state.doc.lineAt(from).from;
        if (lineStart >= start) ranges.push(Decoration.line({ class: 'ink-quote' }).range(lineStart));
      } else if (styles[name]) {
        ranges.push(Decoration.mark({ class: styles[name] }).range(from, to));
      } else if (name === 'Image' && to - from <= 1024) {
        const match = /^!\[([^\]\n]*)\]\(([^\s)]+)\)$/.exec(state.sliceDoc(from, to));
        if (match && isLocalAssetPath(match[2])) {
          const widget = new ImageWidget(match[2], match[1], resolveAssetUrl);
          ranges.push(Decoration.replace({ widget }).range(from, to));
        }
        return false;
      } else if (name === 'InlineMath' && to - from <= 256) {
        const widget = new MathWidget(state.sliceDoc(from + 1, to - 1));
        ranges.push(Decoration.replace({ widget }).range(from, to));
      } else if (name === 'TaskMarker') {
        const widget = new TaskWidget(state.sliceDoc(from + 1, to - 1) !== ' ');
        ranges.push(Decoration.replace({ widget }).range(from, to));
      } else if (name === 'HorizontalRule') {
        ranges.push(Decoration.replace({ widget: new RuleWidget() }).range(from, to));
      } else if (marks.has(name) || (name === 'URL' && node.node.parent?.name === 'Link')) {
        if (state.doc.lineAt(from).to >= to) ranges.push(hidden.range(from, to));
      }
    } });
  }
  return Decoration.set(ranges, true);
}

export function livePreviewPlugin(options: {
  resolveAssetUrl?: AssetResolver;
  onCompositionChange?: (active: boolean) => void;
} = {}) {
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    generation = 0;
    active = false;
    constructor(readonly view: EditorView) {
      this.decorations = buildPreviewDecorations(view, options.resolveAssetUrl);
    }
    update(update: ViewUpdate) {
      if (isComposing(this.view)) {
        if (update.docChanged) this.decorations = this.decorations.map(update.changes);
        return;
      }
      if (update.docChanged || update.selectionSet || update.viewportChanged ||
          syntaxTree(update.state) !== syntaxTree(update.startState) ||
          update.transactions.some(tr => tr.effects.some(e => e.is(refresh)))) {
        this.decorations = buildPreviewDecorations(this.view, options.resolveAssetUrl);
      }
    }
    begin() {
      this.generation++;
      if (this.active) return;
      this.active = true;
      setComposing(this.view, true);
      options.onCompositionChange?.(true);
    }
    end() {
      const generation = ++this.generation;
      // Give CM's compositionend observer and pending mutation flush priority.
      queueMicrotask(() => queueMicrotask(() => {
        if (this.generation !== generation || this.view.compositionStarted) return;
        setComposing(this.view, false);
        this.active = false;
        this.view.dispatch({ effects: refresh.of(null) });
        options.onCompositionChange?.(false);
      }));
    }
    destroy() {
      this.generation++;
      setComposing(this.view, false);
    }
  }, {
    decorations: value => value.decorations,
    eventObservers: {
      compositionstart() { this.begin(); },
      compositionupdate() { this.begin(); },
      compositionend() { this.end(); },
    },
  });
}
