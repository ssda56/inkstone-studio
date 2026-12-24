import { create } from 'zustand';
import type { SnapshotReason } from '@/platform/types';
import { getNoteMetrics } from '@/core/metrics';
import { vaultService } from '@/core/vaultService';
import { recordDiagnostic } from '@/platform/diagnostics';
import { getErrorCode, getErrorMessage } from './errors';

/** Snapshot list metadata only. Snapshot bodies are fetched on demand by the sheet, never stored here. */
export interface SnapshotSummary {
  id: string;
  noteId: string;
  reason: SnapshotReason;
  createdAt: number;
  contentHash: string;
  wordCount: number;
  readingMinutes: number;
}

export type HistoryBusyAction = 'manual' | 'rollback' | 'delete' | null;

interface HistoryState {
  noteId: string | null;
  snapshots: SnapshotSummary[];
  loading: boolean;
  error: string | null;
  busyAction: HistoryBusyAction;
  loadSnapshots: (noteId: string) => Promise<void>;
  createManualSnapshot: (noteId: string) => Promise<void>;
  rollbackToSnapshot: (noteId: string, snapshotId: string) => Promise<void>;
  deleteSnapshot: (snapshotId: string) => Promise<void>;
  reset: () => void;
}

let loadSeq = 0;
const INITIAL = { noteId: null, snapshots: [] as SnapshotSummary[], loading: false, error: null, busyAction: null as HistoryBusyAction };

export const useHistoryStore = create<HistoryState>((set, get) => ({
  ...INITIAL,

  loadSnapshots: async (noteId) => {
    const seq = ++loadSeq;
    set({ noteId, loading: true, error: null });
    try {
      const records = await vaultService.listSnapshots(noteId);
      if (seq !== loadSeq) return;
      const snapshots: SnapshotSummary[] = records
        .map((record) => {
          const metrics = getNoteMetrics(record.content);
          return {
            id: record.id,
            noteId: record.noteId,
            reason: record.reason,
            createdAt: record.createdAt,
            contentHash: record.contentHash,
            wordCount: metrics.wordCount,
            readingMinutes: metrics.readingMinutes,
          };
        })
        .sort((a, b) => b.createdAt - a.createdAt);
      set({ snapshots, loading: false });
    } catch (error) {
      if (seq !== loadSeq) return;
      await recordDiagnostic('error', 'saver', `snapshot list failed code=${getErrorCode(error)}`);
      set({ loading: false, error: getErrorMessage(error, '读取历史快照失败') });
    }
  },

  createManualSnapshot: async (noteId) => {
    set({ busyAction: 'manual', error: null });
    try {
      await vaultService.createSnapshot(noteId, 'manual');
      await get().loadSnapshots(noteId);
    } catch (error) {
      await recordDiagnostic('error', 'saver', `snapshot create failed code=${getErrorCode(error)}`);
      set({ error: getErrorMessage(error, '创建快照失败') });
      throw error;
    } finally {
      set({ busyAction: null });
    }
  },

  rollbackToSnapshot: async (noteId, snapshotId) => {
    set({ busyAction: 'rollback', error: null });
    try {
      await vaultService.rollbackToSnapshot(noteId, snapshotId);
      await get().loadSnapshots(noteId);
    } catch (error) {
      await recordDiagnostic('error', 'saver', `snapshot rollback failed code=${getErrorCode(error)}`);
      set({ error: getErrorMessage(error, '回滚失败，当前正文未丢失') });
      throw error;
    } finally {
      set({ busyAction: null });
    }
  },

  deleteSnapshot: async (snapshotId) => {
    set({ busyAction: 'delete', error: null });
    try {
      await vaultService.deleteSnapshot(snapshotId);
      const noteId = get().noteId;
      if (noteId) await get().loadSnapshots(noteId);
    } catch (error) {
      await recordDiagnostic('error', 'saver', `snapshot delete failed code=${getErrorCode(error)}`);
      set({ error: getErrorMessage(error, '删除快照失败') });
      throw error;
    } finally {
      set({ busyAction: null });
    }
  },

  reset: () => {
    loadSeq += 1;
    set({ ...INITIAL });
  },
}));
