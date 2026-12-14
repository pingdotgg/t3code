import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  NativeModulePath,
  NativeWorkerGate,
  readWindowsFixedDrivesNative,
} from "./windowsFixedDrives.ts";

const writeFakeKoffiModule = Effect.fn("writeFakeKoffiModule")(function* (body: string) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "windows-fixed-drives-" });
  const modulePath = `${dir}/fake-koffi.cjs`;
  yield* fs.writeFileString(modulePath, body);
  return modulePath;
});

describe("readWindowsFixedDrivesNative", () => {
  it.effect("returns null on non-win32 platforms without starting a worker", () =>
    Effect.gen(function* () {
      const drives = yield* readWindowsFixedDrivesNative();
      expect(drives).toBeNull();
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("returns null when GetLogicalDrives fails or all fixed drives fail volume lookup", () =>
    Effect.gen(function* () {
      const zeroMaskPath = yield* writeFakeKoffiModule(`
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return { func() { return () => 0; } };
  },
};
`);
      const allUnreadyPath = yield* writeFakeKoffiModule(`
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func(_cc, name) {
        if (name === "GetLogicalDrives") return () => 1 << 2;
        if (name === "GetDriveTypeW") return () => 3;
        return () => 0;
      },
    };
  },
};
`);

      const first = yield* readWindowsFixedDrivesNative().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(NativeModulePath, zeroMaskPath),
            Layer.succeed(NativeWorkerGate, { inFlight: false }),
          ),
        ),
      );
      expect(first).toBeNull();

      const second = yield* readWindowsFixedDrivesNative().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(NativeModulePath, allUnreadyPath),
            Layer.succeed(NativeWorkerGate, { inFlight: false }),
          ),
        ),
      );
      expect(second).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "filters to ready fixed drives and trims UTF-16LE volume labels without stale buffer bytes",
    () =>
      Effect.gen(function* () {
        const fakePath = yield* writeFakeKoffiModule(`
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func(_cc, name) {
        if (name === "GetLogicalDrives") return () => (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5);
        if (name === "GetDriveTypeW") return (root) => (root === "E:\\\\" ? 2 : 3);
        if (name === "GetVolumeInformationW") {
          return (root, buf) => {
            if (root === "F:\\\\") return 0;
            const label = root === "C:\\\\" ? "  Primary System Volume  " : "Data";
            buf.write(label + "\\0", 0, "utf16le");
            return 1;
          };
        }
        throw new Error("Unexpected Win32 call: " + name);
      },
    };
  },
};
`);

        const drives = yield* readWindowsFixedDrivesNative().pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(NativeModulePath, fakePath),
              Layer.succeed(NativeWorkerGate, { inFlight: false }),
            ),
          ),
        );
        expect(drives).toEqual([
          { mount: "C:\\", label: "Primary System Volume" },
          { mount: "D:\\", label: "Data" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("times out a stalled volume query and holds the admission slot until worker exit", () =>
    Effect.gen(function* () {
      const stalledPath = yield* writeFakeKoffiModule(`
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func(_cc, name) {
        if (name === "GetLogicalDrives") return () => 1 << 2;
        if (name === "GetDriveTypeW") return () => 3;
        return () => {
          const lock = new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(lock, 0, 0, 30_000);
          return 0;
        };
      },
    };
  },
};
`);
      const gate = { inFlight: false };
      const layer = Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(NativeModulePath, stalledPath),
        Layer.succeed(NativeWorkerGate, gate),
      );

      const fiber = yield* Effect.forkChild(
        readWindowsFixedDrivesNative().pipe(Effect.provide(layer)),
      );
      yield* TestClock.adjust("2 seconds");
      const first = yield* Fiber.join(fiber);
      expect(first).toBeNull();
      expect(gate.inFlight).toBe(true);

      // While termination is pending, a retry returns null immediately without spawning another worker.
      const second = yield* readWindowsFixedDrivesNative().pipe(Effect.provide(layer));
      expect(second).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads ready fixed drives on the live Windows host via kernel32 worker", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "win32") return;
      const drives = yield* readWindowsFixedDrivesNative().pipe(
        Effect.provideService(NativeWorkerGate, { inFlight: false }),
      );
      expect(drives).not.toBeNull();
      expect(drives!.length).toBeGreaterThan(0);
      for (const drive of drives!) {
        expect(drive.mount).toMatch(/^[A-Z]:\\$/);
      }
    }),
  );
});
