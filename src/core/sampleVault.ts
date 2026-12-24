import { getStorageAdapter, type StorageAdapter } from '../platform';
import type { NoteMeta, NotebookRecord } from '../platform/types';
import { InkstoneSaveCoordinator, getSaveCoordinator } from './saveCoordinator';
import { VaultService } from './vaultService';

export interface SampleNotebookDefinition {
  key: string;
  name: string;
  color: string;
}

export interface SampleNoteDefinition {
  key: string;
  notebookKey: string;
  title: string;
  content: string;
  pinned?: boolean;
}

export interface SeedSampleVaultOptions {
  coordinator?: InkstoneSaveCoordinator;
  /** Re-seed even if notes already exist (used by explicit demo reset only). */
  force?: boolean;
}

export interface SeedSampleVaultResult {
  seeded: boolean;
  notebooks: NotebookRecord[];
  notes: NoteMeta[];
  createdNoteIds: string[];
}

export const SAMPLE_NOTEBOOKS: SampleNotebookDefinition[] = [
  { key: 'inbox', name: '收件箱', color: '#2256A6' },
  { key: 'cobalt', name: '青花手记', color: '#2256A6' },
  { key: 'jade', name: '墨玉随想', color: '#4CC99B' },
];

const welcomeContent = [
  '---',
  'title: 欢迎来到砚台',
  'tags:',
  '  - 指南',
  '  - 离线写作',
  '# 下面的自定义字段与注释会原样保留，标签编辑只改 tags 字段',
  'theme: both',
  '---',
  '',
  '# 欢迎来到砚台',
  '',
  '这是一方只属于你的离线书桌。青花为日间清朗，墨玉为夜读沉静，所有文稿都留在设备里。',
  '',
  '## 从这里开始',
  '',
  '- [x] 新建第一篇文稿',
  '- [ ] 轻点右上角切换青花 / 墨玉',
  '- [ ] 输入片刻后停下，砚台会自动保存并留下草稿',
  '- [ ] 打开功能抽屉查看大纲、统计、历史与导出',
  '',
  '> 写作时不必惦记保存。正文先安静地留在当前纸面，停顿 800 毫秒后进入恢复仓，2.5 秒后正式落盘。',
  '',
  '## 标签与双境',
  '',
  '标签可以写在文首的 YAML 里，也可以写在正文中，例如 #指南 与 #离线写作。同一个标签同时出现在两处时，会被记为双来源。',
  '',
  '试着在青花手记里记录清晨的灵感，在墨玉随想里写下夜晚的思索。每一行字、每一条批注，都只在这台设备上。',
].join('\n');

const cobaltContent = [
  '---',
  'tags:',
  '  - 青花',
  '  - 写作',
  '# 保留注释：青花适合清晨与明亮的书桌',
  'mood: 清朗',
  '---',
  '',
  '# 青花：清晨的稿纸',
  '',
  '推开窗，天光像一笔淡青落在瓷白稿纸上。此刻适合写下一天里最想留下的一句话。',
  '',
  '## 今日练习',
  '',
  '1. 写下一个具体的画面，不急着解释。',
  '2. 用一句话说出它让你想起什么。',
  '3. 给这段文字贴一枚标签：#灵感 #写作',
  '',
  '| 片刻 | 适合写下的内容 |',
  '| --- | --- |',
  '| 清晨 | 光线、气味与刚醒来的念头 |',
  '| 午后 | 一段对话，一件未完成的小事 |',
  '',
  '> 好文章不是一次写完的，而是被一次次温柔地找回。',
  '',
  '## 自动保存的节奏',
  '',
  '停笔 0.8 秒，草稿写入恢复仓；停笔 2.5 秒，正文正式保存。即使写盘时继续输入，新版本也会排队跟上，旧版本绝不会删掉新草稿。',
].join('\n');

