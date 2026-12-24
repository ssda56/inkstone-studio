import { describe, expect, it } from 'vitest';
import {
  addYamlTag,
  collectTagRecords,
  extractInlineTags,
  findInlineTagOccurrences,
  getYamlTags,
  locateInlineTag,
  parseFrontmatter,
  removeInlineTagAt,
  removeInlineTagOccurrence,
  removeYamlTag,
  setYamlTags,
} from '@/core/frontmatter';

describe('frontmatter lossless YAML + tag sources', () => {
  it('parses block and flow tags plus comments without losing the body', () => {
    const md = [
      '---',
      '# 顶部注释',
      'title: 清晨手记',
      'tags: # 标签说明',
      '  - 写作 # 保留行内注释',
      '  - "离线 写作"',
      'mood: 清朗',
      '---',
      '',
      '# 清晨手记',
      '',
      '正文。',
    ].join('\n');
    const parsed = parseFrontmatter(md);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.tags).toEqual(['写作', '离线-写作']);
    expect(parsed.data.title).toBe('清晨手记');
    expect(parsed.body).toBe('\n# 清晨手记\n\n正文。');
    expect(md.slice(parsed.bodyOffset)).toBe(parsed.body);
    expect(parsed.raw).toContain('title: 清晨手记');

    const flow = parseFrontmatter('---\ntags: [Alpha, "beta", alpha] # c\n---\n正文');
    expect(flow.tags).toEqual(['alpha', 'beta']);
    const none = parseFrontmatter('没有 frontmatter 的正文');
    expect(none.hasFrontmatter).toBe(false);
    expect(none.body).toBe('没有 frontmatter 的正文');
  });

  it('keeps every other YAML field and comment byte-for-byte while editing tags', () => {
    const md = [
      '---',
      '# 顶部注释：保留',
      'title: 清晨手记 # 标题注释',
      'tags: # 标签头注释',
      '  - 写作 # 写作注释',
      '  # 独立注释',
      '  - 灵感',
      'mood: 清朗',
      'created: 2026-01-01',
      '---',
      '',
      '# 清晨手记',
      '',
      '正文 #写作',
    ].join('\n');
    const removed = removeYamlTag(md, '灵感');
    expect(getYamlTags(removed)).toEqual(['写作']);
    expect(removed).toContain('title: 清晨手记 # 标题注释');
    expect(removed).toContain('  - 写作 # 写作注释');
    expect(removed).toContain('  # 独立注释');
    expect(removed).toContain('tags: # 标签头注释');
    expect(removed).toContain('mood: 清朗\ncreated: 2026-01-01');
    expect(removed).toContain('\n# 清晨手记\n\n正文 #写作');
    expect(removed).not.toContain('- 灵感');

    const added = addYamlTag(removed, '离线');
    expect(getYamlTags(added)).toEqual(['写作', '离线']);
    expect(added).toContain('  - 离线\nmood: 清朗');
    expect(added).toContain('# 顶部注释：保留');
    expect(added).toContain('title: 清晨手记 # 标题注释');

    // Flow sequence keeps its header comment, rewrites only the tags line.
    const flow = '---\ntags: [a, b] # keep me\nother: true # untouched\n---\n正文';
    const flowNext = setYamlTags(flow, ['a', 'b', '离线']);
    expect(flowNext).toBe('---\ntags: [a, b, 离线] # keep me\nother: true # untouched\n---\n正文');
    expect(removeYamlTag(flow, 'missing')).toBe(flow);
  });

  it('creates frontmatter only when needed, preserves CRLF and supports missing tags field', () => {
    expect(setYamlTags('# 纯正文', [])).toBe('# 纯正文');
    expect(setYamlTags('# 纯正文', ['灵感'])).toBe('---\ntags:\n  - 灵感\n---\n# 纯正文');
    const withFields = '---\r\ntitle: 保留\r\n# 注释\r\n---\r\n正文';
    const added = setYamlTags(withFields, ['写作', '离线']);
    expect(added).toBe('---\r\ntitle: 保留\r\n# 注释\r\ntags:\r\n  - 写作\r\n  - 离线\r\n---\r\n正文');
    expect(getYamlTags(added)).toEqual(['写作', '离线']);
    expect(parseFrontmatter(added).body).toBe('正文');
  });

  it('locates inline tags with exact offsets and skips YAML, fenced code and inline code', () => {
    const md = [
      '---',
      'tags: [yaml-only]',
      '---',
      '# 标题',
      '',
      '正文 #写作 与 #灵感，还有 #123 与 #标签A。',
      '\u0060代码 #not-inline\u0060 与正常 #after-code',
      '\u0060\u0060\u0060md',
      '#fenced-not-tag',
      '\u0060\u0060\u0060',
      '结尾 #Last',
    ].join('\n');
    const occurrences = findInlineTagOccurrences(md);
    expect(extractInlineTags(md)).toEqual(['写作', '灵感', '标签a', 'after-code', 'last']);
    expect(occurrences.map((item) => item.raw)).toEqual(['#写作', '#灵感', '#标签A', '#after-code', '#Last']);
    for (const occurrence of occurrences) {
      expect(md.slice(occurrence.from, occurrence.to)).toBe(occurrence.raw);
      expect(occurrence.start).toBe(occurrence.from);
      expect(occurrence.end).toBe(occurrence.to);
    }
    const writing = occurrences[0];
    expect(writing.line).toBe(6);
    expect(writing.column).toBe(md.split('\n')[5].indexOf('#写作') + 1);
  });

  it('removes only a confirmed inline occurrence and rejects stale offsets', () => {
    const md = '# 标题\n\n第一句 #写作，第二句同样 #写作 结束';
    const occurrences = findInlineTagOccurrences(md);
    expect(occurrences).toHaveLength(2);
    const once = removeInlineTagAt(md, occurrences[0]);
    expect(once).toBe('# 标题\n\n第一句，第二句同样 #写作 结束');
    const secondOnEdited = locateInlineTag(once, '写作');
    expect(secondOnEdited).toHaveLength(1);
    expect(removeInlineTagOccurrence(once, secondOnEdited[0])).toBe('# 标题\n\n第一句，第二句同样 结束');
    expect(() => removeInlineTagAt(once, occurrences[0])).toThrow(/stale/i);
  });

  it('derives yaml, inline and both tag sources for note_tags rows', () => {
    const md = '---\ntags: [写作, 青花]\n---\n# 标题\n\n#写作 与 #离线';
    const rows = collectTagRecords('note-1', md);
    expect(rows).toEqual([
      { id: 'note-1::写作', noteId: 'note-1', tag: '写作', source: 'both' },
      { id: 'note-1::青花', noteId: 'note-1', tag: '青花', source: 'yaml' },
      { id: 'note-1::离线', noteId: 'note-1', tag: '离线', source: 'inline' },
    ]);
  });
});
