import { GFM, type MarkdownExtension } from '@lezer/markdown';
import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import type { ThemeMode } from '@/platform/types';
import { parseFrontmatter } from './frontmatter';

export type AssetResolver = (path: string) => Promise<string | null | undefined> | string | null | undefined;
export interface MarkdownRenderOptions {
  resolveAssetUrl?: AssetResolver;
  theme?: ThemeMode;
  signal?: AbortSignal;
}

// The lexer and the incremental Lezer parser share delimiters and boundaries.
function inlineEnd(text: string, start: number): number {
  if (text[start] !== '$' || text[start + 1] === '$' || text[start - 1] === '$') return -1;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\n') break;
    if (text[i] === '\\' && text[i + 1] !== '\n') i++;
    else if (text[i] === '$') return i > start + 1 && text[i + 1] !== '$' ? i + 1 : -1;
  }
  return -1;
}

const startsBlock = (line: string) => line.startsWith('$$');
const endsBlock = (line: string) => line.trimEnd().endsWith('$$');
export const markdownExtensions: MarkdownExtension = [GFM, {
  defineNodes: ['InlineMath', { name: 'DisplayMath', block: true }],
  parseInline: [{
    name: 'InlineMath',
    parse(cx, next, pos) {
      if (next !== 36) return -1;
      const end = inlineEnd(cx.text, pos - cx.offset);
      return end < 0 ? -1 : cx.addElement(cx.elt('InlineMath', pos, end + cx.offset));
    },
  }],
  parseBlock: [{
    name: 'DisplayMath',
    endLeaf: (_, line) => startsBlock(line.text.slice(line.pos)),
    parse(cx, line) {
      const first = line.text.slice(line.pos);
      if (!startsBlock(first)) return false;
      const from = cx.lineStart + line.pos;
      if (!endsBlock(first.slice(2))) {
        while (cx.nextLine() && !endsBlock(line.text)) { /* keep the entire block as source */ }
      }
      cx.addElement(cx.elt('DisplayMath', from, cx.lineStart + line.text.length));
      cx.nextLine();
      return true;
    },
  }],
}];

// No arbitrary paths, URLs, protocols or SVG/data supplied by document text.
export function isLocalAssetPath(path: string): boolean {
  return /^(?:(?:\.\.\/){0,2}|\.\/)assets\/[a-z0-9_-][a-z0-9._-]*\.(?:png|jpe?g|webp|gif)$/i.test(path);
}

export function isSafeAssetUrl(url: string): boolean {
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/]+=*$/i.test(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.origin === window.location.origin && (parsed.protocol === 'blob:' ||
      /^\/_capacitor_file_\/.*\/inkstone-vault\/assets\/[^/]+$/i.test(parsed.pathname));
  } catch { return false; }
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
const escape = md.utils.escapeHtml;
md.inline.ruler.before('escape', 'math_inline', (state, silent) => {
  const end = inlineEnd(state.src, state.pos);
  if (end < 0 || end > state.posMax) return false;
  if (!silent) state.push('math_inline', 'span', 0).content = state.src.slice(state.pos + 1, end - 1);
  state.pos = end;
  return true;
});
md.block.ruler.before('fence', 'math_block', (state, start, end, silent) => {
  const from = state.bMarks[start] + state.tShift[start];
  if (!startsBlock(state.src.slice(from, from + 2))) return false;
  if (silent) return true;
  let last = start;
  while (last < end && !endsBlock(state.src.slice(last === start ? from + 2 : state.bMarks[last], state.eMarks[last]))) last++;
  if (last >= end) return false;
  const token = state.push('math_block', 'div', 0);
  token.block = true;
  token.map = [start, last + 1];
  token.content = state.src.slice(from + 2, state.eMarks[last]).trimEnd().slice(0, -2).trim();
  state.line = last + 1;
  return true;
}, { alt: ['paragraph'] });

md.core.ruler.after('inline', 'task_list', state => {
  state.tokens.forEach((token, i, tokens) => {
    if (token.type !== 'inline' || tokens[i - 1]?.type !== 'paragraph_open' || tokens[i - 2]?.type !== 'list_item_open') return;
    const first = token.children?.[0];
    if (first?.type !== 'text' || !/^\[[ xX]\](?:\s|$)/.test(first.content)) return;
    const check = new state.Token('task_checkbox', 'input', 0);
    check.content = first.content[1] === ' ' ? ' ' : 'x';
    first.content = first.content.slice(3);
    token.children!.unshift(check);
    tokens[i - 2].attrSet('class', 'task-list-item');
  });
});
md.renderer.rules.task_checkbox = (tokens, i) =>
  `<input type="checkbox" disabled${tokens[i].content === 'x' ? ' checked' : ''}>`;
md.renderer.rules.math_inline = (tokens, i) => `<span class="math-inline">${escape(tokens[i].content)}</span>`;
md.renderer.rules.math_block = (tokens, i) => `<div class="math-block">${escape(tokens[i].content)}</div>\n`;
const defaultFence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens, i, options, env, self) => {
  const token = tokens[i];
  return /^mermaid(?:\s|$)/i.test(token.info.trim())
    ? `<pre class="mermaid-source">${escape(token.content)}</pre>\n`
    : defaultFence(tokens, i, options, env, self);
};
// Even parsing unsanitized HTML in a detached document can initiate downloads.
// Emit inert image references and resolve only through the caller's vault.
md.renderer.rules.image = (tokens, i) => {
  const token = tokens[i];
  const path = token.attrGet('src') ?? '';
  const alt = escape(token.content || '图片');
  return isLocalAssetPath(path) ? `<img data-asset="${escape(path)}" alt="${alt}">` : `[${alt}]`;
};
md.renderer.rules.link_open = (tokens, i) => {
  const href = tokens[i].attrGet('href') ?? '';
  return href.startsWith('#') ? `<a href="${escape(href)}">` : `<a title="${escape(href)}">`;
};

