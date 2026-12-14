import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const KERNEL32 = "t3-process-name-kernel32";
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const IMAGE_NAME_INITIAL_CHARS = 4096;
const IMAGE_NAME_MAX_CHARS = 32_768;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** Lazily loads `ffi-rs` and opens kernel32 on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/process/windowsProcessNames/NativeBinding",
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

const normalizeImageName = (fullPath: string): string | null => {
  const slashIndex = Math.max(fullPath.lastIndexOf("\\"), fullPath.lastIndexOf("/"));
  const base = (slashIndex >= 0 ? fullPath.slice(slashIndex + 1) : fullPath).trim();
  const stripped = base.replace(/\.exe$/i, "");
  return stripped.length > 0 ? stripped : null;
};

const queryFullImageName = (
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
      return normalizeImageName(buf.toString("utf16le", 0, len * 2));
    }
  }
  return null;
};

const readNativeWindowsProcessNames = (
  loaded: typeof import("ffi-rs"),
  pids: ReadonlyArray<number>,
): ReadonlyMap<number, string> => {
  try {
    const { DataType, load } = loaded;
    const initialBuf = Buffer.allocUnsafe(IMAGE_NAME_INITIAL_CHARS * 2);
    const sizeBuf = Buffer.allocUnsafe(4);
    const names = new Map<number, string>();
    const seen = new Set<number>();

    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
      seen.add(pid);
      const handle = load({
        library: KERNEL32,
        funcName: "OpenProcess",
        retType: DataType.BigInt,
        paramsType: [DataType.U32, DataType.I32, DataType.U32],
        paramsValue: [PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
      }) as bigint;
      if (handle === 0n || handle === -1n || handle === 0xffffffffffffffffn) continue;
      try {
        const name = queryFullImageName(load, DataType, handle, initialBuf, sizeBuf);
        if (name !== null) names.set(pid, name);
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
    return names;
  } catch {
    return new Map();
  }
};

/**
 * Resolves Windows process image names (without `.exe`) in-process via `QueryFullProcessImageNameW`.
 * PIDs that cannot be opened (elevated/protected, exited, or non-Windows) are omitted so callers
 * can fall back to `tasklist.exe`.
 */
export const readWindowsProcessNamesNative = Effect.fn("process.readWindowsProcessNamesNative")(
  function* (pids: ReadonlyArray<number>): Effect.fn.Return<ReadonlyMap<number, string>> {
    if (pids.length === 0) return new Map();
    if ((yield* HostProcess.Platform) !== "win32") return new Map();
    const arch = yield* HostProcess.Architecture;
    if (arch !== "x64" && arch !== "arm64") return new Map();
    const native = yield* NativeBinding;
    return native === null ? new Map() : readNativeWindowsProcessNames(native, pids);
  },
);
