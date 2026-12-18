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
// Uses koffi inside a persistent unref'd worker thread so volume queries stay off the event loop
// without re-spawning a worker and reloading kernel32.dll on every periodic telemetry refresh.
const fixedDrivesWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const DRIVE_FIXED = 3;
const VOLUME_NAME_MAX_CHARS = 261;

let readDrives = null;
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
  const volumeNameBuf = Buffer.alloc(VOLUME_NAME_MAX_CHARS * 2);

  readDrives = () => {
    const mask = GetLogicalDrives();
    if (!Number.isFinite(mask) || mask === 0) return null;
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

    return fixedDriveCount > 0 && drives.length === 0 ? null : drives;
  };
} catch {
  readDrives = null;
}

parentPort.on("message", (id) => {
  if (readDrives === null) {
    parentPort.postMessage({ id, result: null });
    return;
  }
  try {
    parentPort.postMessage({ id, result: readDrives() });
  } catch {
    parentPort.postMessage({ id, result: null });
  }
});
`;

interface PooledFixedDrivesWorker {
  readonly koffiModulePath: string;
  readonly worker: NodeWorkerThreads.Worker;
}

const pooledWorkers = new WeakMap<NativeWorkerGateState, PooledFixedDrivesWorker>();
let nextFixedDrivesRequestId = 1;

const runFixedDrivesWorker = Effect.fn("resourceTelemetry.runWindowsFixedDrivesWorker")(function* (
  koffiModulePath: string,
  gate: NativeWorkerGateState,
) {
  return yield* Effect.callback<ReadonlyArray<WindowsFixedDrive> | null>((resume) => {
    // Keep one admission slot occupied while a query runs (and until exit if interrupted/timed out)
    // so stalled volume queries cannot accumulate workers across cache retries.
    if (gate.inFlight) {
      resume(Effect.succeed(null));
      return;
    }
    gate.inFlight = true;

    let entry = pooledWorkers.get(gate);
    if (entry !== undefined && entry.koffiModulePath !== koffiModulePath) {
      pooledWorkers.delete(gate);
      void entry.worker.terminate().catch(() => {});
      entry = undefined;
    }

    let worker: NodeWorkerThreads.Worker;
    if (entry !== undefined) {
      worker = entry.worker;
    } else {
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
      const created: PooledFixedDrivesWorker = { koffiModulePath, worker };
      pooledWorkers.set(gate, created);
      worker.once("exit", () => {
        if (pooledWorkers.get(gate)?.worker === worker) {
          pooledWorkers.delete(gate);
        }
      });
    }

    const requestId = nextFixedDrivesRequestId++;
    let settled = false;
    worker.ref();

    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };

    const finish = (result: ReadonlyArray<WindowsFixedDrive> | null, releaseGate: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (releaseGate) {
        gate.inFlight = false;
      }
      worker.unref();
      resume(Effect.succeed(result));
    };

    const onMessage = (payload: unknown) => {
      if (
        typeof payload !== "object" ||
        payload === null ||
        !("id" in payload) ||
        payload.id !== requestId
      ) {
        return;
      }
      const decoded = decodeWorkerResult("result" in payload ? payload.result : null);
      finish(Option.isSome(decoded) ? decoded.value : null, true);
    };

    const onError = () => {
      if (pooledWorkers.get(gate)?.worker === worker) {
        pooledWorkers.delete(gate);
      }
      finish(null, true);
    };

    const onExit = () => {
      if (pooledWorkers.get(gate)?.worker === worker) {
        pooledWorkers.delete(gate);
      }
      finish(null, true);
    };

    worker.on("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);

    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      worker.postMessage(requestId);
    } catch {
      if (pooledWorkers.get(gate)?.worker === worker) {
        pooledWorkers.delete(gate);
      }
      finish(null, true);
      return;
    }

    // Do not await termination on interruption or timeout: a blocked Win32 volume query
    // cannot abort until the kernel call returns, so detach immediately while keeping
    // `gate.inFlight` occupied until `exit`.
    return Effect.sync(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (pooledWorkers.get(gate)?.worker === worker) {
        pooledWorkers.delete(gate);
      }
      worker.once("exit", () => {
        gate.inFlight = false;
      });
      worker.unref();
      void worker.terminate().catch(() => {
        gate.inFlight = false;
      });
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
