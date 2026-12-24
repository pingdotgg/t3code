import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
    updatedAt: new Date(NOW - MINUTE).toISOString(),
    ...overrides,
  }) as RebalanceThread;

const pick = (overrides: Partial<Parameters<typeof pickRebalanceMove>[0]> = {}) =>
  pickRebalanceMove({
    threads: [thread("t1")],
    samples: [sample(mb, 1, 8), sample(tp, 0.02, 0)],
    weights: {},
    overloadedSince: new Map([[mb, NOW - 6 * MINUTE]]),
    lastTryFrom: new Map(),
    lastTryOf: new Map(),
    now: NOW,
    ...overrides,
  });

describe("pickRebalanceMove", () => {
  it("moves one working Auto thread off a machine that stays overloaded", () => {
    expect(pick()).toMatchObject({ threads: [{ id: "t1" }], targets: [tp] });
  });

  it("reaches every thread on every overloaded machine while none of them can move", () => {
    const linz = EnvironmentId.make("linz");
    const threads = [
      ...Array.from({ length: 6 }, (_, index) =>
        thread(`mb-${index}`, { createdAt: new Date(NOW - index * MINUTE).toISOString() }),
      ),
      thread("linz-0", { environmentId: linz }),
    ];
    const lastTryOf = new Map<string, number>();
    const tried: string[] = [];
    // As in the app: each try waits two minutes for its moment, and the next check starts a third.
    for (let now = NOW; now < NOW + 24 * MINUTE; now += 3 * MINUTE) {
      const move = pick({
        threads,
        samples: [sample(mb, 1, 8), sample(linz, 1, 8), sample(tp, 0.02, 0)].map((read) => ({
          ...read,
          receivedAt: now,
        })),
        overloadedSince: new Map([
          [mb, NOW - 20 * MINUTE],
          [linz, NOW - 6 * MINUTE],
        ]),
        lastTryOf,
        now,
      });
      const next = move?.threads[0];
      if (next === undefined) continue;
      tried.push(next.id);
      lastTryOf.set(`${next.environmentId}:${next.id}`, now);
    }
    expect(new Set(tried)).toEqual(new Set(threads.map(({ id }) => id)));
  });

  it.each([
    ["the overload is recent", { overloadedSince: new Map([[mb, NOW - MINUTE]]) }],
    [
      "the machine just gave up a thread",
      { threads: [thread("t1"), thread("t2", { handoff: { state: "departed" } as never })] },
    ],
    ["its subagents still run", { threads: [thread("t1", { runningSubagentCount: 1 })] }],
    [
      "its last move failed",
      { threads: [thread("t1", { handoff: { state: "failed" } as never })] },
    ],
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

it("counts an overload only while it is seen to last", () => {
  const busy = (at: number) => [{ ...sample(mb, 1, 8), receivedAt: at }];
  const started = trackOverload(null, busy(NOW), NOW);
  const later = NOW + MINUTE;
  expect(trackOverload(started, busy(later), later).since.get(mb)).toBe(NOW);
  const calm = [{ ...sample(mb, 0.4, 8), receivedAt: later }];
  expect(trackOverload(started, calm, later).since.size).toBe(0);
  // The laptop slept in between.
  const woke = NOW + 60 * MINUTE;
  expect(trackOverload(started, busy(woke), woke).since.get(mb)).toBe(woke);
});
