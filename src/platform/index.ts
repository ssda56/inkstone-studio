import { Capacitor } from '@capacitor/core';
import { getActiveDatabase } from './db';
import { CapacitorStorageAdapter } from './storageCapacitor';
import { WebStorageAdapter } from './storageWeb';
import type { StorageAdapter } from './types';

export * from './types';
export * from './db';
export * from './storageShared';
export { WebStorageAdapter, webStorageAdapter, storageWeb, buildNoteFilePath, buildAssetMarkdownRef } from './storageWeb';
export { CapacitorStorageAdapter, capacitorStorageAdapter, storageCapacitor, toPhysicalVaultPath, normalizeAssetRelativePath, assetPhysicalPath, type VaultFilesystem } from './storageCapacitor';
export { nativeBridge, computeEffectiveKeyboardOffset, createBackButtonHandler, type KeyboardLayoutInfo, type BackButtonLayers } from './native';
export {
  recordDiagnostic,
  listDiagnostics,
  clearDiagnostics,
  sanitizeDiagnosticMessage,
  sanitizeDiagnosticStack,
  registerSensitiveDiagnosticText,
  registerSafeDiagnosticToken,
  clearDiagnosticTokenRegistry,
  formatSafeDiagnosticContext,
  formatDiagnosticsForExport,
  installGlobalDiagnosticHandlers,
} from './diagnostics';

export const storageAdapter: StorageAdapter = Capacitor.isNativePlatform()
  ? new CapacitorStorageAdapter({ dbInstance: getActiveDatabase() })
  : new WebStorageAdapter(getActiveDatabase());

let defaultAdapter: StorageAdapter | null = storageAdapter;

export function createStorageAdapter(mode?: 'capacitor' | 'web'): StorageAdapter {
  const targetMode = mode ?? (Capacitor.isNativePlatform() ? 'capacitor' : 'web');
  const database = getActiveDatabase();
  return targetMode === 'capacitor'
    ? new CapacitorStorageAdapter({ dbInstance: database })
    : new WebStorageAdapter(database);
}

export function getStorageAdapter(): StorageAdapter {
  if (!defaultAdapter) defaultAdapter = createStorageAdapter();
  return defaultAdapter;
}

export function setStorageAdapter(adapter: StorageAdapter | null): void {
  defaultAdapter = adapter;
}