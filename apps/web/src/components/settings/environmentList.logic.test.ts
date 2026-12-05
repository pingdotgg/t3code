import { describe, expect, it } from "vite-plus/test";

import { groupEnvironments, orderEnvironments } from "./environmentList.logic";

const GiB = 2 ** 30;
const live = {
  sampledAt: 0,
  cpuUtilization: 0.1,
  cpuCount: 8,
  availableMemoryBytes: 8 * GiB,
  totalMemoryBytes: 16 * GiB,
};
const laptop = {
  label: "mac-2",
  family: "mac",
  status: "online",
  route: "lan",
  resources: live,
  memoryBytes: 16 * GiB,
  threads: 4,
  active: 0,
  always: false,
  seen: null,
} as const;
const worker = {
  ...laptop,
  label: "mac-10",
  route: "relay",
  resources: { ...live, cpuUtilization: 0.9 },
  memoryBytes: 128 * GiB,
  threads: 10,
  active: 2,
  always: true,
} as const;
const offline = {
  ...worker,
  label: "build",
  family: "server",
  status: "unreachable",
  route: null,
  resources: null,
  memoryBytes: 64 * GiB,
  threads: 3,
  active: null,
  seen: 20,
} as const;
const machines = [offline, worker, laptop];

describe("environment list order", () => {
  it("sorts a disconnected machine by its remembered RAM", () => {
    expect(orderEnvironments(machines, "ram", false)).toEqual([worker, offline, laptop]);
    expect(orderEnvironments(machines, "ram", true)).toEqual([laptop, offline, worker]);
  });

  it("keeps a missing measurement last in both directions", () => {
    expect(orderEnvironments(machines, "cpu", false)).toEqual([worker, laptop, offline]);
    expect(orderEnvironments(machines, "cpu", true)).toEqual([laptop, worker, offline]);
    expect(orderEnvironments(machines, "threads", true)).toEqual([laptop, worker, offline]);
    expect(orderEnvironments(machines, "net", false)).toEqual([laptop, worker, offline]);
    expect(orderEnvironments(machines, "net", true)).toEqual([worker, laptop, offline]);
  });

  it("groups by network from the route in use and drops empty groups", () => {
    expect(groupEnvironments(machines, "net")).toEqual([
      { key: "lan", items: [laptop] },
      { key: "remote", items: [worker] },
      { key: "offline", items: [offline] },
    ]);
    expect(groupEnvironments(machines, "always")).toEqual([
      { key: "always", items: [offline, worker] },
      { key: "demand", items: [laptop] },
    ]);
  });
});
