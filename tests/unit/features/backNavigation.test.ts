import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBackButtonLayers } from '@/features/navigation/backNavigation';
import { registerWorkspaceExitHandler } from '@/features/workspace/workspaceController';
import { createBackButtonHandler } from '@/platform/native';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';

function confirmDialog() {
  return { id: 'dialog-1', title: '确认', onConfirm: vi.fn() };
}

beforeEach(() => {
  useEditorStore.setState({ conflictDialogOpen: false, conflicts: [] });
  useUiStore.setState({
    dialog: null,
    dialogBusy: false,
    activeSheet: null,
    settingsOpen: false,
    notebookDialog: null,
    keyboardVisible: false,
    activeScreen: 'library',
  });
});

describe('Android back single-layer state machine', () => {
  it('treats the recovery conflict dialog as the highest-priority layer and closes only it', () => {
    useEditorStore.setState({ conflictDialogOpen: true });
    useUiStore.setState({
      dialog: confirmDialog(),
      activeSheet: 'more',
      settingsOpen: true,
      notebookDialog: { mode: 'create' },
    });
    const layers = buildBackButtonLayers();

    expect(layers.hasOverlay?.()).toBe(true);
    expect(layers.closeOverlay?.()).toBe(true);
    expect(useEditorStore.getState().conflictDialogOpen).toBe(false);
    // Nothing underneath was popped by the same press.
    expect(useUiStore.getState().dialog).not.toBeNull();
    expect(useUiStore.getState().activeSheet).toBe('more');
    expect(useUiStore.getState().settingsOpen).toBe(true);
    expect(useUiStore.getState().notebookDialog).not.toBeNull();

    expect(layers.closeOverlay?.()).toBe(true);
    expect(useUiStore.getState().dialog).toBeNull();
    expect(useUiStore.getState().activeSheet).toBe('more');
    expect(layers.closeOverlay?.()).toBe(true);
    expect(useUiStore.getState().activeSheet).toBeNull();
    expect(useUiStore.getState().settingsOpen).toBe(true);
  });

  it('keeps a busy conflict dialog open and consumes back without falling through to the editor', async () => {
    const exit = vi.fn(async () => undefined);
    const unregister = registerWorkspaceExitHandler(exit);
    useEditorStore.setState({ conflictDialogOpen: true });
    useUiStore.setState({ dialogBusy: true, keyboardVisible: true, activeScreen: 'editor' });
    const layers = buildBackButtonLayers();

    expect(layers.hasOverlay?.()).toBe(true);
    expect(layers.closeOverlay?.()).toBe(true);
    expect(useEditorStore.getState().conflictDialogOpen).toBe(true);

    // The real platform dispatcher receives `true` as 'closed/consumed', so it must not
    // hide the keyboard or call exitEditor while a conflict write is in flight.
    const handler = createBackButtonHandler(() => layers, { minIntervalMs: 0 });
    expect(handler()).toBe(true);
    await Promise.resolve();
    expect(exit).not.toHaveBeenCalled();
    expect(useEditorStore.getState().conflictDialogOpen).toBe(true);
    unregister();
  });
});
