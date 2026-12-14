import * as NodeModule from "node:module";
import * as NodeWorkerThreads from "node:worker_threads";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const NATIVE_LOOKUP_TIMEOUT = Duration.seconds(2);

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsFixedDrive {
  readonly mount: string;
  readonly label: string;
}

const WindowsFixedDriveSchema = Schema.Struct({
  mount: Schema.String,
  label: Schema.String,
});

const decodeWorkerResult = Schema.decodeUnknownOption(
  Schema.NullOr(Schema.Array(WindowsFixedDriveSchema)),
);

/** Lazily resolves the `ffi-rs` module path on first use; returns null if unavailable. */
export const NativeModulePath = Context.Reference<string | null>(
  "t3/resourceTelemetry/windowsFixedDrives/NativeModulePath",
  {
    defaultValue: () => {
      try {
        return requireForFfi.resolve("ffi-rs");
      } catch {
        return null;
      }
    },
  },
);

// Inline source runs from bundles, asar archives, and single-executable builds without extra files.
// Volume queries run off the main thread so a stalled fixed drive cannot freeze the event loop.
const fixedDrivesWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const KERNEL32 = "t3-fixed-drives-kernel32";
const DRIVE_FIXED = 3;
const VOLUME_NAME_MAX_CHARS = 261;

try {
  const { DataType, load, open } = require(workerData.ffiModulePath);
  open({ library: KERNEL32, path: "kernel32.dll" });
  const mask = load({
    library: KERNEL32,
    funcName: "GetLogicalDrives",
    retType: DataType.U32,
    paramsType: [],
    paramsValue: [],
  });
  if (!Number.isFinite(mask) || mask === 0) {
    parentPort.postMessage(null);
  } else {
    const volumeNameBuf = Buffer.alloc(VOLUME_NAME_MAX_CHARS * 2);
    const drives = [];
    let fixedDriveCount = 0;

    for (let index = 0; index < 26; index++) {
      if ((mask & (1 << index)) === 0) continue;
      const letter = String.fromCharCode(65 + index);
      const rootBuf = Buffer.from(letter + ":\\\\\\0", "utf16le");
      const driveType = load({
        library: KERNEL32,
        funcName: "GetDriveTypeW",
        retType: DataType.U32,
        paramsType: [DataType.U8Array],
        paramsValue: [rootBuf],
      });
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
      });
      if (ok === 0) continue;

      let length = 0;
      while (length < VOLUME_NAME_MAX_CHARS && volumeNameBuf.readUInt16LE(length * 2) !== 0) {
        length++;
      }
      const label = volumeNameBuf.toString("utf16le", 0, length * 2).trim();
      drives.push({ mount: letter + ":\\\\", label });
    }

    parentPort.postMessage(fixedDriveCount > 0 && drives.length === 0 ? null : drives);
  }
} catch {
  parentPort.postMessage(null);
}
`;

const runFixedDrivesWorker = Effect.fn("resourceTelemetry.runWindowsFixedDrivesWorker")(function* (
  ffiModulePath: string,
) {
  return yield* Effect.callback<ReadonlyArray<WindowsFixedDrive> | null>((resume) => {
    let settled = false;
    let worker: NodeWorkerThreads.Worker;
    try {
      worker = new NodeWorkerThreads.Worker(fixedDrivesWorkerSource, {
        eval: true,
        workerData: { ffiModulePath },
      });
    } catch {
      resume(Effect.succeed(null));
      return;
    }

    const finish = (result: ReadonlyArray<WindowsFixedDrive> | null) => {
      if (settled) return;
      settled = true;
      worker.unref();
      resume(Effect.succeed(result));
    };

    worker.once("message", (payload) => {
      const decoded = decodeWorkerResult(payload);
      finish(Option.isSome(decoded) ? decoded.value : null);
    });
    worker.on("error", () => finish(null));
    worker.once("exit", () => finish(null));

    // Do not await termination on interruption or timeout: a blocked Win32 volume query
    // cannot abort until the kernel call returns, so detach immediately and terminate in background.
    return Effect.sync(() => {
      settled = true;
      worker.unref();
      void worker.terminate().catch(() => {});
    });
  }).pipe(Effect.timeoutOption(NATIVE_LOOKUP_TIMEOUT), Effect.map(Option.getOrElse(() => null)));
});

/**
 * Discovers ready Windows fixed drives and volume labels off the event loop in a worker thread
 * via `kernel32.dll` (`GetLogicalDrives`, `GetDriveTypeW`, `GetVolumeInformationW`).
 * Returns `null` when unavailable, timed out, or on error so callers can fall back to PowerShell.
 */
export const readWindowsFixedDrivesNative = Effect.fn(
  "resourceTelemetry.readWindowsFixedDrivesNative",
)(function* (): Effect.fn.Return<ReadonlyArray<WindowsFixedDrive> | null> {
  if ((yield* HostProcess.Platform) !== "win32") return null;
  // Null pointer arguments cross the FFI boundary as 64-bit integers.
  const arch = yield* HostProcess.Architecture;
  if (arch !== "x64" && arch !== "arm64") return null;
  const ffiModulePath = yield* NativeModulePath;
  if (ffiModulePath === null) return null;
  return yield* runFixedDrivesWorker(ffiModulePath);
});
