import DOMPurify from 'dompurify';
import { renderMarkdown, enhanceMarkdown, sanitizeMermaidSvg } from '../markdownEngine';
import { extractTitle } from '../metrics';
import type { LockSnapshotOptions } from './exportSnapshot';
import { buildExportStylesheet, CJK_FONT_FAMILY, CJK_FONT_LICENSE_TEXT } from './exportStyles';
import { lockNoteExportSnapshot, buildSnapshotAssetResolver, buildNoteExportFileName } from './exportSnapshot';
import { throwIfAborted, type ExportArtifact, type ExportCommonOptions, type NoteExportSnapshot } from './exportTypes';

export const STRICT_OFFLINE_CSP = [
  `default-src 'none'`,
  `img-src data:`,
  `style-src 'unsafe-inline'`,
  `font-src data:`,
  `script-src 'none'`,
  `connect-src 'none'`,
  `object-src 'none'`,
  `frame-src 'none'`,
  `media-src 'none'`,
  `worker-src 'none'`,
  `base-uri 'none'`,
  `form-action 'none'`,
  `frame-ancestors 'none'`,
].join('; ') + ';';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatExportTimestamp(ts: number): string {
  try {
    return new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  } catch {
    return '';
  }
}

function hasUnsafeCss(value: string): boolean {
  if (/@import|expression\s*\(|https?:|file:|javascript:/i.test(value)) return true;
  return value.includes('//') && !value.includes('url(#');
}

export function sanitizeOfflineHtmlFragment(html: string): string {
  // Preserve ONLY Mermaid diagrams rendered by enhanceMarkdown -> sanitizeMermaidSvg.
  // Arbitrary user HTML/SVG is still stripped by the HTML-only DOMPurify profile.
  const pre = document.createElement('div');
  pre.innerHTML = html;
  const preservedSvgs: string[] = [];
  for (const diagram of Array.from(pre.querySelectorAll('.mermaid-diagram'))) {
    const svgEl = diagram.querySelector('svg');
    if (!svgEl) continue;
    const cleanSvg = sanitizeMermaidSvg(svgEl.outerHTML);
    const placeholder = document.createElement('div');
    placeholder.setAttribute('data-inkstone-static-svg', String(preservedSvgs.length));
    preservedSvgs.push(cleanSvg);
    diagram.replaceChildren(placeholder);
  }
  const clean = DOMPurify.sanitize(pre.innerHTML, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'link', 'meta', 'base', 'form', 'applet', 'portal'],
    FORBID_ATTR: ['srcset', 'ping', 'formaction', 'action', 'target', 'http-equiv'],
  });
  const host = document.createElement('div');
  host.innerHTML = clean;
  for (const el of Array.from(host.querySelectorAll('*'))) {
    if (el.localName === 'style') {
      // Raw fragment HTML may carry stylesheets; only the exporter's vetted <style> is emitted.
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      else if (name === 'title' && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(val)) el.removeAttribute(attr.name);
      else if (name === 'style' && hasUnsafeCss(val)) el.removeAttribute('style');
      else if (name === 'src' && !/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(val)) el.removeAttribute('src');
    }
    if (el.localName === 'a') {
      const href = el.getAttribute('href') ?? '';
      if (!href.startsWith('#')) {
        el.removeAttribute('href');
        el.removeAttribute('title');
      }
    }
    if (el.localName === 'img' && !el.getAttribute('src')) {
      el.replaceWith(document.createTextNode('[' + (el.getAttribute('alt') || '图片') + ']'));
    }
    if (el.localName === 'svg') {
      const cleanedSvg = sanitizeMermaidSvg(el.outerHTML);
      const tpl = document.createElement('div');
      tpl.innerHTML = cleanedSvg;
      el.replaceWith(...Array.from(tpl.childNodes));
    }
  }
  for (const placeholder of Array.from(host.querySelectorAll('div[data-inkstone-static-svg]'))) {
    const idx = Number(placeholder.getAttribute('data-inkstone-static-svg'));
    if (!Number.isInteger(idx) || idx < 0 || idx >= preservedSvgs.length) {
      placeholder.remove();
      continue;
    }
    const cleanSvg = sanitizeMermaidSvg(preservedSvgs[idx]);
    const tpl = document.createElement('div');
    tpl.innerHTML = cleanSvg;
    placeholder.replaceWith(...Array.from(tpl.childNodes));
  }
  return host.innerHTML;
}

