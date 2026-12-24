import type { StorageAdapter, NoteMeta } from '../platform/types';
import { collectTagRecords, normalizeTagName } from './frontmatter';
import { parseNoteMetrics } from './metrics';

export type SearchMatchedField = 'title' | 'body' | 'tags';

export interface SearchQuery {
  text: string;
  notebookId?: string;
  tag?: string;
  includeTrashed?: boolean;
  onlyTrashed?: boolean;
  /** Optional per-query batch override; defaults to the service batch size (40). */
  batchSize?: number;
  limit?: number;
}

export interface SearchResultItem {
  noteId: string;
  notebookId: string;
  title: string;
  titleHighlighted: string;
  snippet: string;
  highlightedSnippet: string;
  tags: string[];
  matchedFields: SearchMatchedField[];
  score: number;
  updatedAt: number;
  isPinned: boolean;
  isTrashed: boolean;
  wordCount: number;
}

export interface SearchResponse {
  queryId: number;
  query: string;
  results: SearchResultItem[];
  total: number;
  scanned: number;
  cancelled: boolean;
}

export type SearchYield = () => Promise<void>;

export interface SearchServiceOptions {
  batchSize?: number;
  yieldFn?: SearchYield;
}

export const DEFAULT_SEARCH_BATCH_SIZE = 40;

export function escapeHtml(input: string): string {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Splits a query on whitespace; repeated terms (case-insensitive) are dropped. */
export function parseSearchTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of String(query ?? '').trim().split(/\s+/)) {
    const term = raw.trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
  }
  return terms.sort((a, b) => b.length - a.length);
}

function termsOf(queryOrTerms: string | string[]): string[] {
  return Array.isArray(queryOrTerms) ? parseSearchTerms(queryOrTerms.join(' ')) : parseSearchTerms(queryOrTerms);
}

/**
 * Returns an HTML string with every query term wrapped in <mark>. All original
 * text (including HTML/script characters) is escaped before markup is added.
 */
export function highlightMatches(text: string, queryOrTerms: string | string[]): string {
  const terms = termsOf(queryOrTerms);
  if (terms.length === 0 || !text) return escapeHtml(text);
  const regex = new RegExp(terms.map(escapeRegExp).join('|'), 'gi');
  let output = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    output += escapeHtml(text.slice(last, match.index));
    output += '<mark>' + escapeHtml(match[0]) + '</mark>';
    last = match.index + match[0].length;
  }
  output += escapeHtml(text.slice(last));
  return output;
}

export const highlightSearchMatches = highlightMatches;

/** Builds a readable plain snippet centred on the first matching term. */
export function buildSearchSnippet(plainText: string, queryOrTerms: string | string[], maxLength = 140, context = 48): string {
  const text = String(plainText ?? '').replace(/\s+/g, ' ').trim();
  const terms = termsOf(queryOrTerms).map((term) => term.toLowerCase());
  if (!text) return '';
  let hit = -1;
  if (terms.length > 0) {
    const lower = text.toLowerCase();
    for (const term of terms) {
      const index = lower.indexOf(term);
      if (index >= 0 && (hit < 0 || index < hit)) hit = index;
    }
  }
  let start = hit < 0 ? 0 : Math.max(0, hit - context);
  let end = Math.min(text.length, start + maxLength);
  if (end - start < maxLength && end === text.length) start = Math.max(0, end - maxLength);
  if (end <= start) {
    end = Math.min(text.length, maxLength);
    start = 0;
  }
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

export const defaultSearchYield: SearchYield = async () => {
  const idle = (globalThis as unknown as {
    requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
  }).requestIdleCallback;
  if (typeof idle === 'function') {
    await new Promise<void>((resolve) => {
      idle(() => resolve(), { timeout: 50 });
    });
    return;
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
};

function cancelledResponse(queryId: number, query: string, scanned: number): SearchResponse {
  return { queryId, query, results: [], total: 0, scanned, cancelled: true };
}

function neutralTitle(note: NoteMeta): string {
  return note.title || '未命名文稿';
}

/**
 * Offline batched search over committed note content. A new search aborts the
 * previous one; stale batches check both an internal AbortController and the
 * monotonic query id before producing results.
 */
export class SearchService {
  private readonly adapter: StorageAdapter;
  private readonly batchSize: number;
  private readonly yieldFn: SearchYield;
  private querySeq = 0;
  private active: { id: number; controller: AbortController } | null = null;

  constructor(adapter: StorageAdapter, options: SearchServiceOptions = {}) {
    this.adapter = adapter;
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_SEARCH_BATCH_SIZE);
    this.yieldFn = options.yieldFn ?? defaultSearchYield;
  }

  getCurrentQueryId(): number | null {
    return this.active ? this.active.id : null;
  }

  cancel(): void {
    if (this.active) this.active.controller.abort();
  }

  cancelActiveQuery(): void {
    this.cancel();
  }

  async search(query: string | SearchQuery, externalSignal?: AbortSignal): Promise<SearchResponse> {
    const input: SearchQuery = typeof query === 'string' ? { text: query } : query;
    const text = String(input.text ?? '');
    const terms = parseSearchTerms(text);
    const lowerTerms = terms.map((term) => term.toLowerCase());
    const filterTag = input.tag ? normalizeTagName(input.tag) : '';
    const id = ++this.querySeq;
    if (this.active) this.active.controller.abort();
    const controller = new AbortController();
    this.active = { id, controller };
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const isCancelled = () => controller.signal.aborted || this.active === null || this.active.id !== id;
    let scanned = 0;
    try {
      if (isCancelled()) return cancelledResponse(id, text, scanned);
      const filter: { notebookId?: string; includeTrashed?: boolean; onlyTrashed?: boolean } = {};
      if (input.notebookId) filter.notebookId = input.notebookId;
      filter.includeTrashed = input.includeTrashed ?? false;
      if (input.onlyTrashed) filter.onlyTrashed = true;
      const notes = await this.adapter.listNotes(filter);
      if (isCancelled()) return cancelledResponse(id, text, scanned);
      const batchSize = Math.max(1, input.batchSize ?? this.batchSize);
      const collected: SearchResultItem[] = [];
      for (let start = 0; start < notes.length; start += batchSize) {
        if (isCancelled()) return cancelledResponse(id, text, scanned);
        const batch = notes.slice(start, start + batchSize);
        const contents = await Promise.all(
          batch.map(async (note) => {
            try {
              return await this.adapter.readNoteContent(note.id);
            } catch {
              return null;
            }
          }),
        );
        if (isCancelled()) return cancelledResponse(id, text, scanned);
        for (let index = 0; index < batch.length; index++) {
          const note = batch[index];
          const content = contents[index];
          scanned += 1;
          if (content === null) continue;
          const metrics = parseNoteMetrics(content, neutralTitle(note));
          const tags = collectTagRecords(note.id, content).map((record) => record.tag);
          if (filterTag && !tags.includes(filterTag)) continue;
          const title = metrics.title || neutralTitle(note);
          if (lowerTerms.length > 0) {
            const haystackTitle = title.toLowerCase();
            const haystackTags = tags.join(' ').toLowerCase();
            const haystackBody = metrics.plainText.toLowerCase();
            let allMatched = true;
            for (const term of lowerTerms) {
              if (!haystackTitle.includes(term) && !haystackTags.includes(term) && !haystackBody.includes(term)) {
                allMatched = false;
                break;
              }
            }
            if (!allMatched) continue;
          }
          const matchedFields: SearchMatchedField[] = [];
          let score = 0;
          if (lowerTerms.length > 0) {
            const haystackTitle = title.toLowerCase();
            const haystackTags = tags.join(' ').toLowerCase();
            const haystackBody = metrics.plainText.toLowerCase();
            let titleMatched = false;
            let tagMatched = false;
            let bodyMatched = false;
            for (const term of lowerTerms) {
              if (haystackTitle.includes(term)) {
                titleMatched = true;
                score += 10;
              }
              if (haystackTags.includes(term)) {
                tagMatched = true;
                score += 6;
              }
              if (haystackBody.includes(term)) {
                bodyMatched = true;
                score += 2;
              }
            }
            if (titleMatched) matchedFields.push('title');
            if (bodyMatched) matchedFields.push('body');
            if (tagMatched) matchedFields.push('tags');
          }
          const snippet = buildSearchSnippet(metrics.plainText || title, terms);
          collected.push({
            noteId: note.id,
            notebookId: note.notebookId,
            title,
            titleHighlighted: highlightMatches(title, terms),
            snippet,
            highlightedSnippet: highlightMatches(snippet, terms),
            tags,
            matchedFields,
            score,
            updatedAt: note.updatedAt,
            isPinned: note.isPinned,
            isTrashed: note.isTrashed,
            wordCount: metrics.wordCount,
          });
        }
        await this.yieldFn();
        if (isCancelled()) return cancelledResponse(id, text, scanned);
      }
      collected.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        return a.title.localeCompare(b.title, 'zh-Hans-CN');
      });
      const results = typeof input.limit === 'number' && input.limit >= 0 ? collected.slice(0, input.limit) : collected;
      return { queryId: id, query: text, results, total: collected.length, scanned, cancelled: false };
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (this.active && this.active.id === id) this.active = null;
    }
  }
}

export function createSearchService(adapter: StorageAdapter, options: SearchServiceOptions = {}): SearchService {
  return new SearchService(adapter, options);
}

export async function searchNotes(
  adapter: StorageAdapter,
  query: string | SearchQuery,
  externalSignal?: AbortSignal,
  options: SearchServiceOptions = {},
): Promise<SearchResponse> {
  return new SearchService(adapter, options).search(query, externalSignal);
}
