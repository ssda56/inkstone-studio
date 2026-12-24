/** Imperative bridge handed to workspace sheets so every body change goes through the one editor/coordinator pair. */
export interface WorkspaceApi {
  noteId: string;
  /**
   * Serialize a vault external mutation under the shared UI mutex: wait its turn,
   * flush CM6 and flushAll pending notes, refuse unsettled work, lock the editor
   * while the task runs, then reconcile CM6/reading from coordinator truth.
   */
  runExternal: <T>(task: () => Promise<T>) => Promise<T>;
  refreshMeta: () => Promise<void>;
  getLiveContent: () => Promise<string>;
  /** Select a range in the editor. Returns false while in pure reading mode. */
  locateRange: (from: number, to: number) => boolean;
  /** Jump to an outline heading in either edit or reading mode. */
  locateOutlineHeading: (from: number, index: number) => void;
  exitToLibrary: () => Promise<void>;
}
