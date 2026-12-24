import { expect, test, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const DB_NAME = 'inkstone_mobile_vault';

declare global {
  interface Window {
    __inkstoneTestBack?: () => boolean;
  }
}

async function fits(page: Page) {
  expect(page.viewportSize()).toEqual({ width: 390, height: 844 });
  const widths = await page.evaluate(() => ({
    html: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(widths.html).toBeLessThanOrEqual(390);
  expect(widths.body).toBeLessThanOrEqual(390);
}

function watchExternalRequests(page: Page) {
  const external: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (/^(https?|wss?):/.test(url)) {
      const host = new URL(url).hostname;
      if (host !== '127.0.0.1' && host !== 'localhost') external.push(url);
    } else if (!/^(data:|blob:|about:|devtools:|chrome-extension:)/.test(url)) {
      external.push(url);
    }
  });
  return external;
}

async function bootLibrary(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('library-screen')).toBeVisible();
  await expect(page.getByTestId('note-card')).toHaveCount(3);
  await fits(page);
}

/**
 * Browser-only seam for the native back bridge. In non-native Chromium,
 * nativeBridge.onBackButton is a no-op, so we wrap only that bridge method to
 * expose the real App back handler (createAppBackHandler -> buildBackButtonLayers).
 * Every priority/overlay/stack decision under test is real application code.
 */
async function installBackBridgeProbe(page: Page) {
  await page.route('**/src/platform/native.ts*', async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const needle = '  onBackButton(cb) {';
    expect(body).toContain(needle);
    const wrapped = body.replace(
      needle,
      '  onBackButton(cb) {\n    if (typeof window !== "undefined") window.__inkstoneTestBack = cb;',
    );
    await route.fulfill({ response, body: wrapped });
  });
}

async function pressBack(page: Page): Promise<boolean> {
  // Respect the 450ms debounce window inside createBackButtonHandler.
  await page.waitForTimeout(520);
  return page.evaluate(() => {
    const back = window.__inkstoneTestBack;
    if (!back) throw new Error('back bridge probe was not installed');
    return back();
  });
}

async function openConflictDialogFromStore(page: Page) {
  await page.evaluate(async () => {
    const url = '/src/store/editorStore.ts';
    const mod = await import(/* @vite-ignore */ url);
    mod.useEditorStore.getState().openConflictDialog();
  });
}

async function setDialogBusy(page: Page, busy: boolean) {
  await page.evaluate(async (value) => {
    const url = '/src/store/uiStore.ts';
    const mod = await import(/* @vite-ignore */ url);
    mod.useUiStore.getState().setDialogBusy(value);
  }, busy);
}

