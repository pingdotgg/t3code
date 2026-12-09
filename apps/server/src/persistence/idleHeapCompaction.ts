// @effect-diagnostics nodeBuiltinImport:off - explicit idle V8 heap compaction needs node:v8 and node:vm.
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import { compactActiveSqliteWriters } from "@t3tools/shared/nodeSqliteClient";

export const REAL_CLOCK_EPOCH_THRESHOLD_MS = 1_000_000_000_000;

const IDLE_WRITE_COMPACT_DELAY_MS = 4_000;
const IDLE_WRITE_COMPACT_MIN_WEIGHT = 4;

type V8Gc = (options?: {
  readonly type?: "major" | "minor" | undefined;
  readonly execution?: "sync" | "async" | undefined;
  readonly flavor?: "regular" | "last-resort" | undefined;
}) => void;

let cachedV8Gc: V8Gc | null | undefined;
let idleWriteCompactTimer: ReturnType<typeof setTimeout> | undefined;
let pendingWriteWeight = 0;
let providerBusyTurnsActive = false;
const preCompactCleanupListeners = new Set<() => void>();
const postWriteCompactListeners = new Set<() => void>();

// Reclaims V8 old/new space and pooled pages back to the OS once bursts settle idle.
export const compactV8HeapNow = (): void => {
  for (const listener of preCompactCleanupListeners) {
    try {
      listener();
    } catch {}
  }
  if (cachedV8Gc === undefined) {
    try {
      NodeV8.setFlagsFromString("--expose_gc");
      const candidate: unknown = NodeVM.runInNewContext("gc");
      cachedV8Gc = typeof candidate === "function" ? (candidate as V8Gc) : null;
    } catch {
      cachedV8Gc = null;
    }
  }
  if (cachedV8Gc === null) return;
  try {
    // Single last-resort major GC pass once bursts settle idle.
    cachedV8Gc({ type: "major", execution: "sync", flavor: "last-resort" });
  } catch {
    try {
      cachedV8Gc();
    } catch {
      // Ignore runtimes where explicit GC rejects options or is unavailable.
    }
  }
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
  if (idleWriteCompactTimer === undefined) return;
  clearTimeout(idleWriteCompactTimer);
  idleWriteCompactTimer = undefined;
};

const runIdleWriteCompaction = (): void => {
  idleWriteCompactTimer = undefined;
  if (providerBusyTurnsActive) return;
  if (pendingWriteWeight < IDLE_WRITE_COMPACT_MIN_WEIGHT) {
    pendingWriteWeight = 0;
    return;
  }
  const hadSubstantialWrites = pendingWriteWeight >= IDLE_WRITE_COMPACT_MIN_WEIGHT;
  pendingWriteWeight = 0;
  compactV8HeapNow();
  if (hadSubstantialWrites) {
    compactActiveSqliteWriters();
    for (const listener of postWriteCompactListeners) {
      try {
        listener();
      } catch {}
    }
  }
};

const scheduleIdleWriteCompaction = (): void => {
  clearIdleWriteCompactTimer();
  // @effect-diagnostics-next-line globalTimers:off -- One-shot debounced unref'd timer parks at 0 wakeups/s when idle.
  idleWriteCompactTimer = setTimeout(runIdleWriteCompaction, IDLE_WRITE_COMPACT_DELAY_MS);
  idleWriteCompactTimer.unref();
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
  pendingWriteWeight = Math.max(pendingWriteWeight, IDLE_WRITE_COMPACT_MIN_WEIGHT);
  if (providerBusyTurnsActive) return;
  scheduleIdleWriteCompaction();
};

export const isProviderBusyTurnsActive = (): boolean => providerBusyTurnsActive;

/**
 * Tracks active provider turns so write-burst compaction waits until streaming settles instead of
 * competing with in-flight turns.
 */
export const setProviderBusyTurnsActive = (active: boolean): void => {
  providerBusyTurnsActive = active;
  if (active) {
    clearIdleWriteCompactTimer();
  } else if (pendingWriteWeight >= IDLE_WRITE_COMPACT_MIN_WEIGHT) {
    scheduleIdleWriteCompaction();
  }
};

/**
 * Schedules a single debounced idle compaction after persistence write bursts (thread seeding,
 * replay, streaming flushes) settle. Skips TestClock epochs and stays completely parked when idle.
 */
export const notePersistenceWriteActivity = (nowMs: number, weight = 1): void => {
  if (nowMs < REAL_CLOCK_EPOCH_THRESHOLD_MS) return;
  pendingWriteWeight += weight;
  if (providerBusyTurnsActive) return;
  if (pendingWriteWeight < IDLE_WRITE_COMPACT_MIN_WEIGHT) return;
  scheduleIdleWriteCompaction();
};
