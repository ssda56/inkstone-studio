import { parseFrontmatter } from '@/core/frontmatter';
import { computeTextStats, extractHeadings, getNoteMetrics } from '@/core/metrics';

/** Derived, non-body metadata for the workspace status and outline/statistics sheet. */
export interface DerivedMetrics {
  wordCount: number;
  readingMinutes: number;
  characters: number;
  cjkCharacters: number;
  latinWords: number;
  paragraphs: number;
  headings: number;
}

export const EMPTY_DERIVED_METRICS: DerivedMetrics = {
  wordCount: 0,
  readingMinutes: 0,
  characters: 0,
  cjkCharacters: 0,
  latinWords: 0,
  paragraphs: 0,
  headings: 0,
};

export function computeDerivedMetrics(markdown: string): DerivedMetrics {
  const metrics = getNoteMetrics(markdown);
  const text = computeTextStats(metrics.plainText);
  const body = parseFrontmatter(markdown).body;
  const paragraphs = body
    .split(/\r?\n[ \t]*\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^([-*_]\s*){3,}$/.test(part)).length;
  return {
    wordCount: metrics.wordCount,
    readingMinutes: metrics.readingMinutes,
    characters: metrics.plainText.length,
    cjkCharacters: text.cjkCharacters,
    latinWords: text.latinWords,
    paragraphs,
    headings: extractHeadings(markdown).length,
  };
}
