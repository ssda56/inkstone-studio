import { describe, expect, it } from 'vitest';
import {
  computeTextStats,
  countWords,
  estimateReadingMinutes,
  extractExcerpt,
  extractHeadings,
  extractTitle,
  formatReadingMinutes,
  formatWordCount,
  getNoteMetrics,
  toPlainText,
} from '@/core/metrics';

describe('Chinese-aware metrics and outline', () => {
  it('counts CJK characters plus Latin/number words and rounds reading time upwards', () => {
    const stats = computeTextStats('你好，world 2026! 写作。');
    expect(stats.cjkCharacters).toBe(4);
    expect(stats.latinWords).toBe(2);
    expect(stats.wordCount).toBe(6);
    expect(stats.readingMinutes).toBe(1);
    expect(countWords('')).toBe(0);
    expect(computeTextStats('，。！？ ——').wordCount).toBe(0);
    expect(computeTextStats('，。！？').readingMinutes).toBe(0);
    expect(estimateReadingMinutes(0)).toBe(0);
    expect(estimateReadingMinutes(400)).toBe(1);
    expect(estimateReadingMinutes(401)).toBe(2);
    expect(computeTextStats('字'.repeat(801)).readingMinutes).toBe(3);
  });

  it('strips frontmatter, fenced code and markdown syntax for searchable plain text', () => {
    const md = [
      '---',
      'title: 元数据不应计数',
      'tags: [alpha]',
      '---',
      '',
      '# 青花手记',
      '',
      '正文有 **加粗**、`inline`、[链接文字](本地路径) 与 ![图注](assets/a.png)。',
      '',
      '\u0060\u0060\u0060ts',
      'const secret = "代码不进入正文统计";',
      '\u0060\u0060\u0060',
      '',
      '- [x] 已完成任务',
      '> 引用一句',
    ].join('\n');
    const plain = toPlainText(md);
    expect(plain).not.toContain('元数据');
    expect(plain).not.toContain('secret');
    expect(plain).not.toContain('**');
    expect(plain).toContain('青花手记');
    expect(plain).toContain('加粗');
    expect(plain).toContain('inline');
    expect(plain).toContain('链接文字');
    expect(plain).toContain('图注');
    expect(plain).toContain('已完成任务');
    expect(plain).toContain('引用一句');
  });

  it('extracts title, excerpt and stats from the same note content', () => {
    const md = '---\ntags: [写作]\n---\n# 清晨的稿纸\n\n' + '字'.repeat(170);
    const metrics = getNoteMetrics(md);
    expect(metrics.title).toBe('清晨的稿纸');
    expect(metrics.excerpt).toHaveLength(160);
    expect(metrics.excerpt.startsWith('清晨的稿纸')).toBe(true);
    expect(metrics.plainText).toBe('清晨的稿纸 ' + '字'.repeat(170));
    expect(metrics.wordCount).toBe(175);
    expect(metrics.readingMinutes).toBe(1);
    expect(extractExcerpt(md, 4)).toBe('清晨的稿');
    expect(extractTitle('普通开头的一行\n\n## 小节')).toBe('普通开头的一行');
    expect(extractTitle('', '回退标题')).toBe('回退标题');
  });

  it('extracts an ordered outline outside code fences with full-document lines and offsets', () => {
    const md = [
      '---',
      'title: 大纲',
      '---',
      '# 第一章',
      '',
      '正文',
      '## 小节 A',
      '\u0060\u0060\u0060md',
      '# 代码里的标题不算',
      '## 也不算',
      '\u0060\u0060\u0060',
      '### 小节 B ###',
      '#### **强调** 标题',
    ].join('\n');
    const headings = extractHeadings(md);
    expect(headings.map((heading) => [heading.level, heading.text, heading.line])).toEqual([
      [1, '第一章', 4],
      [2, '小节 A', 7],
      [3, '小节 B', 12],
      [4, '强调 标题', 13],
    ]);
    for (const heading of headings) {
      const line = md.slice(heading.from, heading.to);
      expect(line.startsWith('#')).toBe(true);
      expect(line).toContain(heading.text.slice(0, 2));
    }
    expect(new Set(headings.map((heading) => heading.id)).size).toBe(4);
  });

  it('formats reading time and word counts for Chinese UI labels', () => {
    expect(formatReadingMinutes(0)).toBe('< 1 分钟');
    expect(formatReadingMinutes(12)).toBe('12 分钟');
    expect(formatReadingMinutes(60)).toBe('1 小时');
    expect(formatReadingMinutes(135)).toBe('2 小时 15 分钟');
    expect(formatWordCount(0)).toBe('0 字');
    expect(formatWordCount(999)).toBe('999 字');
    expect(formatWordCount(1200)).toBe('1.2k 字');
    expect(formatWordCount(10000)).toBe('1 万字');
  });
});
