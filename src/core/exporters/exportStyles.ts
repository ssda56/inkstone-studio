// Keep original font basenames: production CSS transforms replace them with hashed
// URLs, which would no longer match the inlined woff2 modules below.
import katexCssInline from 'katex/dist/katex.min.css?raw';
import tokensCssInline from '../../theme/tokens.css?inline';
import typographyCssInline from '../../theme/typography.css?inline';
import notoSerifScWoff2Inline from '../../../public/fonts/NotoSerifSC-VF.woff2?inline';
import notoSerifScOflRaw from '../../../public/fonts/OFL.txt?raw';
import type { ThemeMode } from '../../platform/types';

/**
 * Single source of truth for the Chinese serif body/display font shared by
 * in-app reading (--font-reading / --font-display in theme/tokens.css) and
 * offline exports. In-app reading resolves the bundled woff2 from the package
 * origin via ensureReadingFontFace(); offline HTML/PNG inline the exact same
 * OFL font binary as a data: URI (never a network URL).
 */
export const CJK_FONT_FAMILY = 'Noto Serif SC';
export const CJK_FONT_BASENAME = 'NotoSerifSC-VF.woff2';
export const CJK_FONT_PACKAGE_PATH = 'fonts/NotoSerifSC-VF.woff2';
export const READING_FONT_STACK = '"Noto Serif SC","Songti SC","Source Han Serif SC",Georgia,serif';
export const DISPLAY_FONT_STACK = '"Noto Serif SC","STZhongsong","Songti SC",Georgia,serif';
export const CJK_FONT_LICENSE_TEXT = String(notoSerifScOflRaw);

function toWoff2DataUri(raw: string): string {
  if (typeof raw !== 'string' || !raw.startsWith('data:')) return '';
  const comma = raw.indexOf(',');
  if (comma < 0) return '';
  const payload = raw.slice(comma + 1);
  // Never relabel an empty, truncated or non-base64 payload as a usable font.
  if (!/;base64$/i.test(raw.slice(0, comma)) || payload.length < 8 || payload.length % 4 !== 0) return '';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return '';
  try {
    // A real WOFF2 stream starts with the ASCII signature "wOF2".
    if (atob(payload.slice(0, 8)).slice(0, 4) !== 'wOF2') return '';
  } catch {
    return '';
  }
  return 'data:font/woff2;base64,' + payload;
}

const CJK_WOFF2_DATA_URI = toWoff2DataUri(String(notoSerifScWoff2Inline));
let cachedCjkFontFaceDataUriCss: string | null = null;

/** Builds a self-contained @font-face rule for the shared reading/display CJK font. */
export function buildCjkFontFaceCss(src: string, fontDisplay: 'block' | 'swap' = 'block'): string {
  return `@font-face{font-family:"${CJK_FONT_FAMILY}";src:url("${src}") format("woff2");font-weight:100 900;font-style:normal;font-display:${fontDisplay}}`;
}

/** Returns the inline data: URI @font-face CSS used by offline HTML / PNG exports. */
export function buildCjkFontFaceDataUriCss(): string {
  if (!CJK_WOFF2_DATA_URI) throw new Error('Bundled Noto Serif SC woff2 font is missing');
  // Build the ~15 MB inline rule once; repeated PNG/HTML exports reuse the same string.
  if (cachedCjkFontFaceDataUriCss === null) cachedCjkFontFaceDataUriCss = buildCjkFontFaceCss(CJK_WOFF2_DATA_URI, 'block');
  return cachedCjkFontFaceDataUriCss;
}

/** Returns the exact OFL Noto Serif SC woff2 bytes as a data:font/woff2;base64 URI, or '' if invalid. */
export function getBundledCjkFontDataUri(): string {
  return CJK_WOFF2_DATA_URI;
}

/**
 * Registers the same Noto Serif SC family for in-app reading using the local
 * bundled package asset (zero external requests; fonts load lazily only when
 * .ink-reading / --font-reading / --font-display actually reference the family).
 * Idempotent per document; never touches exported offline HTML documents.
 */
