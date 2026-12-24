/**
 * Lossless YAML frontmatter + dual-source tag helpers.
 *
 * The editor owns the raw markdown string. Tag operations therefore never
 * re-serialize the whole YAML document: they only touch the `tags` field and
 * leave every other field, comment, blank line and line ending in place.
 */

export type TagSource = 'yaml' | 'inline' | 'both';

export interface NoteTagRecord {
  id: string;
  noteId: string;
  tag: string;
  source: TagSource;
}

export interface InlineTagOccurrence {
  tag: string;
  raw: string;
  /** Zero-based UTF-16 offset of the leading '#'. */
  from: number;
  /** Zero-based exclusive end offset. */
  to: number;
  start: number;
  end: number;
  /** One-based line and column in the full markdown document. */
  line: number;
  column: number;
}

export interface FrontmatterParseResult {
  hasFrontmatter: boolean;
  /** Frontmatter body without the enclosing '---' lines. */
  raw: string;
  frontmatter: string;
  /** Markdown after the closing delimiter. */
  body: string;
  /** Alias for body (gray-matter compatible). */
  content: string;
  bodyOffset: number;
  closingOffset: number;
  lineEnding: string;
  tags: string[];
  data: Record<string, unknown>;
}

interface DetectedFrontmatter {
  blockStart: number;
  closingStart: number;
  bodyStart: number;
  eol: string;
}

interface BlockLine {
  text: string;
  eol: string;
}

interface TagsField {
  headerIndex: number;
  style: 'flow' | 'block';
  commentSuffix: string;
  endIndex: number;
}

const YAML_SPECIAL_SCALARS = /^(?:true|false|null|yes|no|on|off|~)$/i;
const PLAIN_SAFE_TAG = /^[\p{L}\p{N}_-]+$/u;

export function normalizeTagName(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^#+/, '')
    .replace(/[\s\u3000]+/g, '-')
    .toLowerCase();
}

export function normalizeTagList(tags: Iterable<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of tags) {
    const tag = normalizeTagName(value);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function detectFrontmatter(markdown: string): DetectedFrontmatter | null {
  const open = /^(?:\uFEFF)?---[ \t]*(\r\n|\n|\r)/.exec(markdown);
  if (!open) return null;
  const blockStart = open[0].length;
  let pos = blockStart;
  while (pos <= markdown.length) {
    const nl = markdown.indexOf('\n', pos);
    const lineEnd = nl === -1 ? markdown.length : nl;
    let textEnd = lineEnd;
    if (textEnd > pos && markdown[textEnd - 1] === '\r') textEnd -= 1;
    const line = markdown.slice(pos, textEnd);
    if (/^---[ \t]*$/.test(line)) {
      const bodyStart = nl === -1 ? markdown.length : nl + 1;
      return { blockStart, closingStart: pos, bodyStart, eol: open[1] };
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

function splitBlock(block: string): BlockLine[] {
  const lines: BlockLine[] = [];
  let pos = 0;
  while (pos < block.length) {
    const nl = block.indexOf('\n', pos);
    if (nl === -1) {
      lines.push({ text: block.slice(pos), eol: '' });
      break;
    }
    let textEnd = nl;
    let eol = '\n';
    if (textEnd > pos && block[textEnd - 1] === '\r') {
      textEnd -= 1;
      eol = '\r\n';
    }
    lines.push({ text: block.slice(pos, textEnd), eol });
    pos = nl + 1;
  }
  return lines;
}

interface ValueAndComment {
  value: string;
  /** Whitespace + trailing comment, preserved verbatim when rewriting a line. */
  commentSuffix: string;
}

function splitValueAndComment(text: string): ValueAndComment {
  let quote: '"' | "'" | null = null;
  let commentAt = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      commentAt = i;
      break;
    }
  }
  const valuePart = commentAt >= 0 ? text.slice(0, commentAt) : text;
  const trimmed = valuePart.trim();
  if (commentAt < 0) {
    const end = valuePart.trimEnd().length;
    return { value: trimmed, commentSuffix: valuePart.slice(end) };
  }
  // Keep the exact whitespace between the value and '#'.
  const leadingSpaces = valuePart.slice(valuePart.trimEnd().length);
  return { value: trimmed, commentSuffix: leadingSpaces + text.slice(commentAt) };
}

function splitFlowItems(text: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) {
        current += text[++i];
      } else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        if (text[i + 1] === "'") current += text[++i];
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      items.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) items.push(current);
  return items;
}

