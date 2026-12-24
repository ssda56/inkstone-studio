import { recordDiagnostic } from '@/platform/diagnostics';
import { safeOpenDatabase } from '@/platform/db';
import { saveCoordinator } from '@/core/saveCoordinator';
import { seedSampleVault } from '@/core/sampleVault';
import { vaultService } from '@/core/vaultService';
import { getErrorCode } from './errors';
import { useEditorStore } from './editorStore';
import { loadStoredPreferences } from './preferences';
import { useUiStore } from './uiStore';
import { useVaultStore } from './vaultStore';

let bootstrapPromise: Promise<void> | null = null;

async function initializeApp(): Promise<void> {
  const ui = useUiStore.getState();
  const opened = await safeOpenDatabase();
  if (!opened.ok) {
    ui.setDbSafeMode(true, opened.errorMessage);
    await recordDiagnostic('error', 'storage', 'open failed code=DB_SAFE_MODE');
    ui.setBootstrapWarning(null);
    ui.setAppReady(true);
    return;
  }
  ui.setDbSafeMode(false);

  const preferences = await loadStoredPreferences();
  ui.hydratePreferences(preferences);

  // Startup order: heal pending writes/temp files, dedupe drafts, auto-recover
  // safe drafts, and surface ambiguous conflicts before any sample seeding.
  let recoveryCompleted = true;
  try {
    await saveCoordinator.recoverOnStartup();
  } catch (error) {
    recoveryCompleted = false;
    await recordDiagnostic('error', 'saver', `recovery failed code=${getErrorCode(error)}`);
    ui.setBootstrapWarning('启动恢复检查未完成，已跳过示例初始化。请查看「设置 → 诊断日志」，原始数据未被清空。');
  }
  useEditorStore.getState().syncConflicts();
  if (useEditorStore.getState().conflicts.length > 0) useEditorStore.getState().openConflictDialog();

  if (recoveryCompleted) {
    try {
      await seedSampleVault(vaultService);
    } catch (error) {
      await recordDiagnostic('error', 'storage', `storage create failed code=${getErrorCode(error)}`);
    }
  }

  ui.setAppReady(true);
  await useVaultStore.getState().loadLibrary();
}

/** Idempotent app bootstrap shared by React StrictMode double effects. */
export function ensureAppInitialized(): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = initializeApp().catch(async (error: unknown) => {
      await recordDiagnostic('error', 'storage', `open failed code=${getErrorCode(error)}`);
      const ui = useUiStore.getState();
      ui.setBootstrapWarning('应用初始化未完成，请重试或查看诊断日志。');
      ui.setAppReady(true);
    });
  }
  return bootstrapPromise;
}

export function retryAppInitialization(): Promise<void> {
  bootstrapPromise = null;
  useUiStore.getState().setAppReady(false);
  useUiStore.getState().setBootstrapWarning(null);
  return ensureAppInitialized();
}
