import { useEffect } from 'react';
import { nativeBridge } from '@/platform/native';
import { recordDiagnostic } from '@/platform/diagnostics';
import { saveCoordinator } from '@/core/saveCoordinator';
import { ensureAppInitialized } from '@/store/bootstrap';
import { getErrorCode } from '@/store/errors';
import { useEditorStore } from '@/store/editorStore';
import { useUiStore } from '@/store/uiStore';
import { DialogHost } from '@/features/common/DialogHost';
import { ToastHost } from '@/features/common/ToastHost';
import { LibraryScreen } from '@/features/library/LibraryScreen';
import { SettingsScreen } from '@/features/settings/SettingsScreen';
import { ConflictDialog } from '@/features/workspace/ConflictDialog';
import { WorkspaceScreen } from '@/features/workspace/WorkspaceScreen';
import { createAppBackHandler } from '@/features/navigation/backNavigation';

async function flushForBackground(): Promise<void> {
  try {
    const results = await saveCoordinator.flushAll('background');
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (rejected.length > 0) {
      await recordDiagnostic('error', 'saver', 'save failed code=background');
      // Background failures must reach the user instead of disappearing into diagnostics.
      useUiStore.getState().showToast('后台保存未完成，恢复草稿已保留，请返回后检查保存状态并重试', 'error');
    }
  } catch (error) {
    await recordDiagnostic('error', 'saver', `save failed code=${getErrorCode(error)}`);
    useUiStore.getState().showToast('后台保存失败，恢复草稿已保留，请返回后检查保存状态并重试', 'error');
  }
}

function LaunchSplash() {
  return (
    <div data-testid="app-splash" className="ink-desk flex h-full flex-1 flex-col items-center justify-center gap-4 px-6 text-center" role="status" aria-live="polite">
      <div className="grid h-20 w-20 place-items-center rounded-[1.75rem] border border-rule bg-paper shadow-lg">
        <img src="/brand-mark.svg" alt="" width={48} height={48} className="h-12 w-12" />
      </div>
      <div>
        <p className="font-display text-[22px] font-medium tracking-[0.24em] text-ink">砚台</p>
        <p className="mt-1.5 text-[11px] tracking-[0.16em] text-ink-3">INKSTONE · 纯端侧离线写作</p>
      </div>
      <p className="text-xs text-ink-3">正在整理你的离线书桌…</p>
    </div>
  );
}

export function App() {
  const theme = useUiStore((state) => state.theme);
  const activeScreen = useUiStore((state) => state.activeScreen);
  const settingsOpen = useUiStore((state) => state.settingsOpen);
  const appReady = useUiStore((state) => state.appReady);
  const editorNoteId = useEditorStore((state) => state.noteId);

  // Theme → DOM attribute, theme-color meta and Android system bars (single uiStore source).
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    void nativeBridge.syncSystemBars(theme);
  }, [theme]);

  useEffect(() => {
    void ensureAppInitialized();

    const unsubscribeKeyboard = nativeBridge.onKeyboardChange(({ visible, height }) => {
      useUiStore.getState().setKeyboardState(visible, height);
    });
    const handleBack = createAppBackHandler();
    const unsubscribeBack = nativeBridge.onBackButton(() => handleBack());
    const unsubscribeBackground = nativeBridge.onAppBackground(() => {
      void flushForBackground();
    });
    const onPageHide = () => { void flushForBackground(); };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      unsubscribeKeyboard();
      unsubscribeBack();
      unsubscribeBackground();
      window.removeEventListener('pagehide', onPageHide);
    };
  }, []);

  return (
    <div data-testid="app-root" className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-desk text-ink">
      {!appReady ? (
        <LaunchSplash />
      ) : (
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {settingsOpen ? (
            <SettingsScreen />
          ) : activeScreen === 'editor' && editorNoteId ? (
            <WorkspaceScreen key={editorNoteId} />
          ) : (
            <LibraryScreen />
          )}
        </div>
      )}
      <DialogHost />
      <ConflictDialog />
      <ToastHost />
    </div>
  );
}