export function ensureReadingFontFace(doc?: Document | null): void {
  const target = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!target || !target.head) return;
  const selector = 'style[data-inkstone-cjk-font="reading"]';
  if (target.head.querySelector(selector)) return;
  const style = target.createElement('style');
  style.setAttribute('data-inkstone-cjk-font', 'reading');
  style.textContent = buildCjkFontFaceCss(CJK_FONT_PACKAGE_PATH, 'swap');
  target.head.appendChild(style);
}
// Wire in-app reading to the shared CJK family whenever exporter styles load
// (both .ink-reading and HTML export resolve "Noto Serif SC" via tokens.css).
if (typeof document !== 'undefined') ensureReadingFontFace(document);

const woff2Modules = import.meta.glob('/node_modules/katex/dist/fonts/*.woff2', {
  query: '?inline',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const WOFF2_BY_BASENAME: Record<string, string> = {};
for (const [key, value] of Object.entries(woff2Modules)) {
  const base = key.split('/').pop() ?? key;
  if (typeof value === 'string' && value.startsWith('data:font/')) WOFF2_BY_BASENAME[base] = value;
}

/** Strips Tailwind build directives and any @import / remote url() rules. */
export function sanitizeInlineCss(css: string): string {
  let out = css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@tailwind\s+[a-z-]+\s*;/gi, '')
    .replace(/@import\s+[^;]+;/gi, '');
  // Remove non-data url(...) references so inline CSS can never trigger network loads.
  out = out.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (whole, _q, target: string) => {
    const t = target.trim();
    if (t.startsWith('data:') || t.startsWith('#')) return whole;
    return 'url("")';
  });
  return out;
}

/** Rewrites KaTeX @font-face src lists to only bundled woff2 data: URIs. */
export function inlineKatexFontUrls(css: string, fontMap: Record<string, string> = WOFF2_BY_BASENAME): string {
  const withFonts = css.replace(/@font-face\s*\{([^{}]*)\}/gi, (_block, body: string) => {
    const urls = Array.from(body.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g)).map((m) => m[2].trim());
    for (const u of urls) {
      if (!u.toLowerCase().endsWith('.woff2')) continue;
      const base = u.split('/').pop() ?? '';
      const dataUri = fontMap[base];
      if (dataUri) {
        const rest = body.replace(/src\s*:[^;]+;?/i, `src:url("${dataUri}") format("woff2");`);
        return `@font-face{${rest.trim()}}`;
      }
    }
    return '';
  });
  return sanitizeInlineCss(withFonts);
}

function isNodeTestRuntime(): boolean {
  if (typeof process !== 'undefined' && Boolean((process as unknown as { versions?: { node?: string } }).versions?.node)) return true;
  return Boolean((import.meta as unknown as { env?: { SSR?: boolean } }).env?.SSR);
}

async function readTextFileViaNodeFs(filePath: string): Promise<string> {
  const fsModule = 'node:' + 'fs/promises';
  const fs = await import(/* @vite-ignore */ fsModule) as typeof import('node:fs/promises');
  return fs.readFile(filePath, 'utf8');
}

async function loadBundledKatexCss(): Promise<string> {
  if (typeof katexCssInline === 'string' && katexCssInline.includes('.katex')) return katexCssInline;
  if (isNodeTestRuntime()) {
    try {
      return await readTextFileViaNodeFs('node_modules/katex/dist/katex.min.css');
    } catch {
      return '';
    }
  }
  return '';
}

async function loadBundledCssFallback(inlineValue: string, relativePath: string): Promise<string> {
  if (typeof inlineValue === 'string' && inlineValue.trim().length > 0) return inlineValue;
  if (isNodeTestRuntime()) {
    try {
      return await readTextFileViaNodeFs(relativePath);
    } catch {
      return '';
    }
  }
  return '';
}

export interface ThemePalette {
  desk: string;
  paper: string;
  ink: string;
  ink2: string;
  ink3: string;
  tint: string;
  tintSoft: string;
  seal: string;
  rule: string;
  wash: string;
}

