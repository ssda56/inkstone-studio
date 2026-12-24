/**
 * One FIFO mutex for every external mutation that can touch the vault from the UI
 * (find/replace, tags, rename, move, rollback, history deletion, vault GC).
 * Tasks run one at a time so a second destructive action can never interleave with
 * an in-flight save/GC transaction.
 */
export class ExternalMutex {
  private tail: Promise<void> = Promise.resolve();
  private activeCount = 0;

  get busy(): boolean {
    return this.activeCount > 0;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    return previous.then(async () => {
      this.activeCount += 1;
      try {
        return await task();
      } finally {
        this.activeCount -= 1;
        release();
      }
    });
  }
}

export const vaultExternalMutex = new ExternalMutex();
