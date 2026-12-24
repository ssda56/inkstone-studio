import { parseFrontmatter } from './frontmatter';

/** Plain-text metrics shared by note indexing, outline and reading UI. */
export interface TextStats {
  wordCount: number;
  readingMinutes: number;
  cjkCharacters: number;
  latinWords: number;
}

export interface NoteMetrics {
  title: string;
  excerpt: string;
  plainText: string;
  wordCount: number;
  readingMinutes: number;
}

export interface HeadingItem {
  level: number;
  text: string;
  /** One-based line in the full markdown document. */
  line: number;
  column: number;
  from: number;
  to: number;
  id: string;
}

const CJK_CHARACTER = /[\u3400-\u9fff\uf900-\ufaff]/g;
const LATIN_WORD = /[A-Za-z0-9_]+(?:'[A-Za-z]+)?/g;
export const DEFAULT_READING_SPEED = 400;
export const DEFAULT_EXCERPT_LENGTH = 160;

export function normalizeWhitespace(text: string): string {
  return text.replace(/[ \t]+/g, ' ').replace(/ *\r?\n */g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Converts Markdown to readable plain text for word counts and search snippets.
 * Fenced code and math blocks are not counted as prose; link labels and image
 * alt text remain readable.
 */
export function toPlainText(markdown: string): string {
  const body = parseFrontmatter(markdown).body;
  return normalizeWhitespace(
    body
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, ' ')
      .replace(/\$\$[\s\S]*?\$\$/g, ' ')
      .replace(/\\\[[\s\S]*?\\\]/g, ' ')
      .replace(/`([^`\n]*)`/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, '$2 $1')
      .replace(/^ {0,3}#{1,6}[ \t]+/gm, '')
      .replace(/[ \t]+#+[ \t]*$/gm, '')
      .replace(/^ {0,3}>[ \t]?/gm, '')
      .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*\d+\.\s+/gm, '')
      .replace(/^\s*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, ' ')
      .replace(/^\s*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?\s*$/gm, ' ')
      .replace(/(\*\*|__|~~|==|\*|_)/g, '')
      .replace(/\|/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
}

/** Counts each CJK ideograph as one unit and each Latin/number word as one unit. */
export function computeTextStats(text: string): TextStats {
  const cjkCharacters = (text.match(CJK_CHARACTER) ?? []).length;
  const latinWords = (text.replace(CJK_CHARACTER, ' ').match(LATIN_WORD) ?? []).length;
  const wordCount = cjkCharacters + latinWords;
  return {
    wordCount,
    readingMinutes: wordCount === 0 ? 0 : Math.max(1, Math.ceil(wordCount / DEFAULT_READING_SPEED)),
    cjkCharacters,
    latinWords,
  };
}

export function countWords(text: string): number {
  return computeTextStats(text).wordCount;
}

export function estimateReadingMinutes(wordCount: number, wordsPerMinute = DEFAULT_READING_SPEED): number {
  if (!Number.isFinite(wordCount) || wordCount <= 0) return 0;
  const speed = wordsPerMinute > 0 ? wordsPerMinute : DEFAULT_READING_SPEED;
  return Math.max(1, Math.ceil(wordCount / speed));
}

/**
 * Extracts ATX headings (outside frontmatter and fenced code) for the outline
 * sheet. Offsets point at the full heading line so callers can jump to it.
 */
export function extractHeadings(markdown: string): HeadingItem[] {
  const parsed = parseFrontmatter(markdown);
  const headings: HeadingItem[] = [];
  const lines = parsed.body.split('\n');
  let offset = parsed.bodyOffset;
  let fence: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    const lineStart = offset;
    offset += lines[i].length + 1;
    if (fence) {
      const closing = /^\s*(?:`{3,}|~{3,})\s*$/.exec(rawLine);
      if (closing) {
        const marker = closing[0].trim();
        if (marker[0] === fence.char && marker.length >= fence.length) fence = null;
      }
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(rawLine);
    if (opening) {
      fence = { char: opening[1][0], length: opening[1].length };
      continue;
    }
    const match = /^( {0,3})(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(rawLine);
    if (!match) continue;
    let rawText = match[3].replace(/[ \t]+#+[ \t]*$/, '').trim();
    if (!rawText) continue;
    rawText = rawText.replace(/(\*\*|__|~~|==|`)/g, '').replace(/\*|_/g, '').trim();
    if (!rawText) continue;
    const column = match[1].length + 1;
    const lineNumber = i + 1 + (markdown.slice(0, parsed.bodyOffset).match(/\n/g)?.length ?? 0);
    headings.push({
      level: match[2].length,
      text: rawText,
      line: lineNumber,
      column,
      from: lineStart,
      to: lineStart + rawLine.length,
      id: `heading-${lineNumber}-${headings.length}`,
    });
  }
  return headings;
}

export const extractOutline = extractHeadings;

export function extractTitle(markdown: string, fallbackTitle = '未命名文稿'): string {
  const headings = extractHeadings(markdown);
  const h1 = headings.find((heading) => heading.level === 1);
  if (h1) return h1.text.slice(0, 120) || fallbackTitle;
  const firstLine = parseFrontmatter(markdown)
    .body.split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return fallbackTitle;
  const plain = toPlainText(firstLine).slice(0, 120);
  return plain || fallbackTitle;
}

export function extractExcerpt(markdown: string, maxLength = DEFAULT_EXCERPT_LENGTH): string {
  return toPlainText(markdown).slice(0, maxLength);
}

export function getNoteMetrics(markdown: string, fallbackTitle = '未命名文稿'): NoteMetrics {
  const plainText = toPlainText(markdown);
  const stats = computeTextStats(plainText);
  return {
    title: extractTitle(markdown, fallbackTitle),
    excerpt: plainText.slice(0, DEFAULT_EXCERPT_LENGTH),
    plainText,
    wordCount: stats.wordCount,
    readingMinutes: stats.readingMinutes,
  };
}

export const parseNoteMetrics = getNoteMetrics;
export const analyzeNote = getNoteMetrics;

export function formatReadingMinutes(minutes: number): string {
  if (minutes <= 0) return '< 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分钟`;
}

export function formatWordCount(wordCount: number): string {
  if (wordCount < 1000) return `${wordCount} 字`;
  if (wordCount < 10000) return `${(wordCount / 1000).toFixed(1).replace(/\.0$/, '')}k 字`;
  return `${(wordCount / 10000).toFixed(1).replace(/\.0$/, '')} 万字`;
}