export const THEME_PALETTES: Record<ThemeMode, ThemePalette> = {
  cobalt: {
    desk: '#ebf1f8', paper: '#fcfdff', ink: '#172536', ink2: '#2f4257', ink3: '#697d93',
    tint: '#2256a6', tintSoft: 'rgba(34, 86, 166, 0.12)', seal: '#b84a39',
    rule: 'rgba(23, 37, 54, 0.09)', wash: 'rgba(23, 37, 54, 0.045)',
  },
  jade: {
    desk: '#0b1210', paper: '#111b18', ink: '#e6efea', ink2: '#bbd0c6', ink3: '#738c81',
    tint: '#4cc99b', tintSoft: 'rgba(76, 201, 155, 0.16)', seal: '#d9b26f',
    rule: 'rgba(230, 239, 234, 0.1)', wash: 'rgba(230, 239, 234, 0.06)',
  },
};

function paletteVars(p: ThemePalette): string {
  return [
    `--desk:${p.desk}`, `--paper:${p.paper}`, `--ink:${p.ink}`, `--ink-2:${p.ink2}`, `--ink-3:${p.ink3}`,
    `--tint:${p.tint}`, `--tint-soft:${p.tintSoft}`, `--seal:${p.seal}`, `--rule:${p.rule}`, `--wash:${p.wash}`,
    '--font-display:' + DISPLAY_FONT_STACK,
    '--font-reading:' + READING_FONT_STACK,
    '--font-ui:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif',
    '--font-mono:ui-monospace,"Cascadia Code","JetBrains Mono",Consolas,monospace',
  ].join(';') + ';';
}

export const BASE_EXPORT_CSS = [
  'html,body{margin:0;padding:0;background:var(--desk);color:var(--ink-2);-webkit-text-size-adjust:100%}',
  '*{box-sizing:border-box}',
  '.ink-export-page{max-width:780px;margin:0 auto;padding:40px 32px 56px;background:var(--paper);color:var(--ink-2);font-family:var(--font-reading);font-size:17px;line-height:1.85;letter-spacing:.02em;overflow-wrap:anywhere;word-break:break-word}',
  '.ink-export-meta{margin-bottom:24px;padding-bottom:16px;border-bottom:1px solid var(--rule);font:12px/1.6 var(--font-ui);color:var(--ink-3);display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}',
  '.ink-export-page :is(h1,h2,h3,h4,h5,h6){font-family:var(--font-display);font-weight:600;color:var(--ink);line-height:1.45;margin:1.3em 0 .55em;break-after:avoid;page-break-after:avoid}',
  '.ink-export-page h1{font-size:1.72em;margin-top:0;letter-spacing:.01em}',
  '.ink-export-page h2{font-size:1.38em}',
  '.ink-export-page h3{font-size:1.18em}',
  '.ink-export-page p{margin:.85em 0}',
  '.ink-export-page a{color:var(--tint);text-decoration:underline;text-underline-offset:.18em;word-break:break-all}',
  '.ink-export-page blockquote{margin:1em 0;padding:.3em 0 .3em 1em;border-inline-start:3px solid var(--tint);color:var(--ink-3);background:var(--wash)}',
  '.ink-export-page blockquote p{margin:.35em 0}',
  '.ink-export-page ul,.ink-export-page ol{padding-left:1.5em;margin:.8em 0}',
  '.ink-export-page ul{list-style:disc}',
  '.ink-export-page ol{list-style:decimal}',
  '.ink-export-page li{margin:.3em 0}',
  '.ink-export-page .task-list-item{list-style:none}',
  '.ink-export-page .task-list-item>input{margin-left:-1.35em;margin-right:.45em;accent-color:var(--tint)}',
  '.ink-export-page code{font: .88em/1.6 ui-monospace,"Cascadia Code",Consolas,monospace;background:var(--wash);color:var(--seal);padding:.12em .32em;border-radius:.25em}',
  '.ink-export-page pre{background:var(--wash);color:var(--ink);padding:1em 1.1em;border-radius:8px;overflow-x:auto;font:.86em/1.65 ui-monospace,Consolas,monospace;margin:1em 0;white-space:pre-wrap;word-break:break-word}',
  '.ink-export-page pre code{background:transparent;color:inherit;padding:0;font-size:inherit}',
  '.ink-export-page hr{border:0;border-top:1px solid var(--rule);margin:1.8em 0}',
  '.ink-export-page table{border-collapse:collapse;width:100%;margin:1.2em 0;font-size:.95em;display:table}',
  '.ink-export-page th,.ink-export-page td{border:1px solid var(--rule);padding:.5em .7em;text-align:left;vertical-align:top}',
  '.ink-export-page th{background:var(--wash);color:var(--ink);font-weight:600}',
  '.ink-export-page img{display:block;max-width:100%;height:auto;margin:1em auto;border-radius:6px}',
  '.ink-export-page .mermaid-diagram{margin:1.2em 0;padding:8px;text-align:center;background:transparent;overflow:hidden}',
  '.ink-export-page .mermaid-diagram svg{max-width:100%;height:auto;display:block;margin:0 auto}',
  '.ink-export-page .mermaid-source{font-family:ui-monospace,Consolas,monospace;background:var(--wash);padding:10px;border-radius:6px;white-space:pre-wrap}',
  '.ink-export-page .math-block{overflow-x:auto;margin:1em 0;padding:.2em 0}',
  '.ink-export-page .render-fallback{color:var(--ink-3)}',
  '.ink-export-seal{margin-top:44px;display:flex;align-items:center;justify-content:space-between;gap:16px;color:var(--ink-3);font:12px/1.5 var(--font-ui)}',
  '.ink-seal-stamp{display:inline-flex;align-items:center;justify-content:center;min-width:34px;height:34px;padding:0 7px;border:1.5px solid var(--seal);color:var(--seal);border-radius:4px;font:600 15px/1.1 var(--font-display);letter-spacing:2px;transform:rotate(-4deg)}',
  '@media print{html,body{background:var(--paper)}.ink-export-page{max-width:none;padding:0;box-shadow:none}}',
].join('\n');

