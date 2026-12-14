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
});
