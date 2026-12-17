import * as NodeModule from "node:module";
import * as NodeWorkerThreads from "node:worker_threads";

import * as HostProcess from "@t2code/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { rawAsset } from "../rawAsset.ts";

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
  "@t2code/cli/resourceTelemetry/windowsFixedDrives/NativeModulePath",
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
  "@t2code/cli/resourceTelemetry/windowsFixedDrives/NativeWorkerGate",
  {
    defaultValue: () => defaultWorkerGate,
  },
);

// Inline source runs from bundles, asar archives, and single-executable builds without extra files.
// Uses koffi inside a worker thread so volume queries stay off the event loop without sharing
// ffi-rs's unsynchronized global library map across threads.
const fixedDrivesWorkerSource = rawAsset("resourceTelemetry/fixedDrives.raw.cjs");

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

    // Do not call `worker.terminate()` on interruption or timeout: terminating V8 while
    // `koffi` is initializing or running can fatally abort the host process in N-API, and
    // a blocked Win32 volume query cannot abort until the kernel call returns anyway.
    // Detach immediately and keep `gate.inFlight` occupied until the worker exits.
    return Effect.sync(() => {
      settled = true;
      worker.unref();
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