function parseYamlScalar(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function parseTagValue(raw: string): string[] {
  let value = raw.trim();
  if (!value || value === '~' || /^null$/i.test(value)) return [];
  if (value.startsWith('[')) {
    const close = value.lastIndexOf(']');
    if (close > 0) value = value.slice(1, close);
    return normalizeTagList(splitFlowItems(value).map(parseYamlScalar));
  }
  if (value.includes(',')) {
    return normalizeTagList(splitFlowItems(value).map(parseYamlScalar));
  }
  return normalizeTagList([parseYamlScalar(value)]);
}

function parseTagsFromField(lines: BlockLine[], headerIndex: number, rest: string): { tags: string[]; style: 'flow' | 'block'; endIndex: number } {
  const { value } = splitValueAndComment(rest);
  if (value.trim().length > 0) {
    return { tags: parseTagValue(value), style: 'flow', endIndex: headerIndex };
  }
  const tags: string[] = [];
  let endIndex = headerIndex;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const text = lines[i].text;
    if (/^\s*$/.test(text) || /^\s*#/.test(text)) {
      endIndex = i;
      continue;
    }
    const item = /^([ \t]*)-(?:[ \t]+(.*)|[ \t]*)$/.exec(text);
    if (item) {
      const rawValue = splitValueAndComment(item[2] ?? '').value;
      const parsed = parseYamlScalar(rawValue);
      if (parsed) tags.push(...normalizeTagList([parsed]));
      endIndex = i;
      continue;
    }
    // Indented continuation lines belong to the block; top-level keys stop it.
    if (/^[ \t]+/.test(text)) {
      endIndex = i;
      continue;
    }
    break;
  }
  return { tags: normalizeTagList(tags), style: 'block', endIndex };
}

function findTagsField(lines: BlockLine[]): TagsField | null {
  for (let i = 0; i < lines.length; i++) {
    const header = /^(["']?)tags\1[ \t]*:(.*)$/.exec(lines[i].text);
    if (!header) continue;
    const rest = header[2] ?? '';
    const parsed = parseTagsFromField(lines, i, rest);
    return {
      headerIndex: i,
      style: parsed.style,
      commentSuffix: splitValueAndComment(rest).commentSuffix,
      endIndex: parsed.endIndex,
    };
  }
  return null;
}

function parseSimpleFields(lines: BlockLine[]): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Za-z0-9_-]+)[ \t]*:(.*)$/.exec(lines[i].text);
    if (!match) continue;
    const key = match[1];
    const rest = match[2] ?? '';
    const { value } = splitValueAndComment(rest);
    if (value.trim().length > 0) {
      if (key === 'tags' || key === 'tag') data[key] = parseTagValue(value);
      else data[key] = parseYamlScalar(value);
      continue;
    }
    const list: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const item = /^([ \t]*)-(?:[ \t]+(.*)|[ \t]*)$/.exec(lines[j].text);
      if (item) {
        const parsed = parseYamlScalar(splitValueAndComment(item[2] ?? '').value);
        if (parsed) list.push(parsed);
        continue;
      }
      if (/^\s*(?:#.*)?$/.test(lines[j].text)) continue;
      break;
    }
    if (list.length > 0) {
      data[key] = key === 'tags' || key === 'tag' ? normalizeTagList(list) : list;
      i = j - 1;
    }
  }
  return data;
}

/** Parses leading YAML frontmatter for metadata while retaining the exact source. */
export function parseFrontmatter(markdown: string): FrontmatterParseResult {
  const detected = detectFrontmatter(markdown);
  if (!detected) {
    return {
      hasFrontmatter: false,
      raw: '',
      frontmatter: '',
      body: markdown,
      content: markdown,
      bodyOffset: 0,
      closingOffset: 0,
      lineEnding: '\n',
      tags: [],
      data: {},
    };
  }
  const block = markdown.slice(detected.blockStart, detected.closingStart);
  const raw = block.replace(/(?:\r\n|\n|\r)$/, '');
  const lines = splitBlock(block);
  const field = findTagsField(lines);
  const tags = field ? parseTagsFromBlock(lines, field) : [];
  return {
    hasFrontmatter: true,
    raw,
    frontmatter: raw,
    body: markdown.slice(detected.bodyStart),
    content: markdown.slice(detected.bodyStart),
    bodyOffset: detected.bodyStart,
    closingOffset: detected.closingStart,
    lineEnding: detected.eol,
    tags,
    data: parseSimpleFields(lines),
  };
}