test('正文存储被移除后打开显示只读错误而非空白可编辑稿，返回不落盘覆盖', async ({ page }) => {
  const external = watchExternalRequests(page);
  await bootLibrary(page);
  const id = (name: string) => page.getByTestId(name);

  // 1) Create and durably save a real manuscript so metadata + contentHash exist.
  await id('new-note-fab').tap();
  const editor = page.locator('.cm-content');
  await editor.tap();
  const original = '# 不可丢失的原稿\n\n山海有信，笔墨为凭。 #珍藏\n';
  await page.keyboard.insertText(original);
  await id('save-status').tap();
  await expect(id('save-status')).toContainText('已保存');
  await id('back-to-library').tap();
  await expect(id('library-screen')).toBeVisible();

  const target = page.getByTestId('note-card').filter({ hasText: '不可丢失的原稿' });
  await expect(target).toHaveCount(1);
  const noteId = await target.getAttribute('data-note-id');
  if (!noteId) throw new Error('expected note-card to expose data-note-id');

  // 2) Remove ONLY the body record from IndexedDB while keeping note metadata intact.
  await page.evaluate(async ({ dbName, id: targetId }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('note_contents', 'readwrite');
      tx.objectStore('note_contents').delete(targetId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const remainingNotes = await new Promise<number>((resolve, reject) => {
      const req = db.transaction('notes', 'readonly').objectStore('notes').count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (remainingNotes < 4) throw new Error('note metadata was unexpectedly removed');
  }, { dbName: DB_NAME, id: noteId });

  // 3) Reload so the in-memory coordinator cache is cold, then open from the library.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(id('library-screen')).toBeVisible();
  await expect(target).toBeVisible();
  await target.getByTestId('open-note-button').tap();

  // 4) Explicit read-only guard; never a blank editable CM6.
  await expect(id('workspace-screen')).toBeVisible();
  await expect(id('workspace-error')).toBeVisible();
  await expect(id('workspace-error')).toHaveAttribute('data-state', 'read-only');
  await expect(id('workspace-readonly')).toHaveText('只读保护');
  await expect(id('workspace-error').getByRole('alert')).toContainText('Note content unavailable');
  await expect(id('workspace-protection-tip')).toContainText('不会初始化编辑器');
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.locator('.cm-content')).toHaveCount(0);
  await expect(id('save-status')).toHaveAttribute('data-readonly', 'true');
  await expect(id('save-status')).toBeDisabled();
  await expect(id('save-status')).toContainText('只读保护');
  await expect(id('toggle-reading-mode')).toBeDisabled();
  await expect(id('open-more-sheet')).toBeDisabled();
  await fits(page);

  // 5) Leaving read-only protection never fabricates or overwrites body/draft rows.
  await id('workspace-error-back').tap();
  await expect(id('library-screen')).toBeVisible();
  const afterReturn = await page.evaluate(async ({ dbName, id: targetId }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    const readRow = (store: string) => new Promise<unknown>((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).get(targetId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const body = await readRow('note_contents');
    const draft = await readRow('recovery_drafts');
    db.close();
    return { body, draft };
  }, { dbName: DB_NAME, id: noteId });
  expect(afterReturn.body).toBeUndefined();
  expect(afterReturn.draft).toBeUndefined();
  await fits(page);
  expect(external).toEqual([]);
});

test('冲突弹层返回优先于抽屉与编辑器，忙碌禁关且不穿透，真实解决后单层回落（模拟返回桥）', async ({ page }) => {
  const external = watchExternalRequests(page);
  await installBackBridgeProbe(page);
  await bootLibrary(page);
  const id = (name: string) => page.getByTestId(name);

  // Seed a real ambiguous recovery draft (baseHash != disk hash) so startup recovery
  // creates a real conflict entry + conflict copy and surfaces ConflictDialog.
  await page.evaluate(async (dbName) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    const note = await new Promise<{ id: string; committedRevision: number }>((resolve, reject) => {
      const req = db.transaction('notes', 'readonly').objectStore('notes').getAll();
      req.onsuccess = () => {
        const found = (req.result as Array<{ title: string; id: string; committedRevision: number }>)
          .find((n) => n.title === '欢迎来到砚台');
        if (found) resolve(found); else reject(new Error('welcome note not found'));
      };
      req.onerror = () => reject(req.error);
    });
    const draftContent = '# 冲突草稿\n\n这是未同步的本地草稿内容，绝不能被静默覆盖。';
    const hashBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(draftContent));
    const contentHash = Array.from(new Uint8Array(hashBytes)).map((b) => b.toString(16).padStart(2, '0')).join('');
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('recovery_drafts', 'readwrite');
      tx.objectStore('recovery_drafts').put({
        noteId: note.id,
        content: draftContent,
        contentHash,
        baseHash: '0'.repeat(64),
        revision: note.committedRevision + 5,
        updatedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, DB_NAME);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(id('conflict-dialog')).toBeVisible();
  await expect(id('conflict-banner')).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(id('conflict-dialog')).toBeHidden();
  await expect(id('library-screen')).toBeVisible();

  // Enter a real editor and open a bottom sheet underneath, then reopen ConflictDialog.
  const welcome = page.getByTestId('note-card').filter({ hasText: '欢迎来到砚台' });
  await welcome.getByTestId('open-note-button').tap();
  await expect(page.locator('.cm-content')).toContainText('这是一方只属于你的离线书桌');
  await id('open-more-sheet').tap();
  await expect(id('sheet-more')).toBeVisible();
  await openConflictDialogFromStore(page);
  await expect(id('conflict-dialog')).toBeVisible();
  await expect(id('sheet-more')).toBeVisible();
  await fits(page);

  // Press 1: conflict dialog consumes back; underlying sheet AND editor survive.
  expect(await pressBack(page)).toBe(true);
  await expect(id('conflict-dialog')).toBeHidden();
  await expect(id('sheet-more')).toBeVisible();
  await expect(id('workspace-screen')).toBeVisible();

  // Press 2 (dialogBusy=true, as during conflict resolution): back is consumed but
  // neither the busy conflict dialog, the sheet, nor the editor closes.
  await openConflictDialogFromStore(page);
  await expect(id('conflict-dialog')).toBeVisible();
  await setDialogBusy(page, true);
  expect(await pressBack(page)).toBe(true);
  await expect(id('conflict-dialog')).toBeVisible();
  await expect(id('sheet-more')).toBeVisible();
  await expect(id('workspace-screen')).toBeVisible();
  await setDialogBusy(page, false);

  // Resolve via the real UI button, then back falls one layer at a time: sheet -> library.
  await id('conflict-restore-draft').tap();
  await expect(id('conflict-dialog')).toBeHidden();
  await expect(page.getByText('已恢复草稿版本，冲突副本仍保留在文稿库')).toBeVisible();
  const remainingDrafts = await page.evaluate(async (dbName) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    const count = await new Promise<number>((resolve, reject) => {
      const req = db.transaction('recovery_drafts', 'readonly').objectStore('recovery_drafts').count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return count;
  }, DB_NAME);
  expect(remainingDrafts).toBe(0);

  expect(await pressBack(page)).toBe(true);
  await expect(id('sheet-more')).toBeHidden();
  await expect(id('workspace-screen')).toBeVisible();
  await expect(id('workspace-screen')).toHaveAttribute('data-mode', 'edit');

  expect(await pressBack(page)).toBe(true);
  await expect(id('library-screen')).toBeVisible();
  await fits(page);
  expect(external).toEqual([]);
});

test('离线 HTML 导出内嵌真实中文字体 data 二进制且无任何外链，离线打开可加载该字体', async ({ page, context }) => {
  const external = watchExternalRequests(page);
  await bootLibrary(page);
  const id = (name: string) => page.getByTestId(name);

  const marker = '宋体风骨字体验证' + '甲乙丙';
  await id('new-note-fab').tap();
  const editor = page.locator('.cm-content');
  await editor.tap();
  const markdown = [
    '# ' + marker,
    '',
    '中文字体段落：落霞与孤鹜齐飞，秋水共长天一色。',
    '',
    '[不应保留的外链](' + 'https://example.invalid/track' + ')',
    '',
    '<img src="https://example.invalid/pixel.png" alt="远程追踪">',
  ].join('\n');
  await page.keyboard.insertText(markdown);
  await id('save-status').tap();
  await expect(id('save-status')).toContainText('已保存');

  await id('open-more-sheet').tap();
  await id('open-export-sheet').tap();
  await fits(page);
  const pending = page.waitForEvent('download');
  await id('export-html').tap();
  const download = await pending;
  await expect(id('export-result')).toContainText('已生成');
  expect(download.suggestedFilename().endsWith('.html')).toBe(true);
  const htmlPath = await download.path();
  expect(htmlPath).toBeTruthy();
  const html = (await readFile(htmlPath as string)).toString('utf8');

  // Structure, offline CSP and Chinese content.
  expect(html).toContain('Content-Security-Policy');
  expect(html).toContain('font-src data:');
  expect(html).toContain('connect-src');
  expect(html).toContain(marker);
  expect(html).toContain('落霞与孤鹜齐飞');
  expect(html).toContain('<meta name="inkstone-font-family" content="Noto Serif SC">');
  expect(html).not.toMatch(/<script\b/i);
  expect(html).not.toMatch(/<link\b/i);
  expect(html).not.toMatch(/<img[^>]+https?:/i);
  expect(html).not.toContain('href="https://');

  // Font-face must carry the exact bundled OFL Noto Serif SC woff2 binary as a data URI.
  const fontFaceMatch = html.match(/font-family:"Noto Serif SC";src:url\("data:font\/woff2;base64,([A-Za-z0-9+/=]+)"\)/);
  expect(fontFaceMatch, '导出 HTML 的 @font-face 应包含 data:font/woff2;base64 字体').not.toBeNull();
  const embeddedBytes = Buffer.from(fontFaceMatch![1], 'base64');
  expect(embeddedBytes.byteLength).toBeGreaterThan(1_000_000);
  const diskFontBytes = await readFile('public/fonts/NotoSerifSC-VF.woff2');
  const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
  expect(sha256(embeddedBytes)).toBe(sha256(diskFontBytes));

  // Every CSS url() must be data: or fragment-only (never http/file/protocol-relative).
  const nonDataUrls = Array.from(html.matchAll(/url\(\s*['"]?([^)'"]+)['"]?\s*\)/gi))
    .map((m) => m[1].trim())
    .filter((target) => !target.startsWith('data:') && !target.startsWith('#'));
  expect(nonDataUrls).toEqual([]);
  expect(html).not.toMatch(/@import\s/i);

  // Open the exported file in an isolated offline page: zero network, font really loads.
  const offlinePage = await context.newPage();
  const offlineExternal: string[] = [];
  await offlinePage.route('**/*', async (route) => {
    const url = route.request().url();
    if (/^(data:|blob:|about:)/.test(url)) {
      await route.continue();
    } else {
      offlineExternal.push(url);
      await route.abort('internetdisconnected');
    }
  });
  await offlinePage.setContent(html, { waitUntil: 'load' });
  await expect(offlinePage.locator('article.ink-export-page')).toContainText(marker);
  await expect(offlinePage.locator('h1').first()).toContainText(marker);
  const fontCheck = await offlinePage.evaluate(async () => {
    const loaded = await document.fonts.load('600 20px "Noto Serif SC"');
    await document.fonts.ready;
    const h1 = document.querySelector('h1');
    return {
      loadedCount: loaded.length,
      fontLoaded: document.fonts.check('600 20px "Noto Serif SC"'),
      headingFont: h1 ? getComputedStyle(h1).fontFamily : '',
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
  expect(fontCheck.loadedCount).toBeGreaterThan(0);
  expect(fontCheck.fontLoaded).toBe(true);
  expect(fontCheck.headingFont).toContain('Noto Serif SC');
  expect(fontCheck.scrollWidth).toBeLessThanOrEqual(fontCheck.innerWidth);
  expect(offlineExternal).toEqual([]);
  await offlinePage.close();
  await fits(page);
  expect(external).toEqual([]);
});