import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { EventLoopMonitor, type EventLoopReadings, layerWith } from "./EventLoopMonitor.ts";

const readingsWithDelay = (delayMs: number): EventLoopReadings => ({
  // The histogram reports delay plus its 1 s timer resolution.
  delayMaxNs: (delayMs + 1000) * 1e6,
  activeMs: 20_000,
  utilization: 0.9,
  usage: {
    userCPUTime: 0,
    systemCPUTime: 0,
    majorPageFault: 0,
    minorPageFault: 0,
    involuntaryContextSwitches: 0,
  },
  rssBytes: 0,
  heapUsedBytes: 0,
  elapsedMs: 30_000,
  loadAverage: undefined,
  cpuCount: 8,
});

it.effect("sustained sub-second lag reaches the stall log, and jitter does not", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(yield* fs.makeTempDirectoryScoped(), "event-loop-stalls.ndjson");
    // Warmup sample, then one tick each: jitter, sub-second lag, a stall.
    const delays = [0, 40, 600, 2500];
    let next = 0;
    const sampler = Effect.succeed(Effect.sync(() => readingsWithDelay(delays[next++] ?? 0)));

    yield* Effect.gen(function* () {
      yield* EventLoopMonitor;
      yield* TestClock.adjust("2 minutes");
    }).pipe(Effect.provide(Layer.fresh(layerWith(sampler, { filePath, maxBytes: 64 * 1024 }))));

    const lines = (yield* fs.readFileString(filePath))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { readonly delayMaxMs: number });
    assert.deepStrictEqual(
      lines.map((line) => line.delayMaxMs),
      [600, 2500],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