export function parseMarkdown(source: string) {
  return md.parse(parseFrontmatter(source).body, {});
}

export function renderMarkdown(source: string): string {
  const html = md.renderer.render(parseMarkdown(source), md.options, {});
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

export async function renderMath(tex: string, displayMode = false): Promise<string> {
  if (tex.length > 12000) throw new Error('Math size limit');
  const [{ default: katex }] = await Promise.all([import('katex'), import('katex/dist/katex.min.css')]);
  const html = katex.renderToString(tex, {
    displayMode, output: 'html', trust: false, throwOnError: true, strict: 'ignore', maxSize: 30, maxExpand: 500,
  });
  return DOMPurify.sanitize(html, { FORBID_TAGS: ['a', 'img', 'style', 'foreignObject'] });
}

// Keep Mermaid's scoped SVG theme and internal arrow references, not an
// arbitrary stylesheet, external paint server, event handler or embedded HTML.
function unsafeCss(value: string): boolean {
  return /@|\\|\/\*|expression\s*\(|image-set\s*\(|url\s*\((?!['"]?#[\w-]+['"]?\))/i.test(value);
}

// Mermaid emits global @keyframes next to ordinary node rules. Rebuild only
// ID-scoped static paint declarations, never copy an entire stylesheet.
function staticDiagramStyle(id: string, css: string) {
  if (!/^inkDiagram\d+$/.test(id)) return '';
  const selector = new RegExp(`^#${id}(?: +[\\w.#-]+)*$`);
  const paint = /^(?:fill|stroke|color|stroke-width|stroke-linecap|stroke-linejoin|stroke-dasharray|opacity|fill-opacity|stroke-opacity|font-size|font-weight|text-anchor)\s*:\s*(?:[#\w.,% -]+|rgba?\([\d.,% ]+\))(?:!important)?$/i;
  const rules: string[] = [];
  for (const [, names, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = names.split(',').map(name => name.trim());
    if (!selectors.every(name => selector.test(name))) continue;
    const values = body.split(';').map(s => s.trim()).filter(s => paint.test(s));
    if (values.length) rules.push(`${selectors.join(',')}{${values.join(';')}}`);
  }
  return rules.join('');
}

export function sanitizeMermaidSvg(svg: string): string {
  const fragment = DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true }, RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['a', 'script', 'foreignObject', 'image', 'use', 'animate', 'animateMotion', 'animateTransform', 'set'],
    FORBID_ATTR: ['href', 'xlink:href', 'src'],
  });
  const root = fragment?.querySelector('svg');
  if (!root) throw new Error('Missing SVG');
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (el.localName === 'style') {
      const cleaned = staticDiagramStyle(root.id, el.textContent ?? '');
      if (cleaned) el.textContent = cleaned;
      else el.remove();
    }
    for (const attr of [...el.attributes]) if (unsafeCss(attr.value)) el.removeAttribute(attr.name);
  }
  return root.outerHTML;
}

let diagramId = 0;
let diagramQueue = Promise.resolve();
export function renderMermaid(source: string, theme: ThemeMode = 'cobalt'): Promise<string> {
  // Mermaid measures a live DOM before returning SVG. Reject resource-bearing
  // syntax and configuration overrides before that step, not just afterwards.
  if (source.length > 50000 || /^\s*---|%%\s*\{|@\s*\{|\\|<\s*\/?[a-z]|#\w+;|\b(?:click|href|src|image|style|classDef|linkStyle|url|links?)\b|(?:https?|data|file|javascript):/im.test(source)) {
    return Promise.reject(new Error('Unsafe or unsupported diagram'));
  }
  // Serialize theme changes too; Mermaid's configuration is process-global.
  const job = diagramQueue.then(async () => {
    const { default: mermaid } = await import('mermaid');
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true,
      theme: theme === 'jade' ? 'dark' : 'default', maxTextSize: 50000, maxEdges: 500,
    });
    const { svg } = await mermaid.render(`inkDiagram${++diagramId}`, source);
    return sanitizeMermaidSvg(svg);
  });
  diagramQueue = job.then(() => undefined, () => undefined);
  return job;
}

export async function enhanceMarkdown(root: HTMLElement, options: MarkdownRenderOptions = {}): Promise<void> {
  const { resolveAssetUrl, theme, signal } = options;
  for (const element of root.querySelectorAll<HTMLElement>('img[data-asset],.math-inline,.math-block,.mermaid-source')) {
    if (signal?.aborted) return;
    try {
      const path = element.dataset.asset;
      if (path) {
        const url = isLocalAssetPath(path) && await resolveAssetUrl?.(path);
        if (url && isSafeAssetUrl(url)) element.setAttribute('src', url);
        else element.replaceWith(`[${element.getAttribute('alt')}]`);
        continue;
      }
      const source = element.textContent ?? '';
      const diagram = element.classList.contains('mermaid-source');
      const html = diagram ? await renderMermaid(source, theme) : await renderMath(source, element.classList.contains('math-block'));
      if (signal?.aborted) return;
      if (diagram) element.className = 'mermaid-diagram';
      element.innerHTML = html;
    } catch {
      // Keep escaped source/alt text if one resource is corrupt or unsupported.
      element.classList.add('render-fallback');
    }
  }
}

export async function renderRichMarkdown(source: string, options: MarkdownRenderOptions = {}): Promise<string> {
  const article = document.createElement('article');
  article.innerHTML = renderMarkdown(source);
  await enhanceMarkdown(article, options);
  return article.innerHTML;
}
