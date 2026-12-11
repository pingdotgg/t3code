import { runMajorGc } from "@t3tools/shared/exposedGc";

export const DESKTOP_IDLE_COMPACT_CHANNEL = "t3:desktop:idle-compact";

const DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS = 20_000;
const MIN_MAIN_COMPACT_COOLDOWN_MS = 60_000;

let cachedLinuxMallocTrim: Promise<(() => void) | null> | undefined;
const mainCompactionState: {
  timer: ReturnType<typeof setTimeout> | undefined;
  bootSettled: boolean;
  lastIpcActivityAtMs: number;
  lastCompactAtMs: number;
} = {
  timer: undefined,
  bootSettled: false,
  lastIpcActivityAtMs: Number.NEGATIVE_INFINITY,
  lastCompactAtMs: 0,
};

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
  mainCompactionState.lastCompactAtMs = performance.now();
  runMajorGc();
  mainCompactionState.lastCompactAtMs = performance.now();
  // Return freed glibc heap arenas back to the OS on Linux after V8 releases its pages.
  trimLinuxNativeHeapBestEffort();
}

function clearMainIdleCompactTimer(): void {
  if (mainCompactionState.timer === undefined) return;
  clearTimeout(mainCompactionState.timer);
  mainCompactionState.timer = undefined;
}

function armMainIdleCompactTimer(
  delayMs: number,
  options: { readonly enforceQuietWindow: boolean; readonly requireNewIpcActivity: boolean },
): void {
  clearMainIdleCompactTimer();
  // @effect-diagnostics-next-line globalTimers:off -- One-shot debounced unref'd timer parks at 0 wakeups/s when idle.
  mainCompactionState.timer = setTimeout(
    () => {
      mainCompactionState.timer = undefined;
      if (options.enforceQuietWindow) {
        if (
          options.requireNewIpcActivity &&
          mainCompactionState.lastCompactAtMs > 0 &&
          mainCompactionState.lastIpcActivityAtMs <= mainCompactionState.lastCompactAtMs
        ) {
          return;
        }
        const now = performance.now();
        const quietElapsed = now - mainCompactionState.lastIpcActivityAtMs;
        if (quietElapsed < DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS) {
          armMainIdleCompactTimer(DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS - quietElapsed, options);
          return;
        }
        const cooldownRemaining =
          MIN_MAIN_COMPACT_COOLDOWN_MS - (now - mainCompactionState.lastCompactAtMs);
        if (mainCompactionState.lastCompactAtMs > 0 && cooldownRemaining > 0) {
          armMainIdleCompactTimer(cooldownRemaining, options);
          return;
        }
      }
      compactMainV8HeapNow();
    },
    Math.max(0, delayMs),
  );
  mainCompactionState.timer.unref();
}

/** Enables post-IPC idle compaction once initial window load and deferred boot setup settle. */
export function markMainBootSettled(): void {
  if (!isElectronMainRuntime()) return;
  mainCompactionState.bootSettled = true;
}

/** Debounces a single one-shot main-process V8 compaction after genuine IPC quiet settles. */
export function noteMainIpcActivity(): void {
  if (!mainCompactionState.bootSettled || !isElectronMainRuntime()) return;
  const now = performance.now();
  mainCompactionState.lastIpcActivityAtMs = now;
  // Avoid churning timers on every IPC call; an armed timer checks lastIpcActivityAtMs when it wakes.
  if (mainCompactionState.timer !== undefined) return;
  const cooldownRemaining =
    mainCompactionState.lastCompactAtMs > 0
      ? Math.max(0, MIN_MAIN_COMPACT_COOLDOWN_MS - (now - mainCompactionState.lastCompactAtMs))
      : 0;
  armMainIdleCompactTimer(Math.max(DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS, cooldownRemaining), {
    enforceQuietWindow: true,
    requireNewIpcActivity: true,
  });
}

/** Schedules a single unref'd one-shot V8 heap compaction in Electron's main process. */
export function scheduleMainIdleHeapCompaction(
  delayMs: number = DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS,
): void {
  if (!isElectronMainRuntime()) return;
  const now = performance.now();
  // Skip redundant compaction inside the cooldown window when no new IPC ran since the last pass.
  if (
    mainCompactionState.lastCompactAtMs > 0 &&
    mainCompactionState.lastIpcActivityAtMs <= mainCompactionState.lastCompactAtMs &&
    now - mainCompactionState.lastCompactAtMs < MIN_MAIN_COMPACT_COOLDOWN_MS
  ) {
    clearMainIdleCompactTimer();
    return;
  }
  const quietRemaining = Math.max(
    0,
    DEFAULT_MAIN_IDLE_COMPACT_DELAY_MS - (now - mainCompactionState.lastIpcActivityAtMs),
  );
  const cooldownRemaining =
    mainCompactionState.lastCompactAtMs > 0
      ? Math.max(0, MIN_MAIN_COMPACT_COOLDOWN_MS - (now - mainCompactionState.lastCompactAtMs))
      : 0;
  armMainIdleCompactTimer(Math.max(delayMs, quietRemaining, cooldownRemaining), {
    enforceQuietWindow: true,
    requireNewIpcActivity: false,
  });
}

/** Cancels any pending main-process idle compaction during shutdown. */
export function cancelMainIdleHeapCompaction(): void {
  clearMainIdleCompactTimer();
  mainCompactionState.bootSettled = false;
  mainCompactionState.lastIpcActivityAtMs = Number.NEGATIVE_INFINITY;
  mainCompactionState.lastCompactAtMs = 0;
}
