import { escapeRegExp } from '@/core/searchService';

export interface TextMatch {
  from: number;
  to: number;
}

/** Literal search (not regex) with optional case sensitivity; returns UTF-16 ranges in the original text. */
export function findLiteralMatches(text: string, query: string, caseSensitive: boolean): TextMatch[] {
  if (!query) return [];
  const pattern = new RegExp(escapeRegExp(query), caseSensitive ? 'g' : 'gi');
  const matches: TextMatch[] = [];
  let found: RegExpExecArray | null;
  while ((found = pattern.exec(text)) !== null) {
    if (found[0].length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    matches.push({ from: found.index, to: found.index + found[0].length });
  }
  return matches;
}

export function replaceSingleMatch(
  text: string,
  query: string,
  replacement: string,
  caseSensitive: boolean,
  index: number,
): { content: string; replaced: number } {
  const matches = findLiteralMatches(text, query, caseSensitive);
  if (index < 0 || index >= matches.length) return { content: text, replaced: 0 };
  const target = matches[index];
  return { content: text.slice(0, target.from) + replacement + text.slice(target.to), replaced: 1 };
}

export function replaceAllMatches(
  text: string,
  query: string,
  replacement: string,
  caseSensitive: boolean,
): { content: string; replaced: number } {
  const matches = findLiteralMatches(text, query, caseSensitive);
  if (matches.length === 0) return { content: text, replaced: 0 };
  let output = '';
  let cursor = 0;
  for (const match of matches) {
    output += text.slice(cursor, match.from) + replacement;
    cursor = match.to;
  }
  output += text.slice(cursor);
  return { content: output, replaced: matches.length };
}
