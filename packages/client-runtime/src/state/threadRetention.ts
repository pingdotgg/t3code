export interface ThreadRetention {
  readonly idleTtlMs: number;
  readonly resumeLruMax: number;
  // A run-long gap in saves leaves the cache stale if the OS kills a backgrounded app.
  readonly skipPersistWhileRunActive: boolean;
  // Mobile keeps full offline history; web and desktop save only the tail of huge threads.
  readonly trimPersistedSnapshots: boolean;
}

export const DEFAULT_THREAD_RETENTION: ThreadRetention = {
  idleTtlMs: 5 * 60_000,
  resumeLruMax: Number.POSITIVE_INFINITY,
  skipPersistWhileRunActive: false,
  trimPersistedSnapshots: false,
};
