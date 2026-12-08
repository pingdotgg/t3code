import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chooseLoadBalancedEnvironment } from "./loadBalancing.ts";

const now = 100_000;
const GiB = 1024 ** 3;
const disk = (freeGiB: number, totalGiB: number) => ({
  diskFreeBytes: freeGiB * GiB,
  diskTotalBytes: totalGiB * GiB,
});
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

  it("drains to the host with disk room and calm storage, as between max-1 and max-2", () => {
    const max = { ...host, totalMemoryBytes: 128 * GiB, availableMemoryBytes: 96 * GiB };
    const choice = chooseLoadBalancedEnvironment(
      [
        {
          environmentId: "max-1",
          resources: {
            ...max,
            cpuUtilization: 0.25,
            loadAverage: 8,
            diskFreeBytes: Math.round(0.118 * 2048 * GiB),
            diskTotalBytes: 2048 * GiB,
            ioPressureLevel: "elevated",
          },
          weight: 1,
        },
        {
          environmentId: "max-2",
          resources: {
            ...max,
            cpuUtilization: 0.43,
            loadAverage: 13.76,
            diskFreeBytes: Math.round(0.54 * 2048 * GiB),
            diskTotalBytes: 2048 * GiB,
            ioPressureLevel: "none",
          },
          weight: 1,
        },
      ],
      now,
    );
    expect(choice).toBe("max-2");
  });

  it("prefers a busy host with disk room over an idle one that is nearly full", () => {
    const nearlyFull = { ...host, diskFreeBytes: 3 * GiB, diskTotalBytes: 1024 * GiB };
    expect(
      chooseLoadBalancedEnvironment(
        [
          { environmentId: "nearly-full", resources: nearlyFull, weight: 1 },
          {
            environmentId: "busy",
            resources: { ...host, loadAverage: 28, ...disk(512, 1024) },
            weight: 1,
          },
        ],
        now,
      ),
    ).toBe("busy");
    // A fleet with no disk room still places the chat.
    expect(
      chooseLoadBalancedEnvironment(
        [
          { environmentId: "nearly-full", resources: nearlyFull, weight: 1 },
          {
            environmentId: "full-and-busy",
            resources: { ...nearlyFull, loadAverage: 28, diskFreeBytes: GiB },
            weight: 1,
          },
        ],
        now,
      ),
    ).toBe("nearly-full");
  });

  it("counts the gigabytes left on a small disk, not only its share", () => {
    const choice = chooseLoadBalancedEnvironment(
      [
        { environmentId: "small-disk", resources: { ...host, ...disk(6, 40) }, weight: 1 },
        {
          environmentId: "large-disk",
          resources: { ...host, loadAverage: 20, ...disk(512, 1024) },
          weight: 1,
        },
      ],
      now,
    );
    expect(choice).toBe("large-disk");
  });

  it("prefers a busier host whose storage keeps up over an idle one stalled on IO", () => {
    const choice = chooseLoadBalancedEnvironment(
      [
        { environmentId: "stalled", resources: { ...host, ioPressureLevel: "severe" }, weight: 1 },
        {
          environmentId: "keeping-up",
          resources: { ...host, loadAverage: 24, ioPressureLevel: "none" },
          weight: 1,
        },
      ],
      now,
    );
    expect(choice).toBe("keeping-up");
  });

  it("uses the tightest T3 storage volume when multiple volumes are reported", () => {
    const choice = chooseLoadBalancedEnvironment(
      [
        {
          environmentId: "tight-data-volume",
          resources: {
            ...host,
            ...disk(190, 4096),
            disks: [
              { mount: "/", freeBytes: 4 * GiB, totalBytes: 40 * GiB, isT3Storage: true },
              { mount: "/bulk", freeBytes: 190 * GiB, totalBytes: 4096 * GiB, isT3Storage: true },
              { mount: "/boot", freeBytes: 500 * 1024 ** 2, totalBytes: GiB, isT3Storage: false },
            ],
          },
          weight: 1,
        },
        {
          environmentId: "healthy-peer",
          resources: { ...host, loadAverage: 24, ...disk(2000, 4096) },
          weight: 1,
        },
      ],
      now,
    );
    expect(choice).toBe("healthy-peer");
  });

  it("ignores non-finite disk bytes so NaN never poisons selection", () => {
    const choice = chooseLoadBalancedEnvironment(
      [
        {
          environmentId: "bad-disk",
          resources: { ...host, loadAverage: 28, diskFreeBytes: Number.NaN, diskTotalBytes: 100 },
          weight: 1,
        },
        {
          environmentId: "healthy",
          resources: { ...host, loadAverage: 4, ...disk(512, 1024) },
          weight: 1,
        },
      ],
      now,
    );
    expect(choice).toBe("healthy");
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
