// @effect-diagnostics nodeBuiltinImport:off - explicit idle V8 heap compaction needs node:v8 and node:vm.
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";

export const DESKTOP_IDLE_COMPACT_CHANNEL = "t3:desktop:idle-compact";

const DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS = 20_000;
const MIN_MAIN_COMPACT_COOLDOWN_MS = 60_000;

type V8Gc = (options?: {
  readonly type?: "major" | "minor" | undefined;
  readonly execution?: "sync" | "async" | undefined;
  readonly flavor?: "regular" | "last-resort" | undefined;
}) => void;

let cachedV8Gc: V8Gc | null | undefined;
let cachedLinuxMallocTrim: Promise<(() => void) | null> | undefined;
let mainIdleCompactTimer: ReturnType<typeof setTimeout> | undefined;
let mainBootSettled = false;
let lastMainIpcActivityAtMs = 0;
let lastMainCompactAtMs = 0;

function isElectronMainRuntime(): boolean {
  return typeof process !== "undefined" && typeof process.versions?.electron === "string";
}

function loadLinuxMallocTrim(): Promise<(() => void) | null> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Best-effort native glibc trim in Electron main.
  if (process.platform !== "linux") return Promise.resolve(null);
  return (cachedLinuxMallocTrim ??= import("ffi-rs")
    .then(({ DataType, load, open }) => {
      const library = "t3-linux-glibc-malloc-trim";
      open({ library, path: "libc.so.6" });
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Best-effort native glibc trim in Electron main.
      const arch = process.arch;
      const is64Bit =
        arch === "x64" ||
        arch === "arm64" ||
        arch === "ppc64" ||
        arch === "s390x" ||
        arch === "riscv64";
      return () => {
        try {
          load({
            library,
            funcName: "malloc_trim",
            retType: DataType.I32,
            paramsType: [is64Bit ? DataType.BigInt : DataType.U32],
            paramsValue: [is64Bit ? 0n : 0],
          });
        } catch {
          // Ignore libc implementations without malloc_trim (e.g., musl).
        }
      };
    })
    .catch(() => null));
}

function trimLinuxNativeHeapBestEffort(): void {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Best-effort native glibc trim in Electron main.
  if (process.platform !== "linux") return;
  void loadLinuxMallocTrim().then((trim) => {
    trim?.();
  });
}

function compactMainV8HeapNow(): void {
  if (!isElectronMainRuntime()) return;
  clearMainIdleCompactTimer();
  lastMainCompactAtMs = performance.now();
  if (cachedV8Gc === undefined) {
    try {
      NodeV8.setFlagsFromString("--expose_gc");
      const candidate: unknown = NodeVM.runInNewContext("gc");
      cachedV8Gc = typeof candidate === "function" ? (candidate as V8Gc) : null;
    } catch {
      cachedV8Gc = null;
    }
  }
  if (cachedV8Gc !== null) {
    try {
      cachedV8Gc({ type: "major", execution: "sync", flavor: "regular" });
    } catch {
      try {
        cachedV8Gc();
      } catch {
        // Ignore runtimes where explicit GC rejects options or is unavailable.
      }
    }
  }
  lastMainCompactAtMs = performance.now();
  // Return freed glibc heap arenas back to the OS on Linux after V8 releases its pages.
  trimLinuxNativeHeapBestEffort();
}

function clearMainIdleCompactTimer(): void {
  if (mainIdleCompactTimer === undefined) return;
  clearTimeout(mainIdleCompactTimer);
  mainIdleCompactTimer = undefined;
}

function armMainIdleCompactTimer(delayMs: number, enforceQuietWindow: boolean): void {
  clearMainIdleCompactTimer();
  // @effect-diagnostics-next-line globalTimers:off -- One-shot debounced unref'd timer parks at 0 wakeups/s when idle.
  mainIdleCompactTimer = setTimeout(
    () => {
      mainIdleCompactTimer = undefined;
      if (enforceQuietWindow) {
        if (lastMainCompactAtMs > 0 && lastMainIpcActivityAtMs <= lastMainCompactAtMs) {
          return;
        }
        const now = performance.now();
        const quietElapsed = now - lastMainIpcActivityAtMs;
        if (quietElapsed < DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS) {
          armMainIdleCompactTimer(DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS - quietElapsed, true);
          return;
        }
        const cooldownRemaining = MIN_MAIN_COMPACT_COOLDOWN_MS - (now - lastMainCompactAtMs);
        if (lastMainCompactAtMs > 0 && cooldownRemaining > 0) {
          armMainIdleCompactTimer(cooldownRemaining, true);
          return;
        }
      }
      compactMainV8HeapNow();
    },
    Math.max(0, delayMs),
  );
  mainIdleCompactTimer.unref();
}

/** Enables post-IPC idle compaction once initial window load and deferred boot setup settle. */
export function markMainBootSettled(): void {
  if (!isElectronMainRuntime()) return;
  mainBootSettled = true;
}

/** Debounces a single one-shot main-process V8 compaction after genuine IPC quiet settles. */
export function noteMainIpcActivity(): void {
  if (!mainBootSettled || !isElectronMainRuntime()) return;
  const now = performance.now();
  lastMainIpcActivityAtMs = now;
  // Avoid churning timers on every IPC call; an armed timer checks lastMainIpcActivityAtMs when it wakes.
  if (mainIdleCompactTimer !== undefined) return;
  const cooldownRemaining =
    lastMainCompactAtMs > 0
      ? Math.max(0, MIN_MAIN_COMPACT_COOLDOWN_MS - (now - lastMainCompactAtMs))
      : 0;
  armMainIdleCompactTimer(Math.max(DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS, cooldownRemaining), true);
}

/** Schedules a single unref'd one-shot V8 heap compaction in Electron's main process. */
export function scheduleMainIdleHeapCompaction(
  delayMs: number = DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS,
): void {
  if (!isElectronMainRuntime()) return;
  const now = performance.now();
  // Skip redundant compaction inside the cooldown window when no new IPC ran since the last pass.
  if (
    lastMainCompactAtMs > 0 &&
    lastMainIpcActivityAtMs <= lastMainCompactAtMs &&
    now - lastMainCompactAtMs < MIN_MAIN_COMPACT_COOLDOWN_MS
  ) {
    clearMainIdleCompactTimer();
    return;
  }
  armMainIdleCompactTimer(delayMs, false);
}

/** Cancels any pending main-process idle compaction during shutdown. */
export function cancelMainIdleHeapCompaction(): void {
  clearMainIdleCompactTimer();
  mainBootSettled = false;
  lastMainIpcActivityAtMs = 0;
  lastMainCompactAtMs = 0;
}
