import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const toBlobMock = vi.hoisted(() => vi.fn());
vi.mock('html-to-image', () => ({
  toBlob: toBlobMock,
  toPng: vi.fn(),
}));

import {
  lockNoteExportSnapshot,
  exportImageFromSnapshot,
  planImagePages,
  LONG_IMAGE_WIDTH_PX,
  DEFAULT_MAX_PAGE_HEIGHT_PX,
} from '@/core/exporters';
import { THEME_PALETTES } from '@/core/exporters/exportStyles';
import { blobToUint8Array } from '@/platform/storageShared';
import { createIsolatedWebStorage, createRealPng, readPngSize, toPngBlob } from './testHelpers';

describe('exportImage 750px dual-theme long PNG with auto pagination', () => {
  let ctx: ReturnType<typeof createIsolatedWebStorage>;
  const capturedHtml: string[] = [];
  const capturedDims: Array<{ width: number; height: number; backgroundColor: string }> = [];

  beforeEach(() => {
    ctx = createIsolatedWebStorage();
    capturedHtml.length = 0;
    capturedDims.length = 0;
    toBlobMock.mockReset();
    // Render a real PNG buffer sized to the requested canvas width/height.
    toBlobMock.mockImplementation(async (el: HTMLElement, opts: { width: number; height: number; backgroundColor: string }) => {
      capturedHtml.push(el.outerHTML);
      capturedDims.push({ width: opts.width, height: opts.height, backgroundColor: opts.backgroundColor });
      return toPngBlob(createRealPng(opts.width, opts.height));
    });
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('planImagePages packs paragraphs without crossing max height or canvas pixel budgets', () => {
    const blocks = Array.from({ length: 40 }, () => 500); // 20,000px total content height
    const pages = planImagePages(blocks, { maxHeightPx: 8000, maxPixels: 750 * 8000, widthPx: 750, pixelRatio: 1, headerHeightPx: 80, footerHeightPx: 104 });
    expect(pages.length).toBeGreaterThan(1);
    // Every block index appears exactly once in order (no loss, no duplication).
    expect(pages.flat()).toEqual(Array.from({ length: 40 }, (_, i) => i));
    for (const page of pages) {
      const sum = page.reduce((s, i) => s + blocks[i], 0);
      expect(sum + 80 + 104).toBeLessThanOrEqual(8000);
      expect(750 * (sum + 80 + 104)).toBeLessThanOrEqual(750 * 8000);
    }
  });

  it('enforces pixel-area budget independently of height budget and isolates single oversized blocks', () => {
    // Narrow pixel budget: 750 * 1000 = 750,000 pixels per page.
    const heights = [200, 200, 200, 700, 100];
    const pages = planImagePages(heights, {
      maxHeightPx: 8000,
      maxPixels: 750 * 1000,
      widthPx: 750,
      pixelRatio: 1,
      headerHeightPx: 80,
      footerHeightPx: 104,
    });
    expect(pages).toEqual([[0, 1, 2], [3, 4]]);
    // Oversized atomic block (700px > 1000-184=816? 700 < 816 so it fits alone) gets its own page or shares without exceeding budget:
    for (const p of pages) {
      const h = p.reduce((s, i) => s + heights[i], 0) + 184;
      expect(h).toBeLessThanOrEqual(1000);
    }
    // A block that alone exceeds even safeMaxContentHeight is isolated on its own page.
    const isolated = planImagePages([100, 1500, 100], { maxHeightPx: 8000, maxPixels: 750 * 1000, widthPx: 750, pixelRatio: 1, headerHeightPx: 80, footerHeightPx: 104 });
    expect(isolated).toEqual([[0], [1], [2]]);
  });

  it('renders cobalt long image at exactly 750px with author seal and offline images', async () => {
    const png = createRealPng(10, 10);
    const meta = await ctx.adapter.createNote('inbox', '# 青花瓷盘');
    const asset = await ctx.adapter.saveImageAsset(meta.id, toPngBlob(png), 'png');
    const content = '# 青花瓷盘\n\n![盘](../assets/' + asset.fileName + ')\n\n雨过天青云破处，这般颜色做将来。';
    const snap = await lockNoteExportSnapshot(meta.id, {
      storageAdapter: ctx.adapter,
      coordinator: { getLiveSnapshot: () => ({ content, revision: 3 }) },
      theme: 'cobalt',
    });
    const out = await exportImageFromSnapshot(snap, { theme: 'cobalt', authorSeal: '东坡' });
    expect(out.format).toBe('png');
    expect(out.mimeType).toBe('image/png');
    expect(out.fileName.endsWith('.png')).toBe(true);
    expect(out.parts).toBeUndefined();
    expect(capturedDims).toHaveLength(1);
    expect(capturedDims[0].width).toBe(LONG_IMAGE_WIDTH_PX);
    expect(capturedDims[0].width).toBe(750);
    expect(capturedDims[0].backgroundColor).toBe(THEME_PALETTES.cobalt.paper);
    expect(capturedHtml[0]).toContain('东坡');
    expect(capturedHtml[0]).toContain('data:image/png;base64,');
    expect(capturedHtml[0]).toContain('青花瓷盘');
    // Offscreen stage removed afterwards (no leaked DOM nodes).
    expect(document.querySelector('[data-inkstone-export-stage]')).toBeNull();
  });

  it('continues an oversized standalone paragraph on subsequent pages without cutting the end off', async () => {
    const content = '春江潮水连海平。'.repeat(600) + '卷末';
    const meta = await ctx.adapter.createNote('inbox', content);
    const snap = await lockNoteExportSnapshot(meta.id, { storageAdapter: ctx.adapter, coordinator: null });
    const out = await exportImageFromSnapshot(snap, { maxHeightPx: 1200 });
    expect(out.parts?.length ?? 1).toBeGreaterThan(1);
    expect(out.warnings).toEqual([]);
    const text = capturedHtml.map((html) => new DOMParser().parseFromString(html, 'text/html').querySelector('.ink-long-image-content')?.textContent).join('');
    expect(text).toBe(content);
  });

  it('automatically splits tall content into multiple PNG parts at paragraph boundaries (jade theme)', async () => {
    const paragraphs = Array.from({ length: 120 }, (_, i) => '## 第' + (i + 1) + '节\n\n墨玉夜读长卷第' + (i + 1) + '段。' + '床前明月光，疑是地上霜。'.repeat(20));
    const content = '# 长卷\n\n' + paragraphs.join('\n\n');
    const meta = await ctx.adapter.createNote('inbox', content);
    const snap = await lockNoteExportSnapshot(meta.id, {
      storageAdapter: ctx.adapter,
      coordinator: { getLiveSnapshot: () => ({ content, revision: 9 }) },
      theme: 'jade',
    });
    // Constrain budget to 1200px height so pagination triggers deterministically in jsdom.
    const out = await exportImageFromSnapshot(snap, { theme: 'jade', maxHeightPx: 1200, maxPixels: 750 * 1200 });
    expect(out.parts).toBeDefined();
    expect(out.parts!.length).toBeGreaterThan(1);
    expect(capturedDims.length).toBe(out.parts!.length);
    for (let i = 0; i < out.parts!.length; i++) {
      const part = out.parts![i];
      expect(part.fileName).toMatch(/-\d{2}\.png$/);
      expect(capturedDims[i].width).toBe(750);
      expect(capturedDims[i].height).toBeLessThanOrEqual(1200);
      expect(capturedDims[i].height).toBeGreaterThan(0);
      expect(capturedDims[i].backgroundColor).toBe(THEME_PALETTES.jade.paper);
      expect(readPngSize(await blobToUint8Array(part.data as Blob))).toEqual({ width: 750, height: capturedDims[i].height });
      // Each part carries the author seal stamp and never exceeds height.
      expect(capturedHtml[i]).toContain('ink-seal-stamp');
    }
    expect(new Set(out.parts!.map((p) => p.fileName)).size).toBe(out.parts!.length);
    expect(DEFAULT_MAX_PAGE_HEIGHT_PX).toBe(8000);
  });
});
