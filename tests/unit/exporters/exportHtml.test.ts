import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCjkFontFaceDataUriCss,
  CJK_FONT_FAMILY,
  CJK_FONT_LICENSE_TEXT,
  getBundledCjkFontDataUri,
  getBundledWoff2DataUri,
  loadBundledExportStyles,
  lockNoteExportSnapshot,
  exportHtmlFromSnapshot,
  sanitizeOfflineHtmlFragment,
  STRICT_OFFLINE_CSP,
} from '@/core/exporters';
import { createIsolatedWebStorage, createRealPng, toPngBlob } from './testHelpers';

const FONT_PATH = 'public/fonts/NotoSerifSC-VF.woff2';
const FONT_URI_PREFIX = 'data:font/woff2;base64,';

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('exportHtml strict offline self-contained HTML', () => {
  let ctx: ReturnType<typeof createIsolatedWebStorage>;

  beforeEach(() => {
    ctx = createIsolatedWebStorage();
    const proto = SVGElement.prototype as unknown as Record<string, unknown>;
    if (!proto.getBBox) {
      Object.defineProperty(proto, 'getBBox', { configurable: true, value: () => new DOMRect(0, 0, 40, 18) });
    }
    if (!proto.getComputedTextLength) {
      Object.defineProperty(proto, 'getComputedTextLength', { configurable: true, value: () => 38 });
    }
  });

  afterEach(async () => {
    Reflect.deleteProperty(SVGElement.prototype, 'getBBox');
    Reflect.deleteProperty(SVGElement.prototype, 'getComputedTextLength');
    await ctx.close();
  });

  it('embeds images as raster data: URIs and inlines bundled KaTeX CSS + woff2 fonts', async () => {
    const png = createRealPng(8, 8, [1, 2, 3]);
    const meta = await ctx.adapter.createNote('inbox', '# 离线测试\n');
    const asset = await ctx.adapter.saveImageAsset(meta.id, toPngBlob(png), 'png');
    const content = '# 离线图文\n\n![本地图片](../assets/' + asset.fileName + ')\n\n远程图不加载 ![x](https://evil.example/x.png)\n\n行内公式 $a^2+b^2=c^2$\n\n$$E=mc^2$$\n';
    const snap = await lockNoteExportSnapshot(meta.id, {
      storageAdapter: ctx.adapter,
      coordinator: { getLiveSnapshot: () => ({ content, revision: 7 }) },
      theme: 'cobalt',
    });
    const artifact = await exportHtmlFromSnapshot(snap, { theme: 'cobalt' });
    const html = String(artifact.data);
    expect(artifact.fileName.endsWith('.html')).toBe(true);

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const cspMeta = doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
    expect(cspMeta).not.toBeNull();
    const csp = cspMeta!.getAttribute('content') ?? '';
    expect(csp).toBe(STRICT_OFFLINE_CSP);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('img-src data:');
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain('font-src data:');
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("connect-src 'none'");

    // No script tags, no link/stylesheet tags, no remote images, no external links.
    expect(doc.querySelectorAll('script').length).toBe(0);
    expect(doc.querySelectorAll('link[rel="stylesheet"], iframe, object, embed, form').length).toBe(0);
    const imgs = Array.from(doc.querySelectorAll('img'));
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')?.startsWith('data:image/png;base64,')).toBe(true);
    for (const a of Array.from(doc.querySelectorAll('a'))) {
      const href = a.getAttribute('href');
      expect(!href || href.startsWith('#') === true).toBe(true);
    }

    // Inline <style> includes KaTeX rules and data:font woff2 declarations, zero remote url()/@import.
    const styleText = doc.querySelector('style')!.textContent ?? '';
    expect(styleText).toContain('.katex');
    expect(styleText).toMatch(/src:url\("data:font\/woff2;base64,/);
    expect(styleText).not.toMatch(/@import|url\(\s*['"]?https?:/i);
    expect(getBundledWoff2DataUri('KaTeX_Main-Regular.woff2')).toMatch(/^data:font\/woff2;base64,/);
    // KaTeX actually rendered HTML spans.
    expect(doc.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2);
    // No frontmatter leakage into body.
    expect(doc.body.textContent).not.toContain('tags:');
  });

  it('injects strict CSP even against hostile markdown/SVG vectors and static-sanitizes Mermaid SVG', async () => {
    const content = [
      '---', 'tags: [机密标签]', '---', '# 安全测试', '',
      '<script>window.pwned=1</script>', '',
      '<img src="https://evil.example/track.gif" onerror="alert(1)">', '',
      '[外站](https://evil.example) [脚本](javascript:alert(1)) 内部锚点 [跳](#top)', '',
      '![外部](https://evil.example/a.png) ![伪造](data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+)', '',
      '```mermaid', 'graph LR; A[青花]-->B[墨玉]', '```',
    ].join('\n');
    const meta = await ctx.adapter.createNote('inbox', content);
    const snap = await lockNoteExportSnapshot(meta.id, { storageAdapter: ctx.adapter, coordinator: null, theme: 'jade' });
    const artifact = await exportHtmlFromSnapshot(snap, { theme: 'jade' });
    const html = String(artifact.data);
    const doc = new DOMParser().parseFromString(html, 'text/html');

    expect(html).not.toMatch(/<script/i);
    // markdownEngine escapes raw HTML as inert text; DOM contains zero script elements or JS URLs.
    expect(doc.querySelectorAll('script').length).toBe(0);
    expect(html).not.toMatch(/<script\b/i);
    expect(doc.querySelector('script, [onerror], [onclick], iframe, object, foreignObject')).toBeNull();
    expect(doc.querySelectorAll('img')).toHaveLength(0);
    // No external URL survives in any attribute (SVG xmlns namespace string is the sole exception).
    for (const el of Array.from(doc.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.name === 'xmlns') continue;
        expect(attr.value).not.toMatch(/https?:\/\//i);
      }
    }
    const svg = doc.querySelector('.mermaid-diagram svg, svg');
    expect(svg).not.toBeNull();
    expect(svg!.outerHTML).not.toMatch(/@keyframes|@import|foreignObject|<script|href=/i);
    expect(doc.documentElement.getAttribute('data-theme')).toBe('jade');
    expect(doc.body.textContent).not.toContain('机密标签');
  });

  it('blocks external URL() in caller-provided extraCss overrides', async () => {
    const meta = await ctx.adapter.createNote('inbox', '# CSS覆盖');
    const snap = await lockNoteExportSnapshot(meta.id, { storageAdapter: ctx.adapter, coordinator: null });
    const artifact = await exportHtmlFromSnapshot(snap, {
      extraCss: '@import "https://evil.test/a.css"; body{background:url(https://evil.test/b.png)}',
    });
    const style = new DOMParser().parseFromString(String(artifact.data), 'text/html').querySelector('style')!.textContent!;
    expect(style).not.toContain('evil.test');
    expect(style).not.toContain('@import');
  });

  it('inlines the exact bundled OFL Noto Serif SC woff2 binary (never an empty or fake data URI) and caches it', async () => {
    const disk = await readFile(FONT_PATH);
    expect(disk.byteLength).toBeGreaterThan(1_000_000);
    // WOFF2 signature + the header length field must agree with the real file.
    expect(disk.subarray(0, 4).toString('latin1')).toBe('wOF2');
    expect(disk.readUInt32BE(8)).toBe(disk.byteLength);

    const uri = getBundledCjkFontDataUri();
    expect(uri.startsWith(FONT_URI_PREFIX)).toBe(true);
    const payload = uri.slice(FONT_URI_PREFIX.length);
    expect(payload.length).toBeGreaterThan(1_000_000);
    expect(payload).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(payload.length % 4).toBe(0);
    const embedded = Buffer.from(payload, 'base64');
    expect(embedded.byteLength).toBe(disk.byteLength);
    expect(embedded.equals(disk)).toBe(true);
    expect(sha256(embedded)).toBe(sha256(disk));

    // The data URI and @font-face rule are built once and reused, not regenerated or blanked per export.
    expect(payload.length).toBe(Math.ceil(disk.byteLength / 3) * 4);
    expect(getBundledCjkFontDataUri()).toBe(uri);
    const face = buildCjkFontFaceDataUriCss();
    expect(face).toBe(
      '@font-face{font-family:"' + CJK_FONT_FAMILY + '";src:url("' + uri + '") format("woff2");font-weight:100 900;font-style:normal;font-display:block}',
    );
    expect(buildCjkFontFaceDataUriCss()).toBe(face);

    const styles = await loadBundledExportStyles();
    expect(styles.cjkFontFaceCss).toBe(face);
    expect(await loadBundledExportStyles()).toBe(styles);
    expect(CJK_FONT_LICENSE_TEXT).toContain('Copyright 2012 Google Inc.');
    expect(CJK_FONT_LICENSE_TEXT).toContain('SIL OPEN FONT LICENSE Version 1.1');
  });

  it('writes the exact cached CJK binary into offline HTML and applies it to reading and display styles with zero external references', async () => {
    const content = [
      '# 中文字体', '',
      '落霞与孤鹜齐飞，秋水共长天一色。', '',
      '[外链](https://evil.example/track) ![远程图](https://evil.example/p.png) [锚点](#top)', '',
      '行内公式 $a^2+b^2=c^2$。', '',
    ].join('\n');
    const meta = await ctx.adapter.createNote('inbox', content);
    const snap = await lockNoteExportSnapshot(meta.id, { storageAdapter: ctx.adapter, coordinator: null, theme: 'cobalt' });
    const html = String((await exportHtmlFromSnapshot(snap, { theme: 'cobalt' })).data);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const styleText = doc.querySelector('style')!.textContent ?? '';

    // Exactly one self-contained Noto Serif SC face, byte-identical to the SHIPPED OFL asset on disk.
    const faceMarker = '@font-face{font-family:"Noto Serif SC";src:url("';
    expect(styleText.split(faceMarker).length - 1).toBe(1);
    const start = styleText.indexOf(faceMarker) + faceMarker.length;
    const end = styleText.indexOf('") format("woff2")', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const embeddedUri = styleText.slice(start, end);
    expect(embeddedUri).toBe(getBundledCjkFontDataUri());
    const disk = await readFile(FONT_PATH);
    const embedded = Buffer.from(embeddedUri.slice(FONT_URI_PREFIX.length), 'base64');
    expect(embedded.equals(disk)).toBe(true);
    expect(sha256(embedded)).toBe(sha256(disk));
    expect(styleText).toContain(buildCjkFontFaceDataUriCss());

    // Theme variables lead with the bundled family and the export rules actually consume them.
    expect(styleText).toContain('--font-reading:"Noto Serif SC","Songti SC","Source Han Serif SC",Georgia,serif');
    expect(styleText).toContain('--font-display:"Noto Serif SC","STZhongsong","Songti SC",Georgia,serif');
    expect(styleText).toMatch(/\.ink-export-page\{[^}]*font-family:var\(--font-reading\)/);
    expect(styleText).toMatch(/\.ink-export-page :is\(h1,h2,h3,h4,h5,h6\)\{[^}]*font-family:var\(--font-display\)/);
    expect(styleText).toContain('.katex');
    expect(doc.querySelector('.katex')).not.toBeNull();

    // Strict CSP allows only inline styles and data: fonts/images, no scripts or connections.
    const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute('content');
    expect(csp).toBe(STRICT_OFFLINE_CSP);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("font-src data:");
    expect(csp).toContain("img-src data:");
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("connect-src 'none'");

    // Font metadata and the full escaped OFL text travel inside the file.
    expect(doc.querySelector('meta[name="inkstone-font-family"]')!.getAttribute('content')).toBe(CJK_FONT_FAMILY);
    expect(doc.querySelector('meta[name="inkstone-font-license"]')!.getAttribute('content')).toBe('SIL Open Font License 1.1');
    expect(doc.querySelector('.ink-font-license pre')!.textContent).toBe(CJK_FONT_LICENSE_TEXT);

    // Every CSS url() is an inline data: font, and no @import or stylesheet link exists.
    const urls = Array.from(styleText.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/gi)).map((m) => m[1].trim());
    expect(urls.length).toBeGreaterThan(20);
    expect(urls.every((u) => u.startsWith(FONT_URI_PREFIX))).toBe(true);
    expect(urls.filter((u) => u === embeddedUri)).toHaveLength(1);
    expect(styleText).not.toMatch(/@import/i);
    expect(doc.querySelectorAll('script, link, iframe, object, embed, form, base')).toHaveLength(0);

    // No external URL survives in any attribute, style attribute or CSS; links are fragment-only.
    expect(doc.querySelectorAll('a[href]').length).toBeGreaterThan(0);
    for (const a of Array.from(doc.querySelectorAll('a'))) {
      const href = a.getAttribute('href');
      expect(href === null || href.startsWith('#')).toBe(true);
    }
    for (const el of Array.from(doc.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.toLowerCase().startsWith('on')).toBe(false);
        if (attr.name === 'style') {
          expect(attr.value).not.toMatch(/url\(|@import|expression\s*\(|https?:|\/\//i);
        } else {
          expect(attr.value).not.toMatch(/https?:\/\/|\/\/evil\.example|javascript:/i);
        }
      }
    }
    expect(doc.body.textContent).toContain('落霞与孤鹜齐飞');
    expect(doc.body.textContent).toContain('外链');
    expect(doc.body.textContent).toContain('[远程图]');
    expect(html).not.toContain('evil.example');
  });

  it('static-sanitizes arbitrary HTML/SVG fragments: removes scripts, styles, event handlers, unsafe CSS, external URLs and dangerous Mermaid SVG nodes', () => {
    const pngDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3k4wAAAABJRU5ErkJggg==';
    const hostileSvg = [
      '<svg id="inkDiagram7" xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
      '<style>@keyframes x{from{opacity:0}to{opacity:1}} #inkDiagram7 .node{fill:#123456;stroke:url(https://evil.example/x.svg)} #other{fill:red} #inkDiagram7 text{fill:url(https://evil.example/p.svg#g)}</style>',
      '<script>alert(1)</script>',
      '<a href="https://evil.example"><text>外链</text></a>',
      '<foreignObject><iframe src="https://evil.example"></iframe></foreignObject>',
      '<image href="https://evil.example/a.png"/>',
      '<use href="https://evil.example/s.svg#x"/>',
      '<animate attributeName="href" to="https://evil.example"/>',
      '<text onclick="alert(2)" fill="url(https://evil.example/p.svg#g)">青花</text>',
      '<text fill="#2256a6" style="fill:url(//evil.example/style.svg)">墨玉</text>',
      '</svg>',
    ].join('');
    const raw = [
      '<h2 id="sec">安全标题</h2>',
      '<script>window.pwned=1</script>',
      '<style>@import url(https://evil.example/a.css); body{background:url(https://evil.example/b.png)}</style>',
      '<link rel="stylesheet" href="https://evil.example/a.css">',
      '<iframe src="https://evil.example/frame"></iframe>',
      '<img src="https://evil.example/track.gif" onerror="alert(1)" alt="远程">',
      '<img src="' + pngDataUri + '" onload="alert(2)" alt="本地">',
      '<a href="https://evil.example" title="https://evil.example" onclick="alert(3)">外链</a>',
      '<a href="javascript:alert(1)">脚本</a>',
      '<a href="#sec" onclick="alert(4)" target="_blank">锚点</a>',
      '<p style="background:url(https://evil.example/bg.png);color:red" onclick="alert(5)">样式</p>',
      '<p style="background:url(//evil.example/bg.png)">协议相对</p>',
      '<p style="color:red" title="https://evil.example">保留文字</p>',
      '<div class="mermaid-diagram">' + hostileSvg + '</div>',
      '<div data-inkstone-static-svg="999">坏占位</div>',
    ].join('\n');

    const clean = sanitizeOfflineHtmlFragment(raw);
    const host = document.createElement('div');
    host.innerHTML = clean;

    // No executable, raw stylesheet or active-content elements survive. The only <style> left is the
    // Mermaid SVG's static paint whitelist, checked exactly below.
    expect(host.querySelector('script, link, iframe, frame, frameset, object, embed, form, base, meta')).toBeNull();
    expect(host.querySelectorAll('style')).toHaveLength(1);
    expect(host.querySelector('svg style')?.textContent).toBe('#inkDiagram7 .node{fill:#123456}');
    expect(host.querySelector('svg script, svg a, svg foreignObject, svg image, svg use, svg animate, svg animateTransform')).toBeNull();
    expect(host.querySelector('[onload], [onerror], [onclick], [target]')).toBeNull();
    for (const el of Array.from(host.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.name === 'xmlns') continue; // SVG namespace identifier, not a fetch.
        expect(attr.name.toLowerCase().startsWith('on')).toBe(false);
        expect(attr.value).not.toMatch(/https?:\/\/|javascript:|@import|expression\s*\(|image-set\s*\(|url\(\s*["']?(?!#)/i);
      }
    }
    expect(clean).not.toContain('evil.example');
    expect(clean).not.toContain('window.pwned');
    expect(clean).not.toContain('@keyframes');
    expect(clean).not.toContain('data-inkstone-static-svg');

    // Benign, local-only content survives: fragment anchors, raster data image and text fallbacks.
    const anchor = host.querySelector('a[href="#sec"]');
    expect(anchor?.textContent).toBe('锚点');
    for (const a of Array.from(host.querySelectorAll('a'))) {
      const href = a.getAttribute('href');
      expect(href === null || href.startsWith('#')).toBe(true);
    }
    expect(Array.from(host.querySelectorAll('a')).map((a) => a.textContent)).toEqual(['外链', '脚本', '锚点']);
    const imgs = Array.from(host.querySelectorAll('img'));
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toBe(pngDataUri);
    expect(imgs[0].getAttribute('alt')).toBe('本地');
    expect(host.textContent).toContain('[远程]');
    expect(host.textContent).toContain('保留文字');

    // The Mermaid SVG is preserved as static, ID-scoped paint only: unsafe nodes/attributes are gone.
    const svg = host.querySelector('.mermaid-diagram svg');
    expect(svg).not.toBeNull();
    expect(svg!.id).toBe('inkDiagram7');
    expect(svg!.textContent).toContain('青花');
    expect(svg!.textContent).toContain('墨玉');
    // The forbidden <a> wrapper is unwrapped to inert text: no surviving anchor/href exists.
    expect(svg!.textContent).toContain('外链');
    expect(svg!.querySelector('a, a[href]')).toBeNull();
    const styleEl = svg!.querySelector('style');
    expect(styleEl?.textContent).toBe('#inkDiagram7 .node{fill:#123456}');
    expect(svg!.querySelector('text[fill="#2256a6"]')?.textContent).toBe('墨玉');
    expect(host.querySelectorAll('svg')).toHaveLength(1);
  });
});