import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const KERNEL32 = "t3-process-table-kernel32";
const TH32CS_SNAPPROCESS = 0x00000002;
// 64-bit PROCESSENTRY32W layout (x64 and arm64): dwSize@0, th32ProcessID@8,
// th32ParentProcessID@32, szExeFile[260]@44..564, 4-byte tail padding -> 568 bytes.
const PROCESSENTRY32W_BYTES = 568;
const PID_OFFSET = 8;
const PPID_OFFSET = 32;
const EXE_FILE_OFFSET = 44;
const EXE_FILE_END = EXE_FILE_OFFSET + 260 * 2;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsProcessTableEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
}

/** Lazily loads `ffi-rs` and opens kernel32 on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/process/windowsProcessTable/NativeBinding",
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

const isInvalidHandle = (handle: bigint): boolean =>
  handle === 0n || handle === -1n || handle === 0xffffffffffffffffn;

const closeHandle = (loaded: typeof import("ffi-rs"), handle: bigint): void => {
  try {
    loaded.load({
      library: KERNEL32,
      funcName: "CloseHandle",
      retType: loaded.DataType.I32,
      paramsType: [loaded.DataType.BigInt],
      paramsValue: [handle],
    });
  } catch {
    // Best-effort cleanup on an already-failed native path.
  }
};

const walkToolhelpSnapshot = (
  loaded: typeof import("ffi-rs"),
  handle: bigint,
): ReadonlyArray<WindowsProcessTableEntry> => {
  const { DataType, load } = loaded;
  const entryBuf = Buffer.alloc(PROCESSENTRY32W_BYTES);
  entryBuf.writeUInt32LE(PROCESSENTRY32W_BYTES, 0);
  const processes: Array<WindowsProcessTableEntry> = [];
  let ok = load({
    library: KERNEL32,
    funcName: "Process32FirstW",
    retType: DataType.I32,
    paramsType: [DataType.BigInt, DataType.U8Array],
    paramsValue: [handle, entryBuf],
  }) as number;
  while (ok !== 0) {
    const pid = entryBuf.readUInt32LE(PID_OFFSET);
    const ppid = entryBuf.readUInt32LE(PPID_OFFSET);
    let end = EXE_FILE_OFFSET;
    while (end + 1 < EXE_FILE_END && (entryBuf[end] !== 0 || entryBuf[end + 1] !== 0)) {
      end += 2;
    }
    const name = entryBuf.toString("utf16le", EXE_FILE_OFFSET, end);
    if (pid > 0) {
      processes.push({ pid, ppid, name });
    }
    ok = load({
      library: KERNEL32,
      funcName: "Process32NextW",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U8Array],
      paramsValue: [handle, entryBuf],
    }) as number;
  }
  return processes;
};

const readNativeSnapshot = (
  loaded: typeof import("ffi-rs"),
): Effect.Effect<ReadonlyArray<WindowsProcessTableEntry> | null> =>
  Effect.callback<ReadonlyArray<WindowsProcessTableEntry> | null>((resume) => {
    let cancelled = false;
    let pending: Promise<bigint>;
    try {
      pending = loaded.load({
        library: KERNEL32,
        funcName: "CreateToolhelp32Snapshot",
        retType: loaded.DataType.BigInt,
        paramsType: [loaded.DataType.U32, loaded.DataType.U32],
        paramsValue: [TH32CS_SNAPPROCESS, 0],
        runInNewThread: true,
      }) as Promise<bigint>;
    } catch {
      resume(Effect.succeed(null));
      return;
    }
    void pending.then(
      (handle) => {
        if (isInvalidHandle(handle)) {
          if (!cancelled) resume(Effect.succeed(null));
          return;
        }
        if (cancelled) {
          closeHandle(loaded, handle);
          return;
        }
        try {
          resume(Effect.succeed(walkToolhelpSnapshot(loaded, handle)));
        } catch {
          resume(Effect.succeed(null));
        } finally {
          closeHandle(loaded, handle);
        }
      },
      () => {
        if (!cancelled) resume(Effect.succeed(null));
      },
    );
    return Effect.sync(() => {
      cancelled = true;
    });
  });

/**
 * Reads the Windows process table via `CreateToolhelp32Snapshot` on a libuv worker thread
 * (avoiding main-thread stalls and PowerShell WMI startup). Returns null when FFI is unavailable.
 */
export const readWindowsProcessTableNative = Effect.fn("process.readWindowsProcessTableNative")(
  function* (): Effect.fn.Return<ReadonlyArray<WindowsProcessTableEntry> | null> {
    if ((yield* HostProcess.Platform) !== "win32") return null;
    const arch = yield* HostProcess.Architecture;
    if (arch !== "x64" && arch !== "arm64") return null;
    const native = yield* NativeBinding;
    if (native === null) return null;
    return yield* readNativeSnapshot(native);
  },
);
