import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  pickRebalanceMove,
  type RebalanceSample,
  type RebalanceThread,
  trackOverload,
} from "./autoPlacementRebalance.logic";

const mb = EnvironmentId.make("mb");
const tp = EnvironmentId.make("tp");
const NOW = Date.parse("2026-12-22T12:00:00Z");
const MINUTE = 60_000;

const sample = (
  environmentId: EnvironmentId,
  cpuUtilization: number,
  workingThreads: number,
): RebalanceSample => ({
  environmentId,
  receivedAt: NOW,
  workingThreads,
  resources: {
    sampledAt: NOW,
    cpuUtilization,
    cpuCount: 6,
    availableMemoryBytes: 6e9,
    totalMemoryBytes: 7.5e9,
  },
});

const thread = (id: string, overrides: Partial<RebalanceThread> = {}): RebalanceThread =>
  ({
    environmentId: mb,
    id: ThreadId.make(id),
    autoPlaced: true,
    archivedAt: null,
    deletedAt: null,
    handoff: undefined,
    runtime: { status: "running" },
    pendingBackgroundTasks: [],
    createdAt: new Date(NOW - 5 * MINUTE).toISOString(),
    ...overrides,
  }) as RebalanceThread;

const pick = (overrides: Partial<Parameters<typeof pickRebalanceMove>[0]> = {}) =>
  pickRebalanceMove({
    threads: [thread("t1")],
    samples: [sample(mb, 1, 8), sample(tp, 0.02, 0)],
    weights: {},
    overloadedSince: new Map([[mb, NOW - 6 * MINUTE]]),
    lastMoveFrom: new Map(),
    now: NOW,
    ...overrides,
  });

describe("pickRebalanceMove", () => {
  it("moves one working Auto thread off a machine that stays overloaded", () => {
    expect(pick()).toMatchObject({ threads: [{ id: "t1" }], targets: [tp] });
  });

  it.each([
    ["the overload is recent", { overloadedSince: new Map([[mb, NOW - MINUTE]]) }],
    ["the machine just gave up a thread", { lastMoveFrom: new Map([[mb, NOW - MINUTE]]) }],
    ["the other machine is busy too", { samples: [sample(mb, 1, 8), sample(tp, 0.7, 1)] }],
    ["the other machine is Manual only", { weights: { [tp]: 0 } }],
    ["the user pinned the thread", { threads: [thread("t1", { autoPlaced: false })] }],
    [
      "the thread waits for an answer",
      { threads: [thread("t1", { runtime: { status: "waiting" } as never })] },
    ],
    ["the thread moved within the hour", { threads: [thread("thread:import:t1")] }],
    [
      "another move is under way",
      { threads: [thread("t1"), thread("t2", { handoff: { state: "departing" } as never })] },
    ],
  ])("stays put when %s", (_reason, overrides) => {
    expect(pick(overrides)).toBeNull();
  });
});

it("restarts the overload clock once a machine recovers", () => {
  const since = trackOverload(new Map(), [sample(mb, 1, 8)], NOW - 4 * MINUTE);
  expect(since.size).toBe(0);
  const started = trackOverload(new Map(), [sample(mb, 1, 8)], NOW);
  expect(trackOverload(started, [sample(mb, 0.4, 8)], NOW).size).toBe(0);
});
