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
const requireForKoffi = NodeModule.createRequire(import.meta.url);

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

/** Lazily resolves the `koffi` module path on first use; returns null if unavailable. */
export const NativeModulePath = Context.Reference<string | null>(
  "t3/resourceTelemetry/windowsFixedDrives/NativeModulePath",
  {
    defaultValue: () => {
      try {
        return requireForKoffi.resolve("koffi");
      } catch {
        return null;
      }
    },
  },
);

export interface NativeWorkerGateState {
  inFlight: boolean;
}

const defaultWorkerGate: NativeWorkerGateState = { inFlight: false };

/** Tracks whether a native fixed-drive worker is still active until its `exit` event. */
export const NativeWorkerGate = Context.Reference<NativeWorkerGateState>(
  "t3/resourceTelemetry/windowsFixedDrives/NativeWorkerGate",
  {
    defaultValue: () => defaultWorkerGate,
  },
);

// Inline source runs from bundles, asar archives, and single-executable builds without extra files.
// Uses koffi inside a worker thread so volume queries stay off the event loop without sharing
// ffi-rs's unsynchronized global library map across threads.
const fixedDrivesWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const DRIVE_FIXED = 3;
const VOLUME_NAME_MAX_CHARS = 261;

try {
  const koffi = require(workerData.koffiModulePath);
  const kernel32 = koffi.load("kernel32.dll");
  const GetLogicalDrives = kernel32.func("__stdcall", "GetLogicalDrives", "uint32", []);
  const GetDriveTypeW = kernel32.func("__stdcall", "GetDriveTypeW", "uint32", ["str16"]);
  const GetVolumeInformationW = kernel32.func("__stdcall", "GetVolumeInformationW", "int", [
    "str16",
    koffi.out(koffi.pointer("uint16")),
    "uint32",
    "void *",
    "void *",
    "void *",
    "void *",
    "uint32",
  ]);

  const mask = GetLogicalDrives();
  if (!Number.isFinite(mask) || mask === 0) {
    parentPort.postMessage(null);
  } else {
    const volumeNameBuf = Buffer.alloc(VOLUME_NAME_MAX_CHARS * 2);
    const drives = [];
    let fixedDriveCount = 0;

    for (let index = 0; index < 26; index++) {
      if ((mask & (1 << index)) === 0) continue;
      const letter = String.fromCharCode(65 + index);
      const root = letter + ":\\\\";
      if (GetDriveTypeW(root) !== DRIVE_FIXED) continue;
      fixedDriveCount++;

      volumeNameBuf.fill(0);
      const ok = GetVolumeInformationW(
        root,
        volumeNameBuf,
        VOLUME_NAME_MAX_CHARS,
        null,
        null,
        null,
        null,
        0,
      );
      if (ok === 0) continue;

      let length = 0;
      while (length < VOLUME_NAME_MAX_CHARS && volumeNameBuf.readUInt16LE(length * 2) !== 0) {
        length++;
      }
      const label = volumeNameBuf.toString("utf16le", 0, length * 2).trim();
      drives.push({ mount: root, label });
    }

    parentPort.postMessage(fixedDriveCount > 0 && drives.length === 0 ? null : drives);
  }
} catch {
  parentPort.postMessage(null);
}
`;

const runFixedDrivesWorker = Effect.fn("resourceTelemetry.runWindowsFixedDrivesWorker")(function* (
  koffiModulePath: string,
  gate: NativeWorkerGateState,
) {
  return yield* Effect.callback<ReadonlyArray<WindowsFixedDrive> | null>((resume) => {
    // Keep one admission slot occupied until the previous worker exits so stalled volume
    // queries cannot accumulate workers across cache retries.
    if (gate.inFlight) {
      resume(Effect.succeed(null));
      return;
    }
    gate.inFlight = true;

    let settled = false;
    let worker: NodeWorkerThreads.Worker;
    try {
      worker = new NodeWorkerThreads.Worker(fixedDrivesWorkerSource, {
        eval: true,
        workerData: { koffiModulePath },
      });
    } catch {
      gate.inFlight = false;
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
    worker.once("exit", () => {
      gate.inFlight = false;
      finish(null);
    });

    // Do not await termination on interruption or timeout: a blocked Win32 volume query
    // cannot abort until the kernel call returns, so detach immediately while keeping
    // `gate.inFlight` occupied until `exit`.
    return Effect.sync(() => {
      settled = true;
      worker.unref();
      void worker.terminate().catch(() => {});
    });
  }).pipe(Effect.timeoutOption(NATIVE_LOOKUP_TIMEOUT), Effect.map(Option.getOrElse(() => null)));
});

/**
 * Discovers ready Windows fixed drives and volume labels off the event loop in a worker thread
 * via `koffi` and `kernel32.dll` (`GetLogicalDrives`, `GetDriveTypeW`, `GetVolumeInformationW`).
 * Returns `null` when unavailable, busy, timed out, or on error so callers can fall back to PowerShell.
 */
export const readWindowsFixedDrivesNative = Effect.fn(
  "resourceTelemetry.readWindowsFixedDrivesNative",
)(function* (): Effect.fn.Return<ReadonlyArray<WindowsFixedDrive> | null> {
  if ((yield* HostProcess.Platform) !== "win32") return null;
  const koffiModulePath = yield* NativeModulePath;
  if (koffiModulePath === null) return null;
  const gate = yield* NativeWorkerGate;
  return yield* runFixedDrivesWorker(koffiModulePath, gate);
});
