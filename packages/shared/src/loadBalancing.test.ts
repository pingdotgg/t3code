import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chooseLoadBalancedEnvironment } from "./loadBalancing.ts";

const now = 100_000;
const host: HostResourcesSnapshot = {
  sampledAt: now,
  cpuUtilization: 0.1,
  cpuCount: 32,
  loadAverage: 0,
  availableMemoryBytes: 8_000,
  totalMemoryBytes: 16_000,
};

describe("chooseLoadBalancedEnvironment", () => {
  it("prefers the host with less load per core over the one with a lower instant utilization", () => {
    // `quiet-now` happened to sample a lull on a host a minute of agents have kept busy.
    const choice = chooseLoadBalancedEnvironment(
      [
        {
          environmentId: "quiet-now",
          resources: { ...host, cpuUtilization: 0.02, loadAverage: 24 },
          weight: 1,
        },
        {
          environmentId: "steady",
          resources: { ...host, cpuUtilization: 0.4, loadAverage: 6 },
          weight: 1,
        },
      ],
      now,
    );
    expect(choice).toBe("steady");
  });

  it("spreads a burst of six fires across two equal hosts as each placement is counted", () => {
    const pending = { a: 0, b: 0 };
    for (let fire = 0; fire < 6; fire++) {
      const choice = chooseLoadBalancedEnvironment(
        [
          { environmentId: "a", resources: host, weight: 1, pendingChats: pending.a },
          { environmentId: "b", resources: host, weight: 1, pendingChats: pending.b },
        ],
        now,
      );
      pending[choice as "a" | "b"]++;
    }
    expect(pending).toEqual({ a: 3, b: 3 });
  });

  it("lets pending placements move a burst to the smaller host once the big one's room falls to its own", () => {
    const pending = { big: 0, small: 0 };
    for (let fire = 0; fire < 20; fire++) {
      const choice = chooseLoadBalancedEnvironment(
        [
          { environmentId: "big", resources: host, weight: 1, pendingChats: pending.big },
          {
            environmentId: "small",
            resources: { ...host, cpuCount: 18 },
            weight: 1,
            pendingChats: pending.small,
          },
        ],
        now,
      );
      pending[choice as "big" | "small"]++;
    }
    expect(pending.small).toBeGreaterThan(0);
    expect(pending.big).toBeGreaterThan(pending.small);
  });

  it("scores a snapshot without a load average by utilization, as before", () => {
    const { loadAverage: _omitted, ...older } = host;
    expect(
      chooseLoadBalancedEnvironment(
        [
          { environmentId: "busy-old", resources: { ...older, cpuUtilization: 0.8 }, weight: 1 },
          {
            environmentId: "idle-old",
            resources: { ...older, cpuUtilization: 0.1, loadAverage: null },
            weight: 1,
          },
        ],
        now,
      ),
    ).toBe("idle-old");
    // 32 * (1 - 0.5) = 16 free for the old peer; the new peer's 32 - 20 = 12 loses to it.
    expect(
      chooseLoadBalancedEnvironment(
        [
          { environmentId: "new", resources: { ...host, loadAverage: 20 }, weight: 1 },
          { environmentId: "old", resources: { ...older, cpuUtilization: 0.5 }, weight: 1 },
        ],
        now,
      ),
    ).toBe("old");
  });

  it("never picks a host with no free cores over one with room", () => {
    const choice = chooseLoadBalancedEnvironment(
      [
        { environmentId: "overloaded", resources: { ...host, loadAverage: 40 }, weight: 100 },
        { environmentId: "full-of-pending", resources: host, weight: 100, pendingChats: 32 },
        { environmentId: "room", resources: { ...host, loadAverage: 31 }, weight: 1 },
      ],
      now,
    );
    expect(choice).toBe("room");
    expect(
      chooseLoadBalancedEnvironment(
        [{ environmentId: "overloaded", resources: { ...host, loadAverage: 40 }, weight: 1 }],
        now,
      ),
    ).toBeNull();
  });
});
