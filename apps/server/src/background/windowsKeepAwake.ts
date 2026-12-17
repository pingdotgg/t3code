import * as NodeModule from "node:module";

import * as HostProcess from "@t2code/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const KERNEL32 = "t3-keep-awake-kernel32";

export const ES_CONTINUOUS = 0x80000000;
const ES_SYSTEM_REQUIRED = 0x00000001;
export const ES_CONTINUOUS_SYSTEM_REQUIRED = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** Lazily loads `ffi-rs` and opens kernel32 on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "@t2code/cli/background/windowsKeepAwake/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: KERNEL32, path: "kernel32.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

const setThreadExecutionState = (loaded: typeof import("ffi-rs"), flags: number): boolean => {
  try {
    const previous = loaded.load({
      library: KERNEL32,
      funcName: "SetThreadExecutionState",
      retType: loaded.DataType.U32,
      paramsType: [loaded.DataType.U32],
      paramsValue: [flags >>> 0],
    }) as number;
    return typeof previous === "number" && previous >>> 0 !== 0;
  } catch {
    return false;
  }
};

/**
 * Holds a Windows sleep inhibitor on the current OS thread via `kernel32.dll!SetThreadExecutionState`
 * until the fiber is interrupted, then clears `ES_SYSTEM_REQUIRED` in its finalizer.
 * Returns `false` if unavailable or rejected by Win32 so the caller can fall back to PowerShell.
 */
export const holdWindowsSleepInhibitorNative = Effect.fn(
  "background.holdWindowsSleepInhibitorNative",
)(function* (): Effect.fn.Return<boolean> {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  const binding = yield* NativeBinding;
  if (binding === null) return false;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const acquired = yield* Effect.acquireRelease(
        Effect.sync(() => setThreadExecutionState(binding, ES_CONTINUOUS_SYSTEM_REQUIRED)),
        (ok) =>
          ok
            ? Effect.sync(() => {
                setThreadExecutionState(binding, ES_CONTINUOUS);
              }).pipe(Effect.andThen(Effect.logInfo("keep-awake released sleep inhibitor")))
            : Effect.void,
      );
      if (!acquired) return false;
      yield* Effect.logInfo("keep-awake holding sleep inhibitor", { mode: "native" });
      return yield* Effect.never;
    }),
  );
});
