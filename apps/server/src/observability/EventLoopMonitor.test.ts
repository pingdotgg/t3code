import { assert, it } from "@effect/vitest";

import { type EventLoopReadings, isBusySample } from "./EventLoopMonitor.ts";

const readings = (input: Partial<EventLoopReadings>): EventLoopReadings => ({
  delayMaxNs: 1_600e6,
  activeMs: 18_000,
  utilization: 0.6,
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
  ...input,
});

it("reports a loop frozen in short pieces that no single stall shows", () => {
  assert.isTrue(isBusySample(readings({})));
  assert.isFalse(isBusySample(readings({ utilization: 0.2, activeMs: 6_000 })));
  // A client connecting samples moments after the timer did.
  assert.isFalse(isBusySample(readings({ elapsedMs: 40, activeMs: 40, utilization: 1 })));
  // A real stall is reported as one.
  assert.isFalse(isBusySample(readings({ delayMaxNs: 4_000e6 })));
});