function parseTagsFromBlock(lines: BlockLine[], field: TagsField): string[] {
  const rest = /^(["']?)tags\1[ \t]*:(.*)$/.exec(lines[field.headerIndex].text)?.[2] ?? '';
  return parseTagsFromField(lines, field.headerIndex, rest).tags;
}

export function getYamlTags(markdown: string): string[] {
  return parseFrontmatter(markdown).tags;
}

function yamlScalar(tag: string): string {
  if (PLAIN_SAFE_TAG.test(tag) && !YAML_SPECIAL_SCALARS.test(tag) && !/^-?\d+(?:\.\d+)?$/.test(tag)) {
    return tag;
  }
  return JSON.stringify(tag);
}

/**
 * Replaces only the YAML `tags` field. Other fields, comments and all content
 * outside the tags field are copied byte-for-byte from the input.
 */
export function setYamlTags(markdown: string, tags: Iterable<string>): string {
  const normalized = normalizeTagList(tags);
  const detected = detectFrontmatter(markdown);
  if (!detected) {
    if (normalized.length === 0) return markdown;
    const itemLines = normalized.map((tag) => `  - ${yamlScalar(tag)}`).join('\n');
    return `---\ntags:\n${itemLines}\n---\n${markdown}`;
  }
  const block = markdown.slice(detected.blockStart, detected.closingStart);
  const lines = splitBlock(block);
  const field = findTagsField(lines);
  if (!field) {
    if (normalized.length === 0) return markdown;
    const eol = detected.eol;
    const itemLines = normalized.map((tag) => `  - ${yamlScalar(tag)}`).join(eol) + eol;
    const addition = (block.length > 0 && !/(?:\r\n|\n|\r)$/.test(block) ? eol : '') + `tags:${eol}` + itemLines;
    return markdown.slice(0, detected.blockStart) + block + addition + markdown.slice(detected.closingStart);
  }
  const eol = detected.eol;
  if (field.style === 'flow') {
    const header = lines[field.headerIndex];
    lines[field.headerIndex] = {
      ...header,
      text: `tags: [${normalized.map(yamlScalar).join(', ')}]${field.commentSuffix}`,
    };
  } else {
    const nextSet = new Set(normalized);
    const oldTags = parseTagsFromBlock(lines, field);
    const oldSet = new Set(oldTags);
    const keptLines: BlockLine[] = [];
    const emitted = new Set<string>();
    let indent = '  ';
    let foundIndent = false;
    for (let i = field.headerIndex + 1; i <= field.endIndex; i++) {
      const line = lines[i];
      const item = /^([ \t]*)-(?:[ \t]+(.*)|[ \t]*)$/.exec(line.text);
      if (item) {
        if (!foundIndent) {
          indent = item[1];
          foundIndent = true;
        }
        const tag = normalizeTagList([parseYamlScalar(splitValueAndComment(item[2] ?? '').value)])[0] ?? '';
        if (!tag || !nextSet.has(tag) || emitted.has(tag)) continue;
        emitted.add(tag);
        keptLines.push(line);
        continue;
      }
      // Preserve comments, blank lines and indented continuation lines verbatim.
      keptLines.push(line);
    }
    for (const tag of normalized) {
      if (oldSet.has(tag) && emitted.has(tag)) continue;
      if (emitted.has(tag)) continue;
      keptLines.push({ text: `${indent}- ${yamlScalar(tag)}`, eol });
    }
    lines.splice(field.headerIndex + 1, field.endIndex - field.headerIndex, ...keptLines);
  }
  return markdown.slice(0, detected.blockStart) + lines.map((line) => line.text + line.eol).join('') + markdown.slice(detected.closingStart);
}

export function addYamlTags(markdown: string, tags: Iterable<string>): string {
  const current = getYamlTags(markdown);
  return setYamlTags(markdown, [...current, ...tags]);
}

export function addYamlTag(markdown: string, tag: string): string {
  return addYamlTags(markdown, [tag]);
}

export function removeYamlTag(markdown: string, tag: string): string {
  const target = normalizeTagName(tag);
  if (!target) return markdown;
  const current = getYamlTags(markdown);
  if (!current.includes(target)) return markdown;
  return setYamlTags(markdown, current.filter((item) => item !== target));
}

function offsetToLineColumn(markdown: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastLineStart = 0;
  for (let i = 0; i < offset && i < markdown.length; i++) {
    if (markdown.charCodeAt(i) === 10) {
      line += 1;
      lastLineStart = i + 1;
    }
  }
  return { line, column: offset - lastLineStart + 1 };
}

function maskRange(chars: string[], from: number, to: number): void {
  for (let i = from; i < to && i < chars.length; i++) {
    if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
  }
}

/** Masks fenced code blocks and inline code spans without changing offsets. */
function maskCodeForInlineTags(body: string): string {
  const chars = body.split('');
  let pos = 0;
  let fence: { char: string; length: number } | null = null;
  while (pos < body.length) {
    const nl = body.indexOf('\n', pos);
    const end = nl === -1 ? body.length : nl;
    let textEnd = end;
    if (textEnd > pos && body[textEnd - 1] === '\r') textEnd -= 1;
    const lineText = body.slice(pos, textEnd);
    if (fence) {
      maskRange(chars, pos, end);
      const closing = /^\s*(?:`{3,}|~{3,})\s*$/.exec(lineText);
      if (closing) {
        const marker = closing[0].trim();
        if (marker[0] === fence.char && marker.length >= fence.length) fence = null;
      }
    } else {
      const opening = /^ {0,3}(`{3,}|~{3,})/.exec(lineText);
      if (opening) {
        fence = { char: opening[1][0], length: opening[1].length };
        maskRange(chars, pos, end);
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  const withoutFences = chars.join('');
  const inline = /(`+)([^`\n]*?)\1/g;
  let match: RegExpExecArray | null;
  while ((match = inline.exec(withoutFences)) !== null) {
    maskRange(chars, match.index, match.index + match[0].length);
  }
  return chars.join('');
}

/**
 * Locates inline #tags in markdown, skipping YAML frontmatter, fenced code and
 * inline code spans. Offsets are exact and can be confirmed with the user
 * before a targeted removal.
 */
export function findInlineTagOccurrences(markdown: string): InlineTagOccurrence[] {
  const parsed = parseFrontmatter(markdown);
  const base = parsed.bodyOffset;
  const masked = maskCodeForInlineTags(parsed.body);
  const occurrences: InlineTagOccurrence[] = [];
  const pattern = /(?:^|[\s\u3000(（])#([^#\s.,;:!?，。；：！？、（）()[\]【】{}"'`|/]{1,48})/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    const hashRel = match[0].indexOf('#');
    if (hashRel < 0) continue;
    const rawTag = match[1];
    if (/^\d+$/.test(rawTag)) continue;
    const tag = normalizeTagName(rawTag);
    if (!tag) continue;
    const from = base + match.index + hashRel;
    const to = from + 1 + rawTag.length;
    const pos = offsetToLineColumn(markdown, from);
    occurrences.push({ tag, raw: `#${rawTag}`, from, to, start: from, end: to, line: pos.line, column: pos.column });
  }
  return occurrences;
}

export function extractInlineTags(markdown: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const occurrence of findInlineTagOccurrences(markdown)) {
    if (seen.has(occurrence.tag)) continue;
    seen.add(occurrence.tag);
    tags.push(occurrence.tag);
  }
  return tags;
}

export function locateInlineTag(markdown: string, tag: string): InlineTagOccurrence[] {
  const target = normalizeTagName(tag);
  return findInlineTagOccurrences(markdown).filter((occurrence) => occurrence.tag === target);
}

/**
 * Removes one previously located inline tag token. Throws when the markdown has
 * changed and the saved offsets no longer point at the same tag, preventing an
 * accidental deletion from a stale confirmation dialog.
 */
export function removeInlineTagAt(markdown: string, occurrence: Pick<InlineTagOccurrence, 'tag' | 'from' | 'to'>): string {
  const target = normalizeTagName(occurrence.tag);
  const current = findInlineTagOccurrences(markdown).find(
    (item) => item.from === occurrence.from && item.to === occurrence.to && item.tag === target,
  );
  if (!current) throw new Error('Inline tag location is stale; please locate and confirm again');
  let from = current.from;
  const to = current.to;
  if (from > 0 && (markdown[from - 1] === ' ' || markdown[from - 1] === '\t')) {
    const next = markdown[to] ?? '';
    if (next === '' || /[\s，。；：！？、,.!?;:)]/.test(next)) from -= 1;
  }
  return markdown.slice(0, from) + markdown.slice(to);
}

export const removeInlineTagOccurrence = removeInlineTagAt;
export const extractInlineTagOccurrences = findInlineTagOccurrences;

/**
 * Derives note_tags rows from both sources. A tag seen in YAML and inline text
 * gets source 'both'; all others are 'yaml' or 'inline'.
 */
export function collectTagRecords(noteId: string, markdown: string): NoteTagRecord[] {
  const yamlTags = normalizeTagList(parseFrontmatter(markdown).tags);
  const inlineTags = extractInlineTags(markdown);
  const yamlSet = new Set(yamlTags);
  const inlineSet = new Set(inlineTags);
  const all: string[] = [];
  const seen = new Set<string>();
  for (const tag of [...yamlTags, ...inlineTags]) {
    if (seen.has(tag)) continue;
    seen.add(tag);
    all.push(tag);
  }
  return all.map((tag) => ({
    id: `${noteId}::${tag}`,
    noteId,
    tag,
    source: yamlSet.has(tag) && inlineSet.has(tag) ? 'both' : yamlSet.has(tag) ? 'yaml' : 'inline',
  }));
}

export const getNoteTags = collectTagRecords;
