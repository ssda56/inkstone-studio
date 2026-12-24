import { createBackButtonHandler, type BackButtonLayers } from '@/platform/native';

export type AppBackHandler = () => boolean;
import { blurActiveElement } from '@/features/workspace/editorFlush';
import { requestWorkspaceExit } from '@/features/workspace/workspaceController';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';

/**
 * Single-layer Android back state machine:
 * conflict recovery dialog -> confirm dialog -> bottom sheet -> settings screen -> notebook dialog
 * -> keyboard -> flush & leave editor -> double-back on library.
 */
export function buildBackButtonLayers(): BackButtonLayers {
  return {
    hasOverlay: () => {
      // Startup recovery is the top-most modal and must consume back before any other layer.
      if (useEditorStore.getState().conflictDialogOpen) return true;
      const ui = useUiStore.getState();
      return ui.dialog !== null || ui.activeSheet !== null || ui.settingsOpen || ui.notebookDialog !== null;
    },
    closeOverlay: () => {
      if (useEditorStore.getState().conflictDialogOpen) {
        // A conflict resolution is writing snapshots/body: keep the dialog open and
        // consume this press so back can never leak to the keyboard or exit the editor.
        if (useUiStore.getState().dialogBusy) return true;
        useEditorStore.getState().dismissConflictDialog();
        return true;
      }
      const ui = useUiStore.getState();
      if (ui.dialog !== null) { ui.closeDialog(); return true; }
      if (ui.activeSheet !== null) { ui.closeSheet(); return true; }
      if (ui.settingsOpen) { ui.setSettingsOpen(false); return true; }
      if (ui.notebookDialog !== null) { ui.closeNotebookDialog(); return true; }
      return false;
    },
    isKeyboardVisible: () => useUiStore.getState().keyboardVisible,
    hideKeyboard: () => { blurActiveElement(); },
    isInEditor: () => useUiStore.getState().activeScreen === 'editor',
    exitEditor: () => { void requestWorkspaceExit(); },
    onSingleBackOnHome: () => { useUiStore.getState().showToast('再按一次返回键退出应用', 'info'); },
  };
}

export function createAppBackHandler(): AppBackHandler {
  return createBackButtonHandler(buildBackButtonLayers);
}
