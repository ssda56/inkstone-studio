import * as htmlToImage from 'html-to-image';
import { renderMarkdown, enhanceMarkdown } from '../markdownEngine';
import { extractTitle } from '../metrics';
import type { ThemeMode } from '../../platform/types';
import { buildCjkFontFaceDataUriCss, buildExportStylesheet, THEME_PALETTES } from './exportStyles';
import { sanitizeOfflineHtmlFragment } from './exportHtml';
import { type LockSnapshotOptions, lockNoteExportSnapshot, buildSnapshotAssetResolver, buildNoteExportFileName } from './exportSnapshot';
import {
  ExportError,
  throwIfAborted,
  type ExportArtifact,
  type ExportCommonOptions,
  type NoteExportSnapshot,
} from './exportTypes';

export const LONG_IMAGE_WIDTH_PX = 750;
export const DEFAULT_MAX_PAGE_HEIGHT_PX = 8000;
export const DEFAULT_MAX_CANVAS_PIXELS = 16_000_000;
const PAGE_HORIZONTAL_PADDING_PX = 48;

export interface ImageExportOptions extends ExportCommonOptions {
  /** Maximum pixel height of a single exported page (default 8000). */
  maxHeightPx?: number;
  /** Maximum total canvas pixels per page (default 16,000,000). */
  maxPixels?: number;
  /** Device pixel ratio passed to html-to-image (default 1 -> exact 750px canvas width). */
  pixelRatio?: number;
  /** Custom page rasterizer (defaults to html-to-image.toBlob). */
  renderPage?: PngPageRenderer;
}

export type PngPageRenderer = (
  element: HTMLElement,
  options: { width: number; height: number; backgroundColor: string; pixelRatio: number },
) => Promise<Blob>;

export const defaultHtmlToImageRenderer: PngPageRenderer = async (element, opts) => {
  const blob = await htmlToImage.toBlob(element, {
    type: 'image/png',
    width: opts.width,
    height: opts.height,
    pixelRatio: opts.pixelRatio,
    backgroundColor: opts.backgroundColor,
    // All required font data is already included in the page-local stylesheet.
    skipFonts: true,
    cacheBust: false,
    style: { width: opts.width + 'px', height: opts.height + 'px', transform: 'none' },
  });
  if (!blob || blob.size === 0) {
    throw new ExportError('IMAGE_ENCODE_FAILED', 'html-to-image returned an empty PNG blob');
  }
  return blob;
};

/**
 * Pure pagination planner: packs blocks into pages without exceeding maxHeight
 * or canvas pixel budget, breaking ONLY at block/paragraph boundaries.
 * Header/footer reserves are charged on every page so the seal never clips.
 */