export interface RenderedExportHtml {
  documentHtml: string;
  bodyHtml: string;
  css: string;
}

export async function renderSnapshotHtml(
  snapshot: NoteExportSnapshot,
  options: ExportCommonOptions = {},
): Promise<RenderedExportHtml> {
  const theme = options.theme ?? snapshot.theme ?? 'cobalt';
  throwIfAborted(options.signal);
  const resolveAssetUrl = buildSnapshotAssetResolver(snapshot);
  const initialHtml = renderMarkdown(snapshot.content);
  const container = document.createElement('div');
  container.innerHTML = initialHtml;
  await enhanceMarkdown(container, {
    theme,
    resolveAssetUrl: (path) => resolveAssetUrl(path),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  throwIfAborted(options.signal);
  const bodyInner = sanitizeOfflineHtmlFragment(container.innerHTML);
  const css = await buildExportStylesheet(theme, options.extraCss);
  throwIfAborted(options.signal);

  const title = snapshot.meta.title || extractTitle(snapshot.content, '未命名文稿');
  const hasH1 = /<h1[\s>]/i.test(bodyInner);
  const headingPrefix = hasH1 ? '' : '<h1>' + escapeHtml(title) + '</h1>';
  const dateLabel = formatExportTimestamp(snapshot.lockedAt);
  const sealText = (options.authorSeal ?? '砚台').slice(0, 8);
  const bodyHtml = [
    `<div class="ink-export-meta"><span>砚台 · Inkstone Studio</span><span>${escapeHtml(dateLabel)}</span></div>`,
    headingPrefix,
    bodyInner,
    `<footer class="ink-export-seal"><span>离线自包含导出 · 禁止外部请求</span><span class="ink-seal-stamp">${escapeHtml(sealText)}</span></footer>`,
  ].join("\n");

  const safeCss = css.replace(/<\/style/gi, '<\\/style');
  const documentHtml = [
    '<!DOCTYPE html>',
    `<html lang="zh-CN" data-theme="${theme}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${STRICT_OFFLINE_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    `<meta name="inkstone-font-family" content="${escapeHtml(CJK_FONT_FAMILY)}">`,
    '<meta name="inkstone-font-license" content="SIL Open Font License 1.1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${safeCss}</style>`,
    '</head>',
    '<body>',
    `<article class="ink-export-page ink-reading" data-theme="${theme}">`,
    bodyHtml,
    `<details class="ink-font-license"><summary>字体许可证 · ${escapeHtml(CJK_FONT_FAMILY)} · SIL Open Font License 1.1</summary><pre style="white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6">${escapeHtml(CJK_FONT_LICENSE_TEXT)}</pre></details>`,
    '</article>',
    '</body>',
    '</html>',
  ].join("\n");

  return { documentHtml, bodyHtml, css };
}

export async function exportHtmlFromSnapshot(
  snapshot: NoteExportSnapshot,
  options: ExportCommonOptions = {},
): Promise<ExportArtifact> {
  const rendered = await renderSnapshotHtml(snapshot, options);
  return {
    format: 'html',
    fileName: buildNoteExportFileName(snapshot.meta.title, 'html'),
    mimeType: 'text/html;charset=utf-8',
    data: rendered.documentHtml,
    warnings: [...(snapshot.warnings ?? [])],
    revision: snapshot.revision,
    contentHash: snapshot.contentHash,
  };
}

export async function exportNoteHtml(
  noteId: string,
  options: ExportCommonOptions & LockSnapshotOptions = {},
): Promise<ExportArtifact> {
  const snapshot = await lockNoteExportSnapshot(noteId, options);
  return exportHtmlFromSnapshot(snapshot, options);
}

export const exportToHtml = exportNoteHtml;