const jadeContent = [
  '---',
  'title: 墨玉：夜读与公式',
  'tags: [墨玉, 夜读]',
  '# 行内标签也可以出现在这里：#静心',
  'theme: jade',
  '---',
  '',
  '# 墨玉：夜读与公式',
  '',
  '夜深以后，把屏幕调成墨玉。玉白的字浮在深墨绿的纸上，像一盏不刺眼的小灯。',
  '',
  '## 一段安静的推导',
  '',
  '圆的周长与直径之比是常数 $\\pi$，于是半径为 $r$ 的圆面积为：',
  '',
  '$$S = \\pi r^2$$',
  '',
  '阅读时，公式会安静地排版；编辑时，它保持源码，避免打断思路。',
  '',
  '## 夜读清单',
  '',
  '- [x] 关掉多余的通知',
  '- [ ] 读十页纸书',
  '- [ ] 把最喜欢的一句抄进 #静心 的段落里',
  '',
  '愿每一个深夜写下的句子，都能在明天被好好找到。',
].join('\n');

export const SAMPLE_NOTES: SampleNoteDefinition[] = [
  { key: 'welcome', notebookKey: 'inbox', title: '欢迎来到砚台', content: welcomeContent, pinned: true },
  { key: 'cobalt', notebookKey: 'cobalt', title: '青花：清晨的稿纸', content: cobaltContent },
  { key: 'jade', notebookKey: 'jade', title: '墨玉：夜读与公式', content: jadeContent },
];

/**
 * Seeds three bilingual-theme guide notes once on a fresh vault. Existing
 * libraries are never modified. All note bodies are written via
 * SaveCoordinator.applyExternalMutation inside VaultService.createNote.
 */
export async function seedSampleVault(
  adapterOrVault: StorageAdapter | VaultService = getStorageAdapter(),
  options: SeedSampleVaultOptions = {},
): Promise<SeedSampleVaultResult> {
  let vault: VaultService;
  if (adapterOrVault instanceof VaultService) {
    vault = adapterOrVault;
  } else {
    const adapter = adapterOrVault;
    const coordinator = options.coordinator ?? (adapter === getStorageAdapter() ? getSaveCoordinator() : new InkstoneSaveCoordinator(adapter));
    vault = new VaultService(adapter, coordinator);
  }
  const existingNotebooks = await vault.listNotebooks();
  const existingNotes = await vault.listNotes({ includeTrashed: true });
  const isFresh = existingNotes.length === 0 && existingNotebooks.every((notebook) => notebook.id === 'inbox');
  if (!isFresh && !options.force) {
    return { seeded: false, notebooks: existingNotebooks, notes: existingNotes, createdNoteIds: [] };
  }
  const notebookIds = new Map<string, string>();
  for (const notebook of existingNotebooks) notebookIds.set(notebook.id, notebook.id);
  notebookIds.set('inbox', 'inbox');
  for (const definition of SAMPLE_NOTEBOOKS) {
    if (definition.key === 'inbox') continue;
    const sameName = existingNotebooks.find((notebook) => notebook.name === definition.name);
    if (sameName) {
      notebookIds.set(definition.key, sameName.id);
      continue;
    }
    const created = await vault.createNotebook(definition.name, definition.color);
    notebookIds.set(definition.key, created.id);
  }
  const createdNoteIds: string[] = [];
  for (const definition of SAMPLE_NOTES) {
    const notebookId = notebookIds.get(definition.notebookKey) ?? 'inbox';
    const meta = await vault.createNote(notebookId, { content: definition.content });
    if (definition.pinned) await vault.setPinned(meta.id, true);
    createdNoteIds.push(meta.id);
  }
  const notebooks = await vault.listNotebooks();
  const notes = await vault.listNotes({ includeTrashed: true });
  return { seeded: createdNoteIds.length > 0, notebooks, notes, createdNoteIds };
}

export function createSampleVault(adapter: StorageAdapter = getStorageAdapter(), coordinator?: InkstoneSaveCoordinator): VaultService {
  return new VaultService(adapter, coordinator);
}
