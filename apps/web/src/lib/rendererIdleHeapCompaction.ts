const DEFAULT_RENDERER_IDLE_COMPACT_DELAY_MS = 15_000;
const RECENT_INTERACTION_QUIET_MS = 15_000;
const RENDERER_IDLE_COMPACT_EVENT = "t3:renderer-idle-compact";
const INTERACTION_EVENTS = ["keydown", "input", "pointerdown", "wheel"] as const;

type V8Gc = (options?: {
  readonly type?: "major" | "minor" | undefined;
  readonly execution?: "sync" | "async" | undefined;
  readonly flavor?: "regular" | "last-resort" | undefined;
}) => void | Promise<void>;

let compactTimerId: number | undefined;
let compactIdleId: number | undefined;
let lastInteractionAtMs = Number.NEGATIVE_INFINITY;
let streamingTurnsActive = false;
let pendingBurstWhileStreaming = false;
let interactionTrackingInstalled = false;
const preCompactCleanupListeners = new Set<() => void>();

/** Registers a synchronous cache trimmer invoked right before deep-idle V8 compaction. */
export function registerRendererPreCompactCleanupListener(listener: () => void): () => void {
  preCompactCleanupListeners.add(listener);
  return () => {
    preCompactCleanupListeners.delete(listener);
  };
}

function readExposedGc(): V8Gc | null {
  const candidate = (globalThis as { readonly gc?: unknown }).gc;
  return typeof candidate === "function" ? (candidate as V8Gc) : null;
}

function clearPendingIdleCallback(): void {
  if (compactIdleId === undefined) return;
  if (typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
    window.cancelIdleCallback(compactIdleId);
  }
  compactIdleId = undefined;
}

function clearPendingTimers(): void {
  if (compactTimerId !== undefined) {
    if (typeof window !== "undefined") {
      window.clearTimeout(compactTimerId);
    }
    compactTimerId = undefined;
  }
  clearPendingIdleCallback();
}

function compactRendererHeapNow(): void {
  for (const listener of preCompactCleanupListeners) {
    try {
      listener();
    } catch {
      // Never let one cache trimmer prevent subsequent cleanup or V8 compaction.
    }
  }
  if (typeof window !== "undefined") {
    try {
      // Flush Blink's memory cache (and notify desktop main) before V8 GC so released wrappers
      // and Oilpan references are reclaimed in the same compaction pass.
      window.dispatchEvent(new Event(RENDERER_IDLE_COMPACT_EVENT));
    } catch {
      // Ignore environments where synthetic window dispatch is unavailable.
    }
  }
  const gc = readExposedGc();
  if (gc !== null) {
    try {
      void gc({ type: "major", execution: "async" });
    } catch {
      try {
        gc();
      } catch {
        // Ignore runtimes where explicit GC rejects options or is unavailable.
      }
    }
  }
}

function armCompactTimer(delayMs: number): void {
  if (typeof window === "undefined") return;
  clearPendingTimers();
  compactTimerId = window.setTimeout(runScheduledCompaction, Math.max(0, delayMs));
}

function runScheduledCompaction(): void {
  compactTimerId = undefined;
  if (streamingTurnsActive) {
    pendingBurstWhileStreaming = true;
    return;
  }
  const sinceInteractionMs = performance.now() - lastInteractionAtMs;
  if (sinceInteractionMs < RECENT_INTERACTION_QUIET_MS) {
    armCompactTimer(
      Math.max(250, Math.ceil(RECENT_INTERACTION_QUIET_MS - sinceInteractionMs) + 50),
    );
    return;
  }
  const execute = (): void => {
    clearPendingTimers();
    if (streamingTurnsActive) {
      pendingBurstWhileStreaming = true;
      return;
    }
    const quietMs = performance.now() - lastInteractionAtMs;
    if (quietMs < RECENT_INTERACTION_QUIET_MS) {
      armCompactTimer(Math.max(250, Math.ceil(RECENT_INTERACTION_QUIET_MS - quietMs) + 50));
      return;
    }
    compactRendererHeapNow();
  };
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    compactIdleId = window.requestIdleCallback(execute);
  } else if (typeof window !== "undefined") {
    compactTimerId = window.setTimeout(execute, 0);
  }
}

const onUserInteraction = (): void => {
  lastInteractionAtMs = performance.now();
  // Defer any queued idle callback past the interaction window so typing and scrolling never jank.
  if (compactIdleId !== undefined) {
    clearPendingIdleCallback();
    if (!streamingTurnsActive) {
      armCompactTimer(RECENT_INTERACTION_QUIET_MS);
    }
  }
};

function ensureInteractionTracking(): void {
  if (interactionTrackingInstalled || typeof window === "undefined") return;
  interactionTrackingInstalled = true;
  for (const eventName of INTERACTION_EVENTS) {
    window.addEventListener(eventName, onUserInteraction, { capture: true, passive: true });
  }
}

/** Tracks whether any thread is streaming so compaction never runs during active turns. */
export function setRendererStreamingTurnsActive(active: boolean): void {
  ensureInteractionTracking();
  const wasActive = streamingTurnsActive;
  streamingTurnsActive = active;
  if (active) {
    clearPendingTimers();
    pendingBurstWhileStreaming = true;
    return;
  }
  if (wasActive || pendingBurstWhileStreaming) {
    pendingBurstWhileStreaming = false;
    scheduleRendererIdleHeapCompaction(DEFAULT_RENDERER_IDLE_COMPACT_DELAY_MS);
  }
}

/** Debounces one-shot idle compaction after thread bursts, switches, or settled turns. */
export function noteRendererBurstActivity(
  delayMs: number = DEFAULT_RENDERER_IDLE_COMPACT_DELAY_MS,
): void {
  ensureInteractionTracking();
  if (streamingTurnsActive) {
    pendingBurstWhileStreaming = true;
    return;
  }
  scheduleRendererIdleHeapCompaction(delayMs);
}

/** Schedules a single one-shot V8 compaction once the renderer has been deeply idle. */
export function scheduleRendererIdleHeapCompaction(
  delayMs: number = DEFAULT_RENDERER_IDLE_COMPACT_DELAY_MS,
): void {
  if (typeof window === "undefined") return;
  ensureInteractionTracking();
  if (streamingTurnsActive) {
    pendingBurstWhileStreaming = true;
    return;
  }
  armCompactTimer(Math.max(DEFAULT_RENDERER_IDLE_COMPACT_DELAY_MS, delayMs));
}

/** Cancels any pending one-shot renderer idle compaction. */
export function cancelRendererIdleHeapCompaction(): void {
  clearPendingTimers();
  pendingBurstWhileStreaming = false;
}