export interface BundledExportStyles {
  katexCss: string;
  cjkFontFaceCss: string;
  tokensCss: string;
  typographyCss: string;
  baseCss: string;
}

let cachedStyles: Promise<BundledExportStyles> | null = null;

export function loadBundledExportStyles(): Promise<BundledExportStyles> {
  if (!cachedStyles) {
    cachedStyles = (async () => {
      const [rawKatex, rawTokens, rawTypo] = await Promise.all([
        loadBundledKatexCss(),
        loadBundledCssFallback(tokensCssInline, 'src/theme/tokens.css'),
        loadBundledCssFallback(typographyCssInline, 'src/theme/typography.css'),
      ]);
      return {
        katexCss: inlineKatexFontUrls(rawKatex),
        // Built from the verified bundled data: URI only; never re-run url() regexes over it.
        cjkFontFaceCss: buildCjkFontFaceDataUriCss(),
        tokensCss: sanitizeInlineCss(rawTokens),
        typographyCss: sanitizeInlineCss(rawTypo),
        baseCss: BASE_EXPORT_CSS,
      };
    })();
  }
  return cachedStyles;
}

/** Returns self-contained CSS for a given theme with zero external url()/imports. */
export async function buildExportStylesheet(
  theme: ThemeMode,
  extraCss?: string,
  scopeSelector = '',
  includeCjkFont = true,
): Promise<string> {
  const styles = await loadBundledExportStyles();
  const prefix = scopeSelector.trim();
  const scopeRule = prefix
    ? `${prefix}{${paletteVars(THEME_PALETTES[theme])}}`
    : `html[data-theme="${theme}"]{${paletteVars(THEME_PALETTES[theme])}} :root{${paletteVars(THEME_PALETTES[theme])}}`;
  const extras = extraCss ? sanitizeInlineCss(extraCss) : '';
  // Typography CSS contains @layer/@tailwind rules already stripped; include only plain rules.
  const typo = styles.typographyCss.replace(/@layer[^{]*\{[\s\S]*?\n\}/g, '');
  return [
    scopeRule,
    styles.tokensCss,
    typo,
    styles.baseCss,
    ...(includeCjkFont ? [styles.cjkFontFaceCss] : []),
    styles.katexCss,
    extras,
  ].join('\n');
}

export function getBundledWoff2DataUri(basename: string): string | undefined {
  return WOFF2_BY_BASENAME[basename];
}
