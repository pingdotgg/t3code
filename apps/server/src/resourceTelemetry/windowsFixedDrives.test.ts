import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as NodeWorkerThreads from "node:worker_threads";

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
      // spawnSync stands in for a Win32 volume query that stays blocked until it returns.
      const channelName = "windows-fixed-drives-stall";
      const stalledPath = yield* writeFakeKoffiModule(`
const { BroadcastChannel } = require("node:worker_threads");
const { spawnSync } = require("node:child_process");
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func(_cc, name) {
        if (name === "GetLogicalDrives") return () => 1 << 2;
        if (name === "GetDriveTypeW") return () => 3;
        return () => {
          const channel = new BroadcastChannel(${JSON.stringify(channelName)});
          channel.postMessage("stalled");
          channel.close();
          spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 5_000)"]);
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

      const stallChannel = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeWorkerThreads.BroadcastChannel(channelName)),
        (channel) => Effect.sync(() => channel.close()),
      );
      const stalled = new Promise((resolve) => {
        stallChannel.onmessage = resolve;
      });

      using terminate = vi.spyOn(NodeWorkerThreads.Worker.prototype, "terminate");
      const fiber = yield* Effect.forkChild(
        readWindowsFixedDrivesNative().pipe(Effect.provide(layer)),
      );
      // Time out only after the worker has started the stalled call, as a real stuck query would have.
      yield* Effect.promise(() => stalled);
      yield* TestClock.adjust("2 seconds");
      const first = yield* Fiber.join(fiber);
      expect(first).toBeNull();
      expect(terminate).not.toHaveBeenCalled();
      expect(gate.inFlight).toBe(true);

      // While the detached worker is still running, a retry returns null immediately without spawning another worker.
      const second = yield* readWindowsFixedDrivesNative().pipe(Effect.provide(layer));
      expect(second).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
