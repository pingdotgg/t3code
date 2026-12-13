import { assert, describe, it } from "@effect/vitest";

import {
  SAMPLE_INTERVAL_MS,
  stallMs,
  type EventLoopReadings,
} from "./EventLoopMonitor.ts";

const readings = (overrides: Partial<EventLoopReadings> = {}): EventLoopReadings => ({
  delayMaxNs: 0,
  activeMs: 0,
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
  elapsedMs: SAMPLE_INTERVAL_MS,
  loadAverage: undefined,
  cpuCount: 1,
  ...overrides,
});

describe("stallMs", () => {
  it("ignores a sample with no delay", () => {
    assert.isUndefined(stallMs(readings()));
  });

  it("reports the histogram delay minus its resolution", () => {
    assert.strictEqual(
      stallMs(readings({ delayMaxNs: 6_000_000_000, activeMs: 6_000 })),
      5_000,
    );
  });

  it("reports a stall the histogram missed by measuring the late sample", () => {
    assert.strictEqual(stallMs(readings({ elapsedMs: 44_000, activeMs: 44_000 })), 14_000);
  });

  it("does not report a late sample with no active time as a stall", () => {
    assert.isUndefined(stallMs(readings({ elapsedMs: 44_000, activeMs: 0 })));
  });
});