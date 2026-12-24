import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const secret = '云深不知处甲乙';
const clip = '剪贴板私密丙丁';
const body = ['# 山居', '', `${secret} #山水`, '', '$x^2$', '', '```mermaid', 'graph TD', 'A-->B', '```'].join('\n');

async function fits(page: Page) {
  expect(page.viewportSize()).toEqual({ width: 390, height: 844 });
  const widths = await page.evaluate(() => ({
    html: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(widths.html).toBeLessThanOrEqual(390);
  expect(widths.body).toBeLessThanOrEqual(390);
}

let externalRequests: string[] = [];
function collectExternalRequests(page: Page) {
  externalRequests = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('ws://') || url.startsWith('wss://')) {
      const host = new URL(url).hostname;
      if (host !== '127.0.0.1' && host !== 'localhost') externalRequests.push(url);
    } else if (!/^(data:|blob:|about:|devtools:|chrome-extension:)/.test(url)) {
      externalRequests.push(url);
    }
  });
}

async function compose(page: Page) {
  await page.getByTestId('new-note-fab').tap();
  const editor = page.locator('.cm-content');
  await editor.tap();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText(body);
  await expect(editor).toContainText(secret);
  await page.getByTestId('save-status').tap();
  await expect(page.getByTestId('save-status')).toContainText('已保存');
  await fits(page);
  return editor;
}

async function sheet(page: Page, name: string) {
  await page.getByTestId('open-more-sheet').tap();
  await page.getByTestId(`open-${name}-sheet`).tap();
  await fits(page);
}

test.beforeEach(async ({ page }) => {
  collectExternalRequests(page);
  await page.goto('/');
  await expect(page.getByTestId('library-screen')).toBeVisible();
  await expect(page.getByRole('heading', { name: '欢迎来到砚台' })).toBeVisible();
  await expect(page.getByTestId('note-card')).toHaveCount(3);
  await fits(page);
});

test.afterEach(() => {
  expect(externalRequests, '页面运行期间不得发起任何外部网络请求').toEqual([]);
});

test('主题、笔记本、双源标签与持久化搜索', async ({ page }) => {
  const id = (name: string) => page.getByTestId(name);
  await id('theme-toggle').tap();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'jade');
  await id('notebook-create-button').tap();
  await id('notebook-name-input').fill('游记');
  await id('notebook-save-button').tap();
  await expect(id('notebook-chip').filter({ hasText: '游记' })).toContainText('游记');
  await id('notebook-chip').filter({ hasText: '游记' }).tap();
  await compose(page);
  await sheet(page, 'tags');
  await expect(id('tag-source-badge')).toHaveText('正文 #标签');
  await id('tag-input').fill('山水');
  await id('tag-add-button').tap();
  await expect(id('tag-source-badge')).toHaveText('双来源');
  await id('close-sheet').tap();
  await id('back-to-library').tap();
  await expect(id('note-card')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'jade');
  await id('notebook-chip').filter({ hasText: '游记' }).tap();
  await id('tag-chip').filter({ hasText: '山水' }).tap();
  await id('library-search-input').fill('不匹配的词');
  await expect(id('empty-state')).toBeVisible();
  await id('library-search-input').fill(secret);
  await expect(id('search-results').getByTestId('note-card')).toHaveCount(1);
  await id('open-note-button').tap();
  await expect(page.locator('.cm-content')).toContainText(secret);
});

test('中文替换、历史预览与公式流程图阅读', async ({ page }) => {
  const id = (name: string) => page.getByTestId(name);
  await compose(page);
  await sheet(page, 'find');
  await id('find-input').fill(secret);
  await id('replace-input').fill('松下问童子');
  await id('replace-all').tap();
  await expect(id('find-notice')).toContainText('已全部替换 1 处');
  await id('close-sheet').tap();
  await sheet(page, 'history');
  await id('manual-snapshot-button').tap();
  await page.locator('[data-reason=manual]').getByTestId('snapshot-preview-button').tap();
  await id('snapshot-raw').locator('summary').tap();
  await expect(id('snapshot-raw').locator('pre')).toContainText('松下问童子');
  await id('close-sheet').tap();
  await id('toggle-reading-mode').tap();
  const article = id('reading-view');
  await expect(article).toContainText('松下问童子');
  await expect(article.locator('.katex')).toBeVisible();
  await expect(article.locator('svg .node')).toHaveCount(2);
  await fits(page);
  await id('toggle-reading-mode').tap();
  await expect(page.locator('.cm-content')).toContainText('松下问童子');
});

test('五格式下载、整库恢复副本与日志脱敏', async ({ page, context }) => {
  const id = (name: string) => page.getByTestId(name);
  const editor = await compose(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(text => navigator.clipboard.writeText(text), clip);
  await editor.tap();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+v');
  await expect(editor).toContainText(clip);
  await sheet(page, 'export');
  let archive = '';
  for (const ext of ['md', 'html', 'docx', 'png', 'zip']) {
    const pending = page.waitForEvent('download');
    await id(`export-${ext === 'md' ? 'markdown' : ext}`).tap();
    const download = await pending;
    expect(download.suggestedFilename().endsWith(`.${ext}`)).toBe(true);
    await expect(id('export-result')).toContainText('已生成');
    const path = await download.path();
    const bytes = await readFile(path);
    if (ext === 'md' || ext === 'html') expect(bytes.toString()).toContain(secret);
    if (ext === 'html') expect(bytes.toString()).toContain('Content-Security-Policy');
    if (ext === 'png') expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    if (ext === 'docx' || ext === 'zip') expect(bytes.subarray(0, 2).toString()).toBe('PK');
    if (ext === 'zip') archive = path;
  }
  await id('close-sheet').tap();
  await id('back-to-library').tap();
  await id('open-settings-button').tap();
  await fits(page);
  const chooser = page.waitForEvent('filechooser');
  await id('backup-import-button').tap();
  await (await chooser).setFiles({ name: 'backup.zip', mimeType: 'application/zip', buffer: await readFile(archive) });
  await expect(id('backup-result')).toContainText('4 篇重名文稿已保留副本');
  await id('refresh-logs-button').tap();
  await expect(id('diagnostic-log-row').first()).toBeVisible();
  await expect(id('diagnostic-log-list')).not.toContainText(secret);
  await expect(id('diagnostic-log-list')).not.toContainText(clip);
  await id('settings-back').tap();
  await expect(id('note-card')).toHaveCount(8);
});
