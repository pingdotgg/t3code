import { describe, expect, it } from "@effect/vitest";

import { planFinishEstimate } from "./finishEstimate.ts";

const MINUTE = 60_000;

function run(minutes: number, estimate?: { agentMinutes: number; actualMinutes: number }) {
  const completedAtMs = 1_000 * MINUTE;
  return {
    startedAtMs: completedAtMs - minutes * MINUTE,
    completedAtMs,
    estimate:
      estimate === undefined
        ? null
        : {
            agentMinutes: estimate.agentMinutes,
            setAtMs: completedAtMs - estimate.actualMinutes * MINUTE,
          },
  };
}

describe("planFinishEstimate", () => {
  it("keeps the agent's minutes while too few estimates exist to correct them", () => {
    const plan = planFinishEstimate(20, [
      run(40, { agentMinutes: 10, actualMinutes: 30 }),
      run(40, { agentMinutes: 10, actualMinutes: 30 }),
    ]);
    expect(plan.expectedMinutes).toBe(20);
    expect(plan.factor).toBeNull();
  });

  it("corrects by how far this host's recent estimates ran over", () => {
    const timings = [1.5, 2, 2, 2.5, 3].map((ratio) =>
      run(30, { agentMinutes: 10, actualMinutes: 10 * ratio }),
    );
    const plan = planFinishEstimate(20, timings);
    expect(plan.factor).toBe(2);
    expect(plan.expectedMinutes).toBe(40);
  });

  it("bounds the correction so one bad stretch cannot run away", () => {
    const timings = Array.from({ length: 6 }, () =>
      run(200, { agentMinutes: 1, actualMinutes: 100 }),
    );
    expect(planFinishEstimate(10, timings).factor).toBe(4);
  });

  it("anchors on runs that took at least a minute", () => {
    const timings = [0.1, 0.2, 0.3, 2, 4, 6, 8, 10, 30, 60].map((minutes) => run(minutes));
    expect(planFinishEstimate(5, timings).anchors).toEqual({
      runs: 7,
      medianMinutes: 8,
      p75Minutes: 30,
      p90Minutes: 60,
    });
  });

  it("has no anchors on a host without completed work", () => {
    expect(planFinishEstimate(5, []).anchors).toBeNull();
  });
});
