import type { NativeBridge, SaveCoordinator, StorageAdapter, ThemeMode } from '../../platform/types';
import type { ExportArtifact, ExportFormat } from './exportTypes';
import { lockNoteExportSnapshot, exportMarkdownFromSnapshot } from './exportSnapshot';
import { exportHtmlFromSnapshot } from './exportHtml';
import { exportDocxFromSnapshot } from './exportDocx';
import { exportImageFromSnapshot, collectImageParts, type ImageExportOptions } from './exportImage';
import { exportZipBackup } from './exportZip';

export * from './exportTypes';
export * from './exportAssets';
export * from './exportStyles';
export * from './exportSnapshot';
export * from './exportHtml';
export * from './exportDocx';
export * from './exportImage';
export * from './exportZip';

export interface NoteExportAllOptions extends ImageExportOptions {
  storageAdapter?: StorageAdapter;
  coordinator?: Pick<SaveCoordinator, 'getLiveSnapshot'> | null;
  authorSeal?: string;
}

export async function exportNoteAs(
  noteId: string,
  format: Exclude<ExportFormat, 'zip'>,
  options: NoteExportAllOptions = {},
): Promise<ExportArtifact> {
  const snapshot = await lockNoteExportSnapshot(noteId, {
    ...(options.storageAdapter ? { storageAdapter: options.storageAdapter } : {}),
    ...(options.coordinator !== undefined ? { coordinator: options.coordinator } : {}),
    ...(options.theme ? { theme: options.theme } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  switch (format) {
    case 'markdown':
      return exportMarkdownFromSnapshot(snapshot);
    case 'html':
      return exportHtmlFromSnapshot(snapshot, options);
    case 'docx':
      return exportDocxFromSnapshot(snapshot, options);
    case 'png':
      return exportImageFromSnapshot(snapshot, options);
  }
}

export async function deliverExportArtifact(
  artifact: ExportArtifact | { blob: Blob; fileName: string },
  options: { bridge: NativeBridge; externalBackup?: boolean } | NativeBridge,
): Promise<void> {
  const isOptions = 'bridge' in options;
  const bridge: NativeBridge = isOptions ? options.bridge : options;
  const externalBackup = isOptions ? Boolean(options.externalBackup) : false;
  if ('parts' in artifact && artifact.parts && artifact.parts.length > 0) {
    for (const part of artifact.parts) await bridge.shareFile({ fileName: part.fileName, mimeType: part.mimeType, data: part.data });
    return;
  }
  if ('data' in artifact) {
    await bridge.shareFile({ fileName: artifact.fileName, mimeType: artifact.mimeType, data: artifact.data });
    return;
  }
  if (externalBackup) await bridge.saveBackupToExternal({ fileName: artifact.fileName, data: artifact.blob });
  else await bridge.shareFile({ fileName: artifact.fileName, mimeType: 'application/zip', data: artifact.blob });
}

export async function exportNoteAndShare(
  noteId: string,
  format: Exclude<ExportFormat, 'zip'>,
  bridge: NativeBridge,
  options: NoteExportAllOptions = {},
): Promise<ExportArtifact> {
  const artifact = await exportNoteAs(noteId, format, options);
  const parts = format === 'png' ? collectImageParts(artifact) : [artifact];
  for (const part of parts) await bridge.shareFile({ fileName: part.fileName, mimeType: part.mimeType, data: part.data });
  return artifact;
}

export async function exportZipAndSaveExternal(
  bridge: NativeBridge,
  options: Parameters<typeof exportZipBackup>[0] & { saveToExternal?: boolean } = {},
) {
  const result = await exportZipBackup(options);
  if (options.saveToExternal === false) {
    await bridge.shareFile({ fileName: result.fileName, mimeType: 'application/zip', data: result.blob });
  } else {
    await bridge.saveBackupToExternal({ fileName: result.fileName, data: result.blob });
  }
  return result;
}

export type { ThemeMode };