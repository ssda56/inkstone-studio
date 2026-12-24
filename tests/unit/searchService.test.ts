import { describe, expect, it, vi } from 'vitest';
import type { NoteMeta, NoteQueryFilter, StorageAdapter } from '@/platform/types';
import {
  SearchService,
  buildSearchSnippet,
  escapeHtml,
  highlightMatches,
  parseSearchTerms,
  searchNotes,
} from '@/core/searchService';

interface FakeNote {
  id: string;
  notebookId: string;
  title: string;
  content: string;
  updatedAt: number;
  isPinned?: boolean;
  isTrashed?: boolean;
}

function makeAdapter(notes: FakeNote[]) {
  const reads: string[] = [];
  const listNotes = vi.fn(async (filter?: NoteQueryFilter): Promise<NoteMeta[]> => {
    return notes
      .filter((note) => {
        if (filter?.onlyTrashed) return Boolean(note.isTrashed);
        if (filter?.notebookId && note.notebookId !== filter.notebookId) return false;
        if (!filter?.includeTrashed && note.isTrashed) return false;
        return true;
      })
      .map((note) => ({
        id: note.id,
        notebookId: note.notebookId,
        title: note.title,
        excerpt: '',
        filePath: 'notebooks/inbox/' + note.id + '.md',
        contentHash: '',
        committedRevision: 0,
        plainText: '',
        wordCount: 0,
        readingMinutes: 0,
        isPinned: note.isPinned ?? false,
        isTrashed: note.isTrashed ?? false,
        createdAt: 1,
        updatedAt: note.updatedAt,
      }));
  });
  const readNoteContent = vi.fn(async (noteId: string): Promise<string> => {
    reads.push(noteId);
    const note = notes.find((item) => item.id === noteId);
    if (!note) throw new Error('missing');
    return note.content;
  });
  const adapter = { listNotes, readNoteContent } as unknown as StorageAdapter;
  return { adapter, listNotes, readNoteContent, reads };
}

function makeMany(count: number): FakeNote[] {
  return Array.from({ length: count }, (_, index) => ({
    id: 'note-' + String(index).padStart(3, '0'),
    notebookId: index % 2 === 0 ? 'inbox' : 'work',
    title: '批量文稿 ' + index,
    content: '# 批量文稿 ' + index + '\n\n这是第 ' + index + ' 篇用于分批检索的正文，关键词 青花。',
    updatedAt: index,
  }));
}

describe('search highlighting and escaping', () => {
  it('escapes HTML before adding <mark> and escapes regex metacharacters', () => {
    expect(escapeHtml('<img src=x onerror=1> & "q"')).toBe('&lt;img src=x onerror=1&gt; &amp; &quot;q&quot;');
    expect(highlightMatches('<img src=x onerror=1> 写作', '写作')).toBe('&lt;img src=x onerror=1&gt; <mark>写作</mark>');
    expect(highlightMatches('a < b and a+b', 'a+b')).toBe('a &lt; b and <mark>a+b</mark>');
    expect(highlightMatches('使用 C++ (离线) 写作', 'c++ (离线)')).toBe(
      '使用 <mark>C++</mark> <mark>(离线)</mark> 写作',
    );
    expect(highlightMatches('<script>alert(1)</script>', 'script')).toBe(
      '&lt;<mark>script</mark>&gt;alert(1)&lt;/<mark>script</mark>&gt;',
    );
    expect(highlightMatches('no match <b>', 'xyz')).toBe('no match &lt;b&gt;');
    expect(parseSearchTerms('  写作   SEL  写作 ')).toEqual(['SEL', '写作']);
  });

  it('builds a snippet centred on the first hit with ellipses', () => {
    const text = '开头 '.repeat(30) + '在这里出现 青花 关键词 ' + '结尾 '.repeat(30);
    const snippet = buildSearchSnippet(text, '青花', 40, 8);
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).toContain('青花');
    expect(snippet.length).toBeLessThanOrEqual(42);
    expect(buildSearchSnippet('短文本 青花', '青花')).toBe('短文本 青花');
    expect(buildSearchSnippet('', '青花')).toBe('');
  });
});

