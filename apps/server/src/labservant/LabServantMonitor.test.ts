import { describe, expect, it } from "@effect/vitest";

import { outsideProcessCounts } from "./LabServantMonitor.ts";

describe("outsideProcessCounts", () => {
  it("publishes zero once a target's outside processes have ended", () => {
    const first = outsideProcessCounts({ ghent: [{ pid: 1 }], source: [] }, new Set());
    expect(first.counts).toEqual({ ghent: 1, source: 0 });
    // The scan leaves out a target with nothing running; its count still has to drop.
    const second = outsideProcessCounts({}, first.withOutside);
    expect(second.counts).toEqual({ ghent: 0 });
    expect(outsideProcessCounts({}, second.withOutside).counts).toEqual({});
  });
});
