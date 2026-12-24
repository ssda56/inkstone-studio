import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ForwardedRef } from 'react';
import type { NoteMeta } from '@/platform/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type MockProps = {
  noteId: string;
  initialContent: string;
  initialRevision?: number;
  readOnly?: boolean;
  onChange: (content: string, revision: number) => number | void;
  onCompositionChange?: (active: boolean) => void;
};
type MockHandle = {
  noteId: string;
  getContent: () => string;
  getRevision: () => number;
  isComposing: () => boolean;
  focus: () => void;
  blur: () => void;
  run: () => boolean;
  select: () => boolean;
  getView: () => { contentDOM: HTMLElement };
  setReadOnly: (value: boolean) => void;
  flush: () => { content: string; revision: number };
  applyExternal: () => boolean;
};

const mocks = vi.hoisted(() => ({
  editorProps: [] as MockProps[],
  save: {
    getStatus: vi.fn(),
    subscribe: vi.fn(),
    notifyChange: vi.fn(() => 1),
    flush: vi.fn(),
    flushAll: vi.fn(),
    setComposing: vi.fn(),
    getLiveSnapshot: vi.fn(),
    hasUnsettledWork: vi.fn(),
    getConflicts: vi.fn(() => []),
    runExclusive: vi.fn(),
    applyExternalMutation: vi.fn(),
    createSnapshot: vi.fn(),
    rollbackToSnapshot: vi.fn(),
  },
  vault: {
    getNoteMeta: vi.fn(),
    readPersistedContent: vi.fn(),
    readLiveContent: vi.fn(),
    resolveAssetUrl: vi.fn((path: string) => path),
    saveImageAsset: vi.fn(),
    imageMarkdown: vi.fn(),
    listNotebooks: vi.fn(),
    listNotes: vi.fn(),
    listTags: vi.fn(),
  },
}));

vi.mock('@/core/saveCoordinator', () => ({ saveCoordinator: mocks.save }));
vi.mock('@/core/vaultService', () => ({ vaultService: mocks.vault }));
vi.mock('@/editor/LivePreviewEditor', async () => {
  const React = await import('react');
  const MockEditor = React.forwardRef<MockHandle, MockProps>(function MockEditor(props, ref: ForwardedRef<MockHandle>) {
    mocks.editorProps.push(props);
    React.useImperativeHandle(ref, () => ({
      noteId: props.noteId,
      getContent: () => props.initialContent,
      getRevision: () => props.initialRevision ?? 0,
      isComposing: () => false,
      focus: () => undefined,
      blur: () => undefined,
      run: () => false,
      select: () => true,
      getView: () => ({ contentDOM: document.createElement('div') }),
      setReadOnly: () => undefined,
      flush: () => ({ content: props.initialContent, revision: props.initialRevision ?? 0 }),
      applyExternal: () => true,
    }), [props]);
    return React.createElement('div', {
      'data-testid': 'live-preview-editor',
      'data-content': props.initialContent,
      'data-readonly': String(Boolean(props.readOnly)),
    });
  });
  return { default: MockEditor, LivePreviewEditor: MockEditor };
});
vi.mock('@/editor/KeyboardToolbar', () => ({ KeyboardToolbar: () => null }));
vi.mock('@/editor/ReadingView', () => ({ ReadingView: () => null }));

import { WorkspaceScreen } from '@/features/workspace/WorkspaceScreen';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOTE_ID = 'note-readonly-1';
const NOTE_META: NoteMeta = {
  id: NOTE_ID,
  notebookId: 'inbox',
  title: '山居',
  excerpt: '原文',
  plainText: '原文',
  filePath: 'inbox/note-readonly-1.md',
  contentHash: 'hash-3',
  committedRevision: 3,
  wordCount: 2,
  readingMinutes: 1,
  isPinned: false,
  isTrashed: false,
  createdAt: 1,
  updatedAt: 2,
};