describe('SearchService batched offline search', () => {
  it('searches title, body, YAML/inline tags and notebook filters', async () => {
    const notes: FakeNote[] = [
      {
        id: 'a', notebookId: 'inbox', title: '青花手记', updatedAt: 10, isPinned: true,
        content: '---\ntags: [写作, 青花]\n---\n# 青花手记\n\n清晨的稿纸，写作让心安静。 #灵感',
      },
      {
        id: 'b', notebookId: 'work', title: '项目记录', updatedAt: 20,
        content: '# 项目记录\n\n会议纪要与待办清单。 #工作',
      },
      {
        id: 'c', notebookId: 'inbox', title: '夜读', updatedAt: 30, isTrashed: true,
        content: '---\ntags: [墨玉]\n---\n# 夜读\n\n被删除的写作草稿。',
      },
    ];
    const { adapter } = makeAdapter(notes);
    const service = new SearchService(adapter, { batchSize: 40, yieldFn: async () => undefined });

    const byTitleAndBody = await service.search('写作');
    expect(byTitleAndBody.cancelled).toBe(false);
    expect(byTitleAndBody.results.map((item) => item.noteId)).toEqual(['a']);
    expect(byTitleAndBody.results[0].matchedFields).toEqual(expect.arrayContaining(['body', 'tags']));
    expect(byTitleAndBody.results[0].highlightedSnippet).toContain('<mark>写作</mark>');
    expect(byTitleAndBody.queryId).toBe(1);

    const byYamlTag = await service.search({ text: '墨玉', includeTrashed: true });
    expect(byYamlTag.results.map((item) => item.noteId)).toEqual(['c']);
    expect(byYamlTag.results[0].matchedFields).toContain('tags');

    const byTagFilter = await service.search({ text: '', tag: '#青花' });
    expect(byTagFilter.results.map((item) => item.noteId)).toEqual(['a']);

    const notebookOnly = await service.search({ text: '', notebookId: 'work' });
    expect(notebookOnly.results.map((item) => item.noteId)).toEqual(['b']);

    const allActive = await service.search({ text: '', limit: 1 });
    expect(allActive.total).toBe(2);
    expect(allActive.results).toHaveLength(1);
    expect(allActive.results[0].noteId).toBe('a');
    expect(allActive.queryId).toBe(5);
  });

  it('escapes raw HTML in returned highlighted snippets', async () => {
    const { adapter } = makeAdapter([
      { id: 'x', notebookId: 'inbox', title: '符号 <b>测试</b>', updatedAt: 1, content: '# 符号 <b>测试</b>\n\n比较 1 < 2 与 写作。' },
    ]);
    const service = new SearchService(adapter, { yieldFn: async () => undefined });
    const response = await service.search('写作');
    expect(response.results).toHaveLength(1);
    const item = response.results[0];
    expect(item.title).toBe('符号 <b>测试</b>');
    expect(item.highlightedSnippet).toContain('&lt;');
    expect(item.highlightedSnippet).toContain('<mark>写作</mark>');
    expect(item.highlightedSnippet).not.toContain('<b>');
  });

  it('scans in batches of 40 and yields to the main thread between batches', async () => {
    const notes = makeMany(95);
    const { adapter, reads } = makeAdapter(notes);
    let yields = 0;
    const service = new SearchService(adapter, {
      yieldFn: async () => {
        yields += 1;
      },
    });
    const response = await service.search('青花');
    expect(response.cancelled).toBe(false);
    expect(response.total).toBe(95);
    expect(response.scanned).toBe(95);
    expect(reads).toHaveLength(95);
    expect(yields).toBe(3);
    // 40 + 40 + 15
  });

  it('honours AbortSignal and stops before processing later batches', async () => {
    const { adapter, reads } = makeAdapter(makeMany(95));
    const controller = new AbortController();
    const service = new SearchService(adapter, {
      yieldFn: async () => {
        controller.abort();
      },
    });
    const response = await service.search('青花', controller.signal);
    expect(response.cancelled).toBe(true);
    expect(response.results).toEqual([]);
    expect(response.scanned).toBe(40);
    expect(reads).toHaveLength(40);
  });

  it('a new query immediately cancels the stale in-flight query', async () => {
    const { adapter } = makeAdapter([
      ...makeMany(95),
      { id: 'beta', notebookId: 'inbox', title: '新查询目标 Beta', updatedAt: 100, content: '# 新查询目标 Beta\n\n包含 beta 关键字。' },
    ]);
    let second: Promise<unknown> | null = null;
    let calls = 0;
    const service = new SearchService(adapter, {
      yieldFn: async () => {
        calls += 1;
        if (calls === 1) second = service.search('beta');
      },
    });
    const first = await service.search('青花');
    expect(first.cancelled).toBe(true);
    expect(first.results).toEqual([]);
    expect(first.scanned).toBe(40);
    const secondResponse = await (second as unknown as Promise<Awaited<ReturnType<SearchService['search']>>>);
    expect(secondResponse.cancelled).toBe(false);
    expect(secondResponse.results.map((item) => item.noteId)).toEqual(['beta']);
    expect(service.getCurrentQueryId()).toBeNull();
  });

  it('returns cancelled without reading notes when the signal is already aborted', async () => {
    const { adapter, reads } = makeAdapter(makeMany(10));
    const controller = new AbortController();
    controller.abort();
    const response = await searchNotes(adapter, '青花', controller.signal);
    expect(response.cancelled).toBe(true);
    expect(reads).toHaveLength(0);
  });
});
