import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const KERNEL32 = "t3-process-table-kernel32";
const NTDLL = "t3-process-table-ntdll";
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_BASIC_INFORMATION_BYTES = 48;
const INITIAL_PID_CAPACITY = 4096;
const MAX_ENUM_ATTEMPTS = 5;
const IMAGE_NAME_INITIAL_CHARS = 4096;
const IMAGE_NAME_MAX_CHARS = 32_768;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsProcessTableEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
}

/** Lazily loads `ffi-rs` and opens kernel32/ntdll on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/process/windowsProcessTable/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: KERNEL32, path: "kernel32.dll" });
        loaded.open({ library: NTDLL, path: "ntdll.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

const isInvalidHandle = (handle: bigint): boolean =>
  handle === 0n || handle === -1n || handle === 0xffffffffffffffffn;

const queryImageBaseName = (
  load: typeof import("ffi-rs").load,
  DataType: typeof import("ffi-rs").DataType,
  handle: bigint,
  initialBuf: Buffer,
  sizeBuf: Buffer,
): string | null => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const buf = attempt === 0 ? initialBuf : Buffer.allocUnsafe(IMAGE_NAME_MAX_CHARS * 2);
    const capChars = buf.length >>> 1;
    sizeBuf.writeUInt32LE(capChars, 0);
    const ok = load({
      library: KERNEL32,
      funcName: "QueryFullProcessImageNameW",
      retType: DataType.I32,
      paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U8Array],
      paramsValue: [handle, 0, buf, sizeBuf],
    }) as number;
    if (ok !== 0) {
      const len = sizeBuf.readUInt32LE(0);
      if (len === 0 || len > capChars) return null;
      const fullPath = buf.toString("utf16le", 0, len * 2);
      const slashIndex = Math.max(fullPath.lastIndexOf("\\"), fullPath.lastIndexOf("/"));
      return slashIndex >= 0 ? fullPath.slice(slashIndex + 1) : fullPath;
    }
  }
  return null;
};

const readNativeWindowsProcessTable = (
  loaded: typeof import("ffi-rs"),
): ReadonlyArray<WindowsProcessTableEntry> | null => {
  try {
    const { DataType, load } = loaded;
    const bytesReturned = Buffer.allocUnsafe(4);
    let capacity = INITIAL_PID_CAPACITY;
    let pidsBuf: Buffer | null = null;
    let pidCount = -1;

    for (let attempt = 0; attempt < MAX_ENUM_ATTEMPTS; attempt++) {
      const buf = Buffer.allocUnsafe(capacity * 4);
      const ok = load({
        library: KERNEL32,
        funcName: "K32EnumProcesses",
        retType: DataType.I32,
        paramsType: [DataType.U8Array, DataType.U32, DataType.U8Array],
        paramsValue: [buf, buf.length, bytesReturned],
      }) as number;
      if (ok === 0) return null;
      const gotBytes = bytesReturned.readUInt32LE(0);
      if (gotBytes < buf.length) {
        pidsBuf = buf;
        pidCount = gotBytes >>> 2;
        break;
      }
      capacity *= 2;
    }
    // Reject truncated process lists so callers fall back instead of marking terminals idle.
    if (pidsBuf === null || pidCount <= 0) return null;

    const infoBuf = Buffer.allocUnsafe(PROCESS_BASIC_INFORMATION_BYTES);
    const retBuf = Buffer.allocUnsafe(4);
    const nameBuf = Buffer.allocUnsafe(IMAGE_NAME_INITIAL_CHARS * 2);
    const sizeBuf = Buffer.allocUnsafe(4);
    const processes: Array<WindowsProcessTableEntry> = [];
    const seen = new Set<number>();

    for (let i = 0; i < pidCount; i++) {
      const pid = pidsBuf.readUInt32LE(i * 4);
      if (pid <= 0 || seen.has(pid)) continue;
      seen.add(pid);
      const handle = load({
        library: KERNEL32,
        funcName: "OpenProcess",
        retType: DataType.BigInt,
        paramsType: [DataType.U32, DataType.I32, DataType.U32],
        paramsValue: [PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
      }) as bigint;
      if (isInvalidHandle(handle)) continue;
      try {
        const status = load({
          library: NTDLL,
          funcName: "NtQueryInformationProcess",
          retType: DataType.I32,
          paramsType: [
            DataType.BigInt,
            DataType.I32,
            DataType.U8Array,
            DataType.U32,
            DataType.U8Array,
          ],
          paramsValue: [handle, 0, infoBuf, PROCESS_BASIC_INFORMATION_BYTES, retBuf],
        }) as number;
        if (status !== 0) continue;
        const ppid = Number(infoBuf.readBigUInt64LE(40));
        if (!Number.isSafeInteger(ppid) || ppid < 0) continue;
        const name = queryImageBaseName(load, DataType, handle, nameBuf, sizeBuf);
        if (name === null) continue;
        processes.push({ pid, ppid, name });
      } finally {
        load({
          library: KERNEL32,
          funcName: "CloseHandle",
          retType: DataType.I32,
          paramsType: [DataType.BigInt],
          paramsValue: [handle],
        });
      }
    }
    return processes.length === 0 ? null : processes;
  } catch {
    return null;
  }
};

/**
 * Reads user-accessible Windows processes (`pid`, `ppid`, image name) via synchronous FFI
 * (`K32EnumProcesses` + `NtQueryInformationProcess` + `QueryFullProcessImageNameW`).
 * Returns null when FFI is unavailable or fails so callers can fall back to PowerShell.
 */
export const readWindowsProcessTableNative = Effect.fn("process.readWindowsProcessTableNative")(
  function* (): Effect.fn.Return<ReadonlyArray<WindowsProcessTableEntry> | null> {
    if ((yield* HostProcess.Platform) !== "win32") return null;
    const arch = yield* HostProcess.Architecture;
    if (arch !== "x64" && arch !== "arm64") return null;
    const native = yield* NativeBinding;
    return native === null ? null : readNativeWindowsProcessTable(native);
  },
);