export function planImagePages(
  blockHeights: readonly number[],
  options: {
    maxHeightPx?: number;
    maxPixels?: number;
    widthPx?: number;
    pixelRatio?: number;
    headerHeightPx?: number;
    footerHeightPx?: number;
  } = {},
): number[][] {
  const maxHeight = Math.max(64, Math.floor((options.maxHeightPx ?? DEFAULT_MAX_PAGE_HEIGHT_PX) / (options.pixelRatio ?? 1)));
  const maxPixels = Math.max(100_000, options.maxPixels ?? DEFAULT_MAX_CANVAS_PIXELS);
  const widthPx = options.widthPx ?? LONG_IMAGE_WIDTH_PX;
  const ratio = options.pixelRatio ?? 1;
  const headerH = options.headerHeightPx ?? 56;
  const footerH = options.footerHeightPx ?? 76;
  const chromeH = headerH + footerH;
  const truePixelBudgetHeight = Math.floor(maxPixels / (widthPx * ratio * ratio));
  const safeMaxContentHeight = Math.max(32, Math.min(maxHeight - chromeH, truePixelBudgetHeight - chromeH));

  const pages: number[][] = [];
  let current: number[] = [];
  let used = 0;
  for (let idx = 0; idx < blockHeights.length; idx++) {
    const h = Math.max(0, Number.isFinite(blockHeights[idx]) ? blockHeights[idx] : 0);
    if (current.length > 0 && used + h > safeMaxContentHeight) {
      pages.push(current);
      current = [];
      used = 0;
    }
    current.push(idx);
    used += h;
    // Single oversized atomic block fills its own page.
    if (h > safeMaxContentHeight && current.length === 1) {
      pages.push(current);
      current = [];
      used = 0;
    }
  }
  if (current.length > 0 || pages.length === 0) pages.push(current);
  return pages;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

interface MeasuredBlock {
  node: HTMLElement;
  height: number;
}

/**
 * Decomposes top-level rendered blocks; very tall lists/code/quotes are split
 * further along their child item/line boundaries so we never slice mid-paragraph.
 */
function buildMeasuredBlocks(container: HTMLElement, maxContentHeight: number): MeasuredBlock[] {
  const rawChildren = Array.from(container.children).filter((el): el is HTMLElement => el instanceof HTMLElement);
  const expanded: HTMLElement[] = [];
  for (const child of rawChildren) {
    const h = measureElementHeight(child);
    if (h > 1800 && (child.tagName === 'UL' || child.tagName === 'OL')) {
      const items = Array.from(child.children).filter((el): el is HTMLElement => el instanceof HTMLElement);
      let group: HTMLElement | null = null;
      let groupH = 0;
      for (const li of items) {
        const liH = measureElementHeight(li);
        if (!group || groupH + liH > 1600) {
          if (group) expanded.push(group);
          group = document.createElement(child.tagName === 'OL' ? 'ol' : 'ul');
          group.className = child.className;
          groupH = 0;
        }
        group.appendChild(li.cloneNode(true));
        groupH += liH;
      }
      if (group && group.childNodes.length > 0) expanded.push(group);
    } else if (h > 1800 && child.tagName === 'PRE') {
      const text = child.textContent ?? '';
      const lines = text.split('\n');
      let chunk: string[] = [];
      let chunkChars = 0;
      for (const line of lines) {
        if (chunk.length > 0 && (chunk.length >= 40 || chunkChars + line.length > 1800)) {
          const pre = document.createElement('pre');
          const code = document.createElement('code');
          code.textContent = chunk.join('\n');
          pre.appendChild(code);
          expanded.push(pre);
          chunk = [];
          chunkChars = 0;
        }
        chunk.push(line);
        chunkChars += line.length + 12;
      }
      if (chunk.length > 0) {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = chunk.join('\n');
        pre.appendChild(code);
        expanded.push(pre);
      }
    } else {
      expanded.push(child);
    }
  }
  // Measure new list/code chunks in the same live, styled column as the original.
  container.replaceChildren(...expanded);
  const blocks: MeasuredBlock[] = [];
  const appendBlock = (node: HTMLElement) => {
    const height = measureElementHeight(node);
    if (height <= maxContentHeight) {
      blocks.push({ node, height });
      return;
    }
    // Bisect a single oversize paragraph at a DOM text boundary. Range cloning
    // preserves nested inline formatting and avoids cutting surrogate pairs.
    const text = node.textContent ?? '';
    if (text.length > 1 && !node.matches('table, .mermaid-diagram, .math-block') && !node.querySelector('svg, .katex')) {
      let offset = Math.floor(text.length / 2);
      if (/[\uDC00-\uDFFF]/.test(text[offset])) offset++;
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let leaf = offset < text.length ? walker.nextNode() : null;
      while (leaf && offset > (leaf.nodeValue?.length ?? 0)) {
        offset -= leaf.nodeValue?.length ?? 0;
        leaf = walker.nextNode();
      }
      if (leaf) {
        const range = document.createRange();
        range.selectNodeContents(node);
        range.setStart(leaf, offset);
        const rest = node.cloneNode(false) as HTMLElement;
        rest.appendChild(range.extractContents());
        node.after(rest);
        appendBlock(node);
        appendBlock(rest);
        return;
      }
    }
    // An indivisible illustration/formula must fit, not disappear below the canvas.
    const frame = document.createElement('div');
    frame.style.height = `${maxContentHeight}px`;
    frame.style.overflow = 'hidden';
    node.replaceWith(frame);
    frame.appendChild(node);
    node.style.transformOrigin = 'top left';
    node.style.transform = `scale(${maxContentHeight / height})`;
    blocks.push({ node: frame, height: maxContentHeight });
  };
  expanded.forEach(appendBlock);
  return blocks;
}

function measureElementHeight(el: HTMLElement): number {
  const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { height: 0 };
  const measured = Number.isFinite(rect.height) ? rect.height : 0;
  if (measured > 0) {
    const style = getComputedStyle(el);
    return Math.ceil(measured + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0)) + 2;
  }
  // jsdom / detached fallback estimate based on tag and text length so tests &
  // pre-layout runs still partition deterministically along paragraph boundaries.
  const tag = el.tagName;
  const textLen = (el.textContent ?? '').length;
  const innerW = LONG_IMAGE_WIDTH_PX - PAGE_HORIZONTAL_PADDING_PX * 2;
  const charsPerLine = Math.max(12, Math.floor(innerW / 19));
  let est: number;
  if (/^H[1-6]$/.test(tag)) est = Math.max(44, Math.ceil(textLen / charsPerLine) * 34) + 32;
  else if (tag === 'PRE') est = Math.max(3, textLen / 48) * 26 + 48;
  else if (tag === 'HR') est = 36;
  else if (tag === 'TABLE') est = Math.max(60, el.querySelectorAll('tr').length * 48 + 24);
  else if (tag === 'IMG') est = 320;
  else est = Math.max(1, Math.ceil(textLen / charsPerLine)) * 32 + 24;
  return Math.ceil(est);
}

