import { assert, describe, it } from "@effect/vitest";

import * as EventLoopMonitor from "./EventLoopMonitor.ts";

const ms = (value: number) => value * 1e6;

// Node reports a stall of S as a gap of up to S + 1 s, the histogram resolution.
const stalled: EventLoopMonitor.EventLoopReadings = {
  delayMaxNs: ms(5_950),
  activeMs: 6_200,
  utilization: 0.176,
  usage: {
    userCPUTime: 310_400,
    systemCPUTime: 95_600,
    majorPageFault: 8_412,
    minorPageFault: 20_031,
    involuntaryContextSwitches: 57,
  },
  rssBytes: 1536 * 1024 * 1024,
  heapUsedBytes: 512 * 1024 * 1024,
  elapsedMs: 30_000,
  loadAverage: 219.43,
  cpuCount: 18,
};

describe("EventLoopMonitor", () => {
  it("ignores delay the loop spent idle, such as a system sleep", () => {
    const asleep: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(600_000),
      activeMs: 900,
    };
    assert.isUndefined(EventLoopMonitor.stallMs(asleep));
    assert.strictEqual(EventLoopMonitor.stallMs({ ...asleep, activeMs: 600_000 }), 599_000);
  });

  it("keeps a stall that ends next to a sample", () => {
    const blockedAfterSample = EventLoopMonitor.makeLoopGapTracker(0);
    blockedAfterSample.tick(1_000);
    assert.strictEqual(blockedAfterSample.take(1_200), 1_000);
    blockedAfterSample.tick(41_200);
    assert.strictEqual(blockedAfterSample.take(42_000), 40_000);

    const sampledBeforeTimer = EventLoopMonitor.makeLoopGapTracker(0);
    assert.strictEqual(sampledBeforeTimer.take(40_000), 40_000);
    sampledBeforeTimer.tick(40_100);
    assert.strictEqual(sampledBeforeTimer.take(41_000), 900);
  });
});
