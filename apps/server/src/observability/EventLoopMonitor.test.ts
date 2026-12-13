import { assert, describe, it } from "@effect/vitest";

import { stallMs, type EventLoopReadings } from "./EventLoopMonitor.ts";

// A sample 14 s late whose histogram missed the stall because it spanned a reset.
const lateSample = (activeMs: number, delayMaxNs = 0): EventLoopReadings => ({
  delayMaxNs,
  activeMs,
  utilization: 0,
  usage: {
    userCPUTime: 0,
    systemCPUTime: 0,
    majorPageFault: 0,
    minorPageFault: 0,
    involuntaryContextSwitches: 0,
  },
  rssBytes: 0,
  heapUsedBytes: 0,
  elapsedMs: 44_000,
  loadAverage: undefined,
  cpuCount: 1,
});

describe("stallMs", () => {
  it("reports a stall the histogram missed from the late sample", () => {
    assert.strictEqual(stallMs(lateSample(44_000)), 14_000);
  });

  it("does not report a late sample from sleep as a stall", () => {
    assert.isUndefined(stallMs(lateSample(0)));
  });

  it("keeps a histogram stall when a later sleep makes the sample late", () => {
    assert.strictEqual(stallMs(lateSample(7_000, 7_000_000_000)), 6_000);
  });
});
