import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const KERNEL32 = "t3-fixed-drives-kernel32";
const DRIVE_FIXED = 3;
const VOLUME_NAME_MAX_CHARS = 261;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsFixedDrive {
  readonly mount: string;
  readonly label: string;
}

/** Lazily loads `ffi-rs` and opens kernel32 on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/resourceTelemetry/windowsFixedDrives/NativeBinding",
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

const readNativeWindowsFixedDrives = (
  loaded: typeof import("ffi-rs"),
): ReadonlyArray<WindowsFixedDrive> | null => {
  try {
    const { DataType, load } = loaded;
    const mask = load({
      library: KERNEL32,
      funcName: "GetLogicalDrives",
      retType: DataType.U32,
      paramsType: [],
      paramsValue: [],
    }) as number;
    if (!Number.isFinite(mask) || mask === 0) return null;

    const volumeNameBuf = Buffer.alloc(VOLUME_NAME_MAX_CHARS * 2);
    const drives: Array<WindowsFixedDrive> = [];
    let fixedDriveCount = 0;

    for (let index = 0; index < 26; index++) {
      if ((mask & (1 << index)) === 0) continue;
      const letter = String.fromCharCode(65 + index);
      const rootBuf = Buffer.from(`${letter}:\\\0`, "utf16le");
      const driveType = load({
        library: KERNEL32,
        funcName: "GetDriveTypeW",
        retType: DataType.U32,
        paramsType: [DataType.U8Array],
        paramsValue: [rootBuf],
      }) as number;
      if (driveType !== DRIVE_FIXED) continue;
      fixedDriveCount++;

      volumeNameBuf.fill(0);
      const ok = load({
        library: KERNEL32,
        funcName: "GetVolumeInformationW",
        retType: DataType.I32,
        paramsType: [
          DataType.U8Array,
          DataType.U8Array,
          DataType.U32,
          DataType.BigInt,
          DataType.BigInt,
          DataType.BigInt,
          DataType.BigInt,
          DataType.U32,
        ],
        paramsValue: [rootBuf, volumeNameBuf, VOLUME_NAME_MAX_CHARS, 0n, 0n, 0n, 0n, 0],
      }) as number;
      if (ok === 0) continue;

      let length = 0;
      while (length < VOLUME_NAME_MAX_CHARS && volumeNameBuf.readUInt16LE(length * 2) !== 0) {
        length++;
      }
      const label = volumeNameBuf.toString("utf16le", 0, length * 2).trim();
      drives.push({ mount: `${letter}:\\`, label });
    }

    if (fixedDriveCount > 0 && drives.length === 0) return null;
    return drives;
  } catch {
    return null;
  }
};

/**
 * Discovers ready Windows fixed drives and volume labels in-process via `kernel32.dll`
 * (`GetLogicalDrives`, `GetDriveTypeW`, `GetVolumeInformationW`).
 * Returns `null` when unavailable or on error so callers can fall back to PowerShell.
 */
export const readWindowsFixedDrivesNative = Effect.fn(
  "resourceTelemetry.readWindowsFixedDrivesNative",
)(function* (): Effect.fn.Return<ReadonlyArray<WindowsFixedDrive> | null> {
  if ((yield* HostProcess.Platform) !== "win32") return null;
  // Null pointer arguments cross the FFI boundary as 64-bit integers.
  const arch = yield* HostProcess.Architecture;
  if (arch !== "x64" && arch !== "arm64") return null;
  const binding = yield* NativeBinding;
  if (binding === null) return null;
  return yield* Effect.sync(() => readNativeWindowsFixedDrives(binding));
});
