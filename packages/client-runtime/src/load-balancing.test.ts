import { describe, expect, it } from "vite-plus/test";

import {
  LOAD_BALANCED_QUEUE_MAX,
  LOAD_BALANCED_SLOT_MAX,
  planLoadBalancedSlots,
} from "./load-balancing.ts";

const now = 100_000;
const resources = {
  sampledAt: now,
  cpuUtilization: 0.25,
  cpuCount: 8,
  availableMemoryBytes: 8_000,
  totalMemoryBytes: 16_000,
};

describe("planLoadBalancedSlots", () => {
  it("gives more slots to a preferred machine than a less-liked one", () => {
    const [normal] = planLoadBalancedSlots(
      [{ environmentId: "normal", resources, weight: 50 }],
      now,
    );
    const [preferred] = planLoadBalancedSlots(
      [{ environmentId: "preferred", resources, weight: 100 }],
      now,
    );
    expect(normal?.slots).toBeGreaterThanOrEqual(1);
    expect(preferred?.slots).toBeGreaterThan(normal!.slots);
  });

  it("gives more slots to an idle machine than a busy one", () => {
    const [busy] = planLoadBalancedSlots(
      [{ environmentId: "busy", resources: { ...resources, cpuUtilization: 0.8 }, weight: 50 }],
      now,
    );
    const [idle] = planLoadBalancedSlots(
      [{ environmentId: "idle", resources: { ...resources, cpuUtilization: 0.1 }, weight: 50 }],
      now,
    );
    expect(idle?.slots).toBeGreaterThan(busy!.slots);
  });

  it("keeps every usable machine between one slot and the cap", () => {
    const plans = planLoadBalancedSlots(
      [
        {
          environmentId: "huge",
          resources: {
            ...resources,
            cpuCount: 512,
            cpuUtilization: 0,
            availableMemoryBytes: 16_000,
          },
          weight: 100,
        },
        {
          environmentId: "tiny",
          resources: {
            ...resources,
            cpuCount: 1,
            cpuUtilization: 0.94,
            availableMemoryBytes: 1_000,
          },
          weight: 1,
        },
      ],
      now,
    );
    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      expect(plan.slots).toBeGreaterThanOrEqual(1);
      expect(plan.slots).toBeLessThanOrEqual(LOAD_BALANCED_SLOT_MAX);
      expect(plan.queueLength).toBeGreaterThanOrEqual(4);
      expect(plan.queueLength).toBeLessThanOrEqual(LOAD_BALANCED_QUEUE_MAX);
    }
  });

  it("leaves out machines that cannot take work now", () => {
    expect(
      planLoadBalancedSlots(
        [
          {
            environmentId: "stale",
            resources: { ...resources, sampledAt: now - 15_001 },
            weight: 50,
          },
          { environmentId: "unknown", resources: null, weight: 50 },
          { environmentId: "excluded", resources, weight: 0 },
          {
            environmentId: "saturated",
            resources: { ...resources, cpuUtilization: 0.96 },
            weight: 50,
          },
        ],
        now,
      ),
    ).toEqual([]);
  });

  it("grows the queue with the arsenal", () => {
    const [small] = planLoadBalancedSlots(
      [{ environmentId: "small", resources: { ...resources, cpuCount: 2 }, weight: 25 }],
      now,
    );
    const [large] = planLoadBalancedSlots(
      [{ environmentId: "large", resources: { ...resources, cpuCount: 16 }, weight: 100 }],
      now,
    );
    expect(large!.queueLength).toBeGreaterThan(small!.queueLength);
  });
});
