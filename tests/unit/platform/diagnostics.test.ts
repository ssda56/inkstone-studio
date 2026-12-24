import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InkstoneDatabase, setActiveDatabase } from '@/platform/db';
import {
  clearDiagnosticTokenRegistry,
  clearDiagnostics,
  formatDiagnosticsForExport,
  installGlobalDiagnosticHandlers,
  listDiagnostics,
  recordDiagnostic,
  registerSensitiveDiagnosticText,
  sanitizeDiagnosticMessage,
  sanitizeDiagnosticStack,
} from '@/platform/diagnostics';

let db: InkstoneDatabase;

beforeEach(async () => {
  clearDiagnosticTokenRegistry();
  db = new InkstoneDatabase(`diag_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  await db.open();
  setActiveDatabase(db);
});

afterEach(() => {
  clearDiagnosticTokenRegistry();
  vi.restoreAllMocks();
  db.close();
});

describe('Diagnostics strict redaction (§4.5 / §7.3)', () => {
  it('never persists note body text, titles, markdown images or clipboard contents', async () => {
    const bodySecret = '这是一段绝对机密的文稿正文内容XYZ987654';
    const titleSecret = '绝密标题请勿外泄';
    const clipboardSecret = 'clipboard-copied-password-998877';
    registerSensitiveDiagnosticText(titleSecret);
    registerSensitiveDiagnosticText(clipboardSecret);

    await recordDiagnostic('error', 'saver', `保存失败 stage=temp_written revision=13 body=${bodySecret} title="${titleSecret}" #私人标签 ${clipboardSecret}`,
      'Error: failed\n    at commit (https://example.com/assets/index-abc.js:10:20)\n    at file:///C:/private/path/note.md:1:1');
    await recordDiagnostic('warn', 'native', `Clipboard read error: ${clipboardSecret}`);
    await recordDiagnostic('info', 'export', `![alt](assets/secret-image.png) data:image/png;base64,AAAA1111BBBB https://private.host/doc/${titleSecret}`);

    const logs = await db.diagnostic_logs.toArray();
    expect(logs.length).toBe(3);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(bodySecret);
    expect(serialized).not.toContain(titleSecret);
    expect(serialized).not.toContain(clipboardSecret);
    expect(serialized).not.toContain('私人标签');
    expect(serialized).not.toContain('AAAA1111BBBB');
    expect(serialized).not.toContain('private.host');
    expect(serialized).not.toContain('C:/private');
    expect(serialized).toContain('stage=temp_written');
    expect(serialized).toContain('revision=13');
    expect(formatDiagnosticsForExport(logs)).not.toContain(titleSecret);
  });

  it('strips paths, file names and URLs from stack traces keeping only safe frame names', () => {
    const stack = 'TypeError: 秘密标题 cannot read\n    at Object.commitAll (http://localhost:5173/src/core/saveCoordinator.ts:50:10)\n    at C:\\Users\\me\\secret-title.md:12:3';
    const clean = sanitizeDiagnosticStack(stack);
    expect(clean).toContain('TypeError');
    expect(clean).not.toContain('Object.commitAll');
    expect(clean).not.toContain('秘密标题');
    expect(clean).not.toContain('localhost');
    expect(clean).not.toContain('secret-title');
    expect(sanitizeDiagnosticMessage('秘密中文正文')).toBe('[redacted]');
    expect(sanitizeDiagnosticMessage('commit failed stage=prepared')).toBe('stage=prepared');
  });

  it('redacts even titles composed entirely of technical words and bare hashes', async () => {
    const title = 'commit failed storage window native export import write read';
    await recordDiagnostic('error', 'saver', `${title} dead1234 hash=abc12345 code=ERR_IO count=2`);
    const [entry] = await listDiagnostics();
    expect(entry.message).toBe('hash=abc12345 code=ERR_IO count=2');
    expect(sanitizeDiagnosticMessage(title)).toBe('[redacted]');
  });

  it('global window error/unhandledrejection handlers never record event.message body text and never read clipboard', async () => {
    const clipboardGetText = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { value: { readText: clipboardGetText, read: clipboardGetText }, configurable: true });
    const uninstall = installGlobalDiagnosticHandlers();
    const body = '窗口错误里混入的正文明文QQQ12345';
    window.dispatchEvent(new ErrorEvent('error', { message: body, error: new Error(body) }));
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error(body) }));
    await new Promise((r) => setTimeout(r, 50));
    uninstall();

    expect(clipboardGetText).not.toHaveBeenCalled();
    const logs = await listDiagnostics();
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(logs)).not.toContain(body);
  });

  it('caps diagnostic_logs at 300 rotating oldest entries and never throws in read-only safe mode', async () => {
    for (let i = 0; i < 315; i++) {
      await recordDiagnostic('info', 'storage', `code=COUNT_${i}`);
    }
    expect(await db.diagnostic_logs.count()).toBeLessThanOrEqual(300);
    await clearDiagnostics();
    expect(await db.diagnostic_logs.count()).toBe(0);
    await expect(recordDiagnostic('error', 'window', undefined)).resolves.toBeUndefined();
  });
});