import { getStorageAdapter } from '@/platform';

export interface StorageStats {
  mode: 'web' | 'capacitor';
  notesTotal: number;
  notesTrashed: number;
  notebooks: number;
  snapshots: number;
  assets: number;
  assetBytes: number;
  drafts: number;
  estimatedUsage: number | null;
  estimatedQuota: number | null;
}

async function settle<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch {
    return fallback;
  }
}

export async function collectStorageStats(): Promise<StorageStats> {
  const adapter = getStorageAdapter();
  const notes = await adapter.listNotes({ includeTrashed: true });
  const notebooks = await settle(adapter.listNotebooks(), []);
  const snapshots = adapter.listAllSnapshots ? await settle(adapter.listAllSnapshots(), []) : [];
  const assets = adapter.listAssets ? await settle(adapter.listAssets(), []) : [];
  const drafts = await settle(adapter.listAllRecoveryDrafts(), []);
  let estimatedUsage: number | null = null;
  let estimatedQuota: number | null = null;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
      const estimate = await navigator.storage.estimate();
      estimatedUsage = typeof estimate.usage === 'number' ? estimate.usage : null;
      estimatedQuota = typeof estimate.quota === 'number' ? estimate.quota : null;
    }
  } catch {
    // Storage estimation is an optional browser capability.
  }
  return {
    mode: adapter.mode,
    notesTotal: notes.length,
    notesTrashed: notes.filter((note) => note.isTrashed).length,
    notebooks: notebooks.length,
    snapshots: snapshots.length,
    assets: assets.length,
    assetBytes: assets.reduce((sum, asset) => sum + (Number.isFinite(asset.sizeBytes) ? asset.sizeBytes : 0), 0),
    drafts: drafts.length,
    estimatedUsage,
    estimatedQuota,
  };
}
