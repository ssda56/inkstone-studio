import { describe, expect, it, vi } from 'vitest';
import { parser } from '@lezer/markdown';
import {
  isLocalAssetPath, isSafeAssetUrl, markdownExtensions, parseMarkdown, renderMarkdown,
  renderMermaid, renderRichMarkdown, sanitizeMermaidSvg,
} from '@/core/markdownEngine';

function article(html: string) {
  const body = document.createElement('article');
  body.innerHTML = html;
  return body;
}

describe('shared offline Markdown', () => {
  it('renders GFM tasks, tables, strike and fenced code without touching math inside code', () => {
    const body = article(renderMarkdown([
      '# 茶', '', '- [x] 已泡', '- [ ] ~~冷却~~', '', '| 甲 | 乙 |', '| --- | --- |', '| 1 | 2 |', '',
      '```ts', 'const x = `$x$`', '```', '', '`$a$` 和 $b$。', '$$', 'c^2', '$$',
    ].join('\n')));
    expect(body.querySelector('h1')?.textContent).toBe('茶');
    expect(body.querySelectorAll('input:disabled')).toHaveLength(2);
    expect(body.querySelectorAll('input:checked')).toHaveLength(1);
    expect(body.querySelector('s')?.textContent).toBe('冷却');
    expect(body.querySelectorAll('td')).toHaveLength(2);
    expect(body.querySelector('pre code')?.textContent).toContain('$x$');
    expect(body.querySelectorAll('.math-inline')).toHaveLength(1);
    expect(body.querySelector('.math-inline')?.textContent).toBe('b');
    expect(body.querySelector('.math-block')?.textContent).toBe('c^2');
  });

  it('excludes YAML frontmatter from reading and the document token stream', () => {
    const source = '---\ntags: [墨玉]\n# 内部注释\n---\n# 作品';
    expect(article(renderMarkdown(source)).textContent?.trim()).toBe('作品');
    expect(parseMarkdown(source)[0].type).toBe('heading_open');
  });

  it('provides a token AST and stable block math for the editor', () => {
    const text = '段落 $x$\n$$\n**literal**\n$$\n\n```mermaid\ngraph LR; A-->B\n```';
    const tokens = parseMarkdown(text);
    expect(tokens.find(t => t.type === 'math_block')?.content).toBe('**literal**');
    expect(tokens.find(t => t.type === 'fence')?.info).toBe('mermaid');
    const syntax = parser.configure(markdownExtensions);
    const tree = syntax.parse(text).toString();
    expect(tree).toContain('InlineMath');
    expect(tree).toContain('DisplayMath');
    expect(tree).not.toContain('StrongEmphasis');
    expect(tree).toContain('FencedCode');
    expect(syntax.parse('$$\nunfinished').length).toBe('$$\nunfinished'.length);
  });

  it('keeps executable HTML, remote links and arbitrary image sources inert', async () => {
    const resolveAssetUrl = vi.fn(() => 'data:image/png;base64,AA==');
    const output = await renderRichMarkdown([
      '<script>alert(1)</script><img src=x onerror=alert(2)>', '',
      '![远程](https://untrusted.example/p.png) ![伪造](data:image/png;base64,AA==)',
      '![穿越](../../../../assets/secret.png) ![本地](../assets/id_12.png)',
      '[链接](https://example.org) [危险](javascript:alert(1))',
    ].join('\n'), { resolveAssetUrl });
    const body = article(output);
    expect(body.querySelector('script, [onerror], [href]')).toBeNull();
    expect(body.querySelectorAll('img')).toHaveLength(1);
    expect(body.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA==');
    expect(resolveAssetUrl).toHaveBeenCalledExactlyOnceWith('../assets/id_12.png');
    expect(isLocalAssetPath('assets/../../evil.png')).toBe(false);
    expect(isLocalAssetPath('assets/%2E%2E%2Fevil.png')).toBe(false);
    expect(isSafeAssetUrl('data:image/svg+xml;base64,AA==')).toBe(false);
    expect(isSafeAssetUrl('https://untrusted.example/foo.png')).toBe(false);
  });

  it('loads real bundled KaTeX only for math and rejects trusted commands', async () => {
    const html = await renderRichMarkdown('$a^2$\n\n$$x+y$$\n\n$\\includegraphics{https://remote.example/x}$');
    const body = article(html);
    expect(body.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2);
    expect(body.querySelector('.katex-display')).not.toBeNull();
    expect(body.querySelector('[src]')).toBeNull();
  });

  it('rejects resource syntax before Mermaid mounts and cleans SVG afterwards', async () => {
    await expect(renderMermaid('graph TD; a@{img: "//example.org/x"}')).rejects.toThrow();
    await expect(renderMermaid('%%{init:{securityLevel:"loose"}}%%\ngraph TD;A-->B')).rejects.toThrow();
    const svg = sanitizeMermaidSvg([
      '<svg xmlns="http://www.w3.org/2000/svg" id="chart" onload="alert(1)">',
      '<style>@import "https://bad"</style><script>alert(1)</script>',
      '<image href="https://bad"/><foreignObject><iframe></iframe></foreignObject>',
      '<path style="fill:url(https://bad)" marker-end="url(#arrow)" d="M10 10"/>',
      '</svg>',
    ].join(''));
    expect(svg).not.toMatch(/onload|https:|script|image|foreignObject|iframe/i);
    expect(svg).toContain('url(#arrow)');
  });

  it('renders a real offline Mermaid flowchart as a static SVG', async () => {
    // jsdom has no font metrics. Simulate layout, not the diagram renderer.
    const proto = SVGElement.prototype;
    Object.defineProperty(proto, 'getBBox', { configurable: true, value: () => new DOMRect(0, 0, 36, 14) });
    Object.defineProperty(proto, 'getComputedTextLength', { configurable: true, value: () => 34 });
    try {
      const svg = await renderMermaid('graph TD; A[青花]-->B[墨玉]');
      expect(svg).toContain('<svg');
      expect(svg).toContain('青花');
      expect(svg).toContain('<style>');
      expect(svg).toContain('.node rect');
      expect(svg).not.toContain('@keyframes');
      expect(svg).not.toMatch(/<script|<foreignObject|<image|href=/i);
    } finally {
      Reflect.deleteProperty(proto, 'getBBox');
      Reflect.deleteProperty(proto, 'getComputedTextLength');
    }
  });
});