function mountOffscreenStage(theme: ThemeMode): { host: HTMLDivElement; page: HTMLElement; cleanup: () => void } {
  const host = document.createElement('div');
  host.setAttribute('data-inkstone-export-stage', 'true');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;left:-20000px;top:0;width:' + LONG_IMAGE_WIDTH_PX + 'px;pointer-events:none;opacity:1;z-index:-1;overflow:visible;';
  const page = document.createElement('div');
  page.className = 'ink-export-page ink-reading ink-long-image-page';
  page.setAttribute('data-theme', theme);
  page.style.width = LONG_IMAGE_WIDTH_PX + 'px';
  page.style.maxWidth = LONG_IMAGE_WIDTH_PX + 'px';
  page.style.margin = '0';
  page.style.padding = '0';
  const shadow = host.attachShadow({ mode: 'open' });
  // Keep the large data:font/woff2 payload at ShadowRoot scope once; per-page
  // <style> elements inside `page` are serialized by html-to-image on every part.
  const fontStyle = document.createElement('style');
  fontStyle.setAttribute('data-export-style', 'cjk-font');
  fontStyle.textContent = buildCjkFontFaceDataUriCss();
  shadow.append(fontStyle, page);
  (document.body ?? document.documentElement).appendChild(host);
  return {
    host,
    page,
    cleanup: () => {
      try { host.remove(); } catch { /* already removed */ }
    },
  };
}

function renderPageIntoStage(
  page: HTMLElement,
  blocks: MeasuredBlock[],
  indices: number[],
  options: {
    theme: ThemeMode;
    title: string;
    sealText: string;
    pageIndex: number;
    totalPages: number;
    measuredContentHeight: number;
    cssText: string;
  },
): { height: number } {
  const { theme, title, sealText, pageIndex, totalPages, measuredContentHeight, cssText } = options;
  const p = THEME_PALETTES[theme];
  page.replaceChildren();
  const inlineStyle = document.createElement('style');
  inlineStyle.setAttribute('data-export-style', 'bundled');
  inlineStyle.textContent = cssText;
  page.appendChild(inlineStyle);
  page.style.background = p.paper;
  page.style.color = p.ink2;
  page.style.fontFamily = 'var(--font-reading)';
  page.style.padding = '0 48px';
  page.style.boxSizing = 'border-box';
  page.style.overflow = 'hidden';

  const header = document.createElement('div');
  header.className = 'ink-long-image-header';
  header.style.cssText = 'height:56px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid ' + p.rule + ';font:12px/1 var(--font-ui);color:' + p.ink3 + ';margin-bottom:24px;';
  header.innerHTML = '<span>砚台 · Inkstone Studio</span><span>' + escapeHtml(totalPages > 1 ? title + ' · ' + (pageIndex + 1) + '/' + totalPages : title) + '</span>';
  page.appendChild(header);

  const content = document.createElement('div');
  content.className = 'ink-long-image-content';
  content.style.cssText = 'width:654px;max-width:654px;min-height:24px;display:flow-root;';
  for (const idx of indices) {
    const block = blocks[idx];
    if (block) content.appendChild(block.node.cloneNode(true));
  }
  const contentWrap = content;
  contentWrap.removeAttribute('data-export-style');
  page.appendChild(contentWrap);

  const footer = document.createElement('div');
  footer.className = 'ink-export-seal ink-long-image-footer';
  footer.style.cssText = 'height:68px;margin-top:24px;padding-top:12px;border-top:1px solid ' + p.rule + ';display:flex;align-items:center;justify-content:space-between;color:' + p.ink3 + ';font:12px/1.5 var(--font-ui);';
  footer.innerHTML = '<span>青花/墨玉离线长图 · ' + (pageIndex + 1) + (totalPages > 1 ? ' / ' + totalPages : '') + '</span><span class="ink-seal-stamp" style="display:inline-flex;align-items:center;justify-content:center;min-width:32px;height:32px;padding:0 6px;border:1.5px solid ' + p.seal + ';color:' + p.seal + ';border-radius:4px;font:600 14px/1 var(--font-display);letter-spacing:2px;">' + escapeHtml(sealText) + '</span>';
  page.appendChild(footer);

  const naturalHeight = header.offsetHeight + 24 + contentWrap.offsetHeight + 24 + footer.offsetHeight;
  const targetHeight = Math.max(160, measuredContentHeight, naturalHeight);
  page.style.height = targetHeight + 'px';
  return { height: targetHeight };
}

