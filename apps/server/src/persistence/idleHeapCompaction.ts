import { runMajorGc } from "@t3tools/shared/exposedGc";
import { compactActiveSqliteWriters } from "@t3tools/shared/nodeSqliteClient";

export const REAL_CLOCK_EPOCH_THRESHOLD_MS = 1_000_000_000_000;

// A full GC pauses the event loop that also carries terminal output and remote clients, so it
// waits for real quiet (no client request, provider event, or write) and runs at most once a minute.
const IDLE_COMPACT_SETTLE_MS = 30_000;
const MIN_COMPACT_INTERVAL_MS = 60_000;
const IDLE_WRITE_COMPACT_MIN_WEIGHT = 4;

const idleCompactionState: {
  timer: ReturnType<typeof setTimeout> | undefined;
  pendingWriteWeight: number;
  providerBusyTurnsActive: boolean;
  lastActivityMs: number;
  lastCompactMs: number;
} = {
  timer: undefined,
  pendingWriteWeight: 0,
  providerBusyTurnsActive: false,
  lastActivityMs: Number.NEGATIVE_INFINITY,
  lastCompactMs: Number.NEGATIVE_INFINITY,
};
const preCompactCleanupListeners = new Set<() => void>();
const postWriteCompactListeners = new Set<() => void>();

// Reclaims V8 old/new space and pooled pages back to the OS once bursts settle idle.
const compactV8HeapNow = (): void => {
  const nowMs = performance.now();
  if (nowMs - idleCompactionState.lastCompactMs < MIN_COMPACT_INTERVAL_MS) return;
  idleCompactionState.lastCompactMs = nowMs;
  for (const listener of preCompactCleanupListeners) {
    try {
      listener();
    } catch {}
  }
  runMajorGc();
};

export const registerPreCompactCleanupListener = (listener: () => void): (() => void) => {
  preCompactCleanupListeners.add(listener);
  return () => {
    preCompactCleanupListeners.delete(listener);
  };
};

export const registerPostWriteCompactListener = (listener: () => void): (() => void) => {
  postWriteCompactListeners.add(listener);
  return () => {
    postWriteCompactListeners.delete(listener);
  };
};

const clearIdleWriteCompactTimer = (): void => {
  if (idleCompactionState.timer === undefined) return;
  clearTimeout(idleCompactionState.timer);
  idleCompactionState.timer = undefined;
};

const runIdleWriteCompaction = (): void => {
  idleCompactionState.timer = undefined;
  if (idleCompactionState.providerBusyTurnsActive) return;
  if (idleCompactionState.pendingWriteWeight < IDLE_WRITE_COMPACT_MIN_WEIGHT) {
    idleCompactionState.pendingWriteWeight = 0;
    return;
  }
  const nowMs = performance.now();
  const waitMs = Math.max(
    idleCompactionState.lastActivityMs + IDLE_COMPACT_SETTLE_MS - nowMs,
    idleCompactionState.lastCompactMs + MIN_COMPACT_INTERVAL_MS - nowMs,
  );
  if (waitMs > 0) {
    armIdleWriteCompactTimer(waitMs);
    return;
  }
  idleCompactionState.pendingWriteWeight = 0;
  compactV8HeapNow();
  compactActiveSqliteWriters();
  for (const listener of postWriteCompactListeners) {
    try {
      listener();
    } catch {}
  }
};

function armIdleWriteCompactTimer(delayMs: number): void {
  // @effect-diagnostics-next-line globalTimers:off -- One-shot unref'd timer parks at 0 wakeups/s when idle.
  idleCompactionState.timer = setTimeout(runIdleWriteCompaction, delayMs);
  idleCompactionState.timer.unref();
}

// An armed timer re-checks the quiet window when it fires, so activity never re-arms it.
const scheduleIdleWriteCompaction = (): void => {
  if (idleCompactionState.timer !== undefined) return;
  armIdleWriteCompactTimer(IDLE_COMPACT_SETTLE_MS);
};

/** Client requests and provider events push idle compaction back until the server is quiet. */
export const noteServerActivity = (): void => {
  idleCompactionState.lastActivityMs = performance.now();
};

/** Maintenance passes compact now only after the quiet window; otherwise the idle timer does it. */
export const compactV8HeapWhenQuiet = (): void => {
  if (
    !idleCompactionState.providerBusyTurnsActive &&
    performance.now() - idleCompactionState.lastActivityMs >= IDLE_COMPACT_SETTLE_MS
  ) {
    compactV8HeapNow();
    return;
  }
  idleCompactionState.pendingWriteWeight = Math.max(
    idleCompactionState.pendingWriteWeight,
    IDLE_WRITE_COMPACT_MIN_WEIGHT,
  );
  if (!idleCompactionState.providerBusyTurnsActive) scheduleIdleWriteCompaction();
};

export const cancelIdleHeapCompaction = (): void => {
  clearIdleWriteCompactTimer();
};

/**
 * Schedules the shared debounced idle compaction after turns or sessions settle.
 * Skips TestClock epochs and stays parked while busy turns are active.
 */
export const scheduleIdleHeapCompaction = (nowMs: number): void => {
  if (nowMs < REAL_CLOCK_EPOCH_THRESHOLD_MS) return;
  noteServerActivity();
  idleCompactionState.pendingWriteWeight = Math.max(
    idleCompactionState.pendingWriteWeight,
    IDLE_WRITE_COMPACT_MIN_WEIGHT,
  );
  if (idleCompactionState.providerBusyTurnsActive) return;
  scheduleIdleWriteCompaction();
};

export const isProviderBusyTurnsActive = (): boolean => idleCompactionState.providerBusyTurnsActive;

/**
 * Tracks active provider turns so write-burst compaction waits until streaming settles instead of
 * competing with in-flight turns.
 */
export const setProviderBusyTurnsActive = (active: boolean): void => {
  idleCompactionState.providerBusyTurnsActive = active;
  if (active) {
    clearIdleWriteCompactTimer();
  } else if (idleCompactionState.pendingWriteWeight >= IDLE_WRITE_COMPACT_MIN_WEIGHT) {
    scheduleIdleWriteCompaction();
  }
};

/**
 * Schedules a single debounced idle compaction after persistence write bursts (thread seeding,
 * replay, streaming flushes) settle. Skips TestClock epochs and stays completely parked when idle.
 */
export const notePersistenceWriteActivity = (nowMs: number, weight = 1): void => {
  if (nowMs < REAL_CLOCK_EPOCH_THRESHOLD_MS) return;
  noteServerActivity();
  idleCompactionState.pendingWriteWeight += weight;
  if (idleCompactionState.providerBusyTurnsActive) return;
  if (idleCompactionState.pendingWriteWeight < IDLE_WRITE_COMPACT_MIN_WEIGHT) return;
  scheduleIdleWriteCompaction();
};
