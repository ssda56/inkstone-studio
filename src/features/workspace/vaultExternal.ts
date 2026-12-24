import { saveCoordinator } from '@/core/saveCoordinator';
import { vaultService } from '@/core/vaultService';
import { getErrorMessage } from '@/store/errors';
import { vaultExternalMutex } from './externalMutex';

/**
 * Commits every dirty note before a structural/GC operation and refuses to continue
 * unless every flush settled and no composing/saving/retrying/unreadable work remains.
 * Failures are surfaced to the caller instead of being treated as a harmless no-op.
 */
export async function flushAllBeforeExternal(): Promise<void> {
  const settled = await saveCoordinator.flushAll('manual');
  const rejected = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (rejected) {
    throw new Error(`有文稿尚未安全保存，已暂停本次操作：${getErrorMessage(rejected.reason, '保存失败，请重试')}`);
  }
  if (saveCoordinator.hasUnsettledWork()) {
    throw new Error('仍有未完成的保存、输入法组字或恢复草稿处理，已暂停本次操作，请稍后重试');
  }
}

/** Runs a vault-wide operation under the shared external mutex after a verified flushAll. */
export function runVaultExternal<T>(task: () => Promise<T>): Promise<T> {
  return vaultExternalMutex.run(async () => {
    await flushAllBeforeExternal();
    return task();
  });
}

/** Full-vault orphan-image GC as exposed to the UI. Core re-checks references under its own gate. */
export function cleanupUnreferencedAssetsExclusive(): Promise<number> {
  return runVaultExternal(() => vaultService.cleanupUnreferencedAssets([]));
}