export async function exportImageFromSnapshot(
  snapshot: NoteExportSnapshot,
  options: ImageExportOptions = {},
): Promise<ExportArtifact> {
  const theme = options.theme ?? snapshot.theme ?? 'cobalt';
  const renderer = options.renderPage ?? defaultHtmlToImageRenderer;
  const pixelRatio = options.pixelRatio ?? 1;
  const maxHeightPx = options.maxHeightPx ?? DEFAULT_MAX_PAGE_HEIGHT_PX;
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_CANVAS_PIXELS;
  const pageLimit = Math.floor(Math.min(maxHeightPx / pixelRatio, maxPixels / (LONG_IMAGE_WIDTH_PX * pixelRatio ** 2)));
  if (!Number.isFinite(pageLimit) || pageLimit < 244) throw new ExportError('IMAGE_ENCODE_FAILED', '长图画布预算不足');
  throwIfAborted(options.signal);

  const resolveAssetUrl = buildSnapshotAssetResolver(snapshot);
  const initialHtml = renderMarkdown(snapshot.content);
  const tmp = document.createElement('div');
  tmp.innerHTML = initialHtml;
  await enhanceMarkdown(tmp, {
    theme,
    resolveAssetUrl: (path) => resolveAssetUrl(path),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const safeHtml = sanitizeOfflineHtmlFragment(tmp.innerHTML);
  const css = await buildExportStylesheet(theme, options.extraCss, '.ink-export-page', false);
  throwIfAborted(options.signal);

  const title = snapshot.meta.title || extractTitle(snapshot.content, '未命名文稿');
  const sealText = (options.authorSeal ?? '砚台').slice(0, 6);
  const stage = mountOffscreenStage(theme);

  const warnings: string[] = [...(snapshot.warnings ?? [])];
  const parts: ExportArtifact[] = [];
  try {
    const style = document.createElement('style');
    style.textContent = css;
    const column = document.createElement('div');
    column.className = 'ink-long-image-content';
    column.style.cssText = 'width:654px;max-width:654px;display:flow-root;';
    column.innerHTML = safeHtml;
    stage.page.append(style, column);
    await Promise.all(Array.from(column.querySelectorAll('img'), (image) => image.decode?.().catch(() => undefined)));
    await document.fonts?.load('17px "Noto Serif SC"').catch(() => []);
    await document.fonts?.ready;
    throwIfAborted(options.signal);
    const blocks = buildMeasuredBlocks(column, pageLimit - 212);
    const pagePlans = planImagePages(blocks.map((b) => b.height), {
      maxHeightPx,
      maxPixels,
      widthPx: LONG_IMAGE_WIDTH_PX,
      pixelRatio,
      headerHeightPx: 80,
      footerHeightPx: 132,
    });
    const totalPages = pagePlans.length;
    const baseName = buildNoteExportFileName(title, 'png');

    for (let pIdx = 0; pIdx < totalPages; pIdx++) {
      throwIfAborted(options.signal);
      const indices = pagePlans[pIdx];
      const contentH = indices.reduce((sum, i) => sum + (blocks[i]?.height ?? 0), 0);
      // Two-pass height settle: first estimate, then measure actual DOM height.
      let pass = renderPageIntoStage(stage.page, blocks, indices, {
        theme,
        title,
        sealText,
        pageIndex: pIdx,
        totalPages,
        measuredContentHeight: contentH + 212,
        cssText: css,
      });
      const actualContentOffset = stage.page.querySelector('.ink-long-image-content')?.getBoundingClientRect().height;
      if (typeof actualContentOffset === 'number' && actualContentOffset > 0) {
        pass = renderPageIntoStage(stage.page, blocks, indices, {
          theme,
          title,
          sealText,
          pageIndex: pIdx,
          totalPages,
          measuredContentHeight: actualContentOffset + 212,
          cssText: css,
        });
      }
      const pageHeight = Math.min(Math.ceil(pass.height), pageLimit);
      stage.page.style.height = pageHeight + 'px';
      if (stage.page.scrollHeight > pageLimit) {
        throw new ExportError('IMAGE_ENCODE_FAILED', '内容超出长图画布安全预算');
      }

      const fileName = totalPages === 1
        ? baseName
        : baseName.replace(/\.png$/i, '-' + String(pIdx + 1).padStart(2, '0') + '.png');
      const blob = await renderer(stage.page, {
        width: LONG_IMAGE_WIDTH_PX,
        height: pageHeight,
        backgroundColor: THEME_PALETTES[theme].paper,
        pixelRatio,
      });
      throwIfAborted(options.signal);
      parts.push({
        format: 'png',
        fileName,
        mimeType: 'image/png',
        data: blob,
        warnings: [],
        revision: snapshot.revision,
        contentHash: snapshot.contentHash,
      });
    }
  } catch (err) {
    if (err instanceof ExportError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ExportError('IMAGE_ENCODE_FAILED', '长图渲染失败: ' + msg);
  } finally {
    stage.cleanup();
  }

  if (parts.length === 1) {
    return { ...parts[0], warnings };
  }
  return { ...parts[0], warnings, parts };
}

export async function exportNoteImage(
  noteId: string,
  options: ImageExportOptions & LockSnapshotOptions = {},
): Promise<ExportArtifact> {
  const snapshot = await lockNoteExportSnapshot(noteId, options);
  return exportImageFromSnapshot(snapshot, options);
}

/** Convenience API returning the flat list of all exported PNG pages. */
export async function exportNoteImageParts(
  noteId: string,
  options: ImageExportOptions & LockSnapshotOptions = {},
): Promise<ExportArtifact[]> {
  const first = await exportNoteImage(noteId, options);
  return first.parts ?? [first];
}

export function collectImageParts(artifact: ExportArtifact): ExportArtifact[] {
  return artifact.parts && artifact.parts.length > 0 ? artifact.parts : [artifact];
}

export const exportToImage = exportNoteImage;