function saveStatus(overrides: Record<string, unknown> = {}) {
  return {
    noteId: NOTE_ID,
    stage: 'idle',
    revision: 3,
    committedRevision: 3,
    dirty: false,
    saving: false,
    error: null,
    unreadable: false,
    updatedAt: 2,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

async function renderWorkspace(): Promise<void> {
  await act(async () => {
    root.render(<WorkspaceScreen />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function findByTestId(testId: string): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const element = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    if (!element) throw new Error(`missing ${testId}`);
    return element;
  });
}

beforeEach(() => {
  mocks.editorProps.length = 0;
  mocks.save.getStatus.mockReturnValue(saveStatus());
  mocks.save.subscribe.mockReturnValue(() => undefined);
  mocks.save.getLiveSnapshot.mockReturnValue(null);
  mocks.save.hasUnsettledWork.mockReturnValue(false);
  mocks.save.flush.mockResolvedValue({ noteId: NOTE_ID, committedRevision: 3, contentHash: 'hash-3', skippedNoop: true, snapshotCreated: false });
  mocks.save.flushAll.mockResolvedValue([]);
  mocks.save.getConflicts.mockReturnValue([]);
  mocks.vault.getNoteMeta.mockResolvedValue(NOTE_META);
  mocks.vault.readPersistedContent.mockResolvedValue('# 原文');
  mocks.vault.resolveAssetUrl.mockImplementation((path: string) => path);
  mocks.vault.listNotebooks.mockResolvedValue([]);
  mocks.vault.listNotes.mockResolvedValue([]);
  mocks.vault.listTags.mockResolvedValue([]);
  useUiStore.setState({
    dbSafeMode: false,
    dbSafeModeError: null,
    settingsOpen: false,
    activeSheet: null,
    dialog: null,
    dialogBusy: false,
    notebookDialog: null,
    activeScreen: 'editor',
    keyboardVisible: false,
    keyboardHeight: 0,
  });
  useEditorStore.setState({ conflicts: [], conflictDialogOpen: false });
  useEditorStore.getState().closeNote();
  useEditorStore.getState().setCurrentNote(NOTE_ID);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Workspace read-only load protection', () => {
  it('never initialises CM with an empty draft on a body read failure, disables saving and offers back/backup guidance', async () => {
    mocks.save.getStatus.mockReturnValue(saveStatus({ stage: 'error', unreadable: true, error: '磁盘正文读取失败' }));
    mocks.vault.readPersistedContent.mockRejectedValue(new Error('磁盘正文读取失败'));

    await renderWorkspace();
    const panel = await findByTestId('workspace-error');
    expect(panel.textContent).toContain('只读保护');
    expect(panel.textContent).toContain('磁盘正文读取失败');
    expect(panel.textContent).toContain('不会初始化编辑器');
    expect(panel.textContent).toContain('整库 ZIP 备份');
    expect(mocks.editorProps).toHaveLength(0);
    expect(container.querySelector('[data-testid="live-preview-editor"]')).toBeNull();

    const saveButton = await findByTestId('save-status') as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    expect(saveButton.getAttribute('data-readonly')).toBe('true');
    expect(saveButton.getAttribute('aria-label')).toContain('保存已停用');
    expect(mocks.save.notifyChange).not.toHaveBeenCalled();

    await act(async () => {
      (await findByTestId('workspace-error-back')).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(() => expect(useUiStore.getState().activeScreen).toBe('library'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(useEditorStore.getState().noteId).toBeNull();
    expect(mocks.save.flush).not.toHaveBeenCalled();
  });

  it('shows an explicit database safe-mode guard without reading or mounting the editor', async () => {
    useUiStore.setState({ dbSafeMode: true, dbSafeModeError: 'IndexedDB upgrade failed' });

    await renderWorkspace();
    const panel = await findByTestId('workspace-error');
    expect(panel.textContent).toContain('只读安全模式');
    expect(panel.textContent).toContain('IndexedDB upgrade failed');
    expect(mocks.editorProps).toHaveLength(0);
    expect(mocks.vault.getNoteMeta).not.toHaveBeenCalled();
    expect((await findByTestId('save-status') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      (await findByTestId('workspace-open-backup')).click();
    });
    expect(useUiStore.getState().settingsOpen).toBe(true);
  });

  it('turns an already-open editor read-only when the body later becomes unreadable', async () => {
    await renderWorkspace();
    await findByTestId('live-preview-editor');
    expect(mocks.editorProps.at(-1)?.initialContent).toBe('# 原文');
    expect(mocks.editorProps.at(-1)?.readOnly).toBe(false);

    await act(async () => {
      // In production the subscription mirrors coordinator.getStatus(), which also owns the write guard.
      mocks.save.getStatus.mockReturnValue(saveStatus({ stage: 'error', unreadable: true, error: '重新读取磁盘失败' }));
      useEditorStore.getState().setStatus(saveStatus({ stage: 'error', unreadable: true, error: '重新读取磁盘失败' }) as never);
    });
    const alert = await findByTestId('workspace-readonly');
    expect(alert.textContent).toContain('只读保护');
    expect(alert.textContent).toContain('重新读取磁盘失败');
    const latest = mocks.editorProps.at(-1);
    expect(latest?.readOnly).toBe(true);
    expect((await findByTestId('save-status') as HTMLButtonElement).disabled).toBe(true);

    // Even a stale CM transaction must not reach SaveCoordinator while protected.
    expect(latest?.onChange('', 99)).toBe(3);
    expect(mocks.save.notifyChange).not.toHaveBeenCalled();

    await act(async () => {
      (await findByTestId('workspace-error-back')).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await vi.waitFor(() => expect(useUiStore.getState().activeScreen).toBe('library'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(mocks.save.flush).not.toHaveBeenCalled();
  });
});
