import { describe, expect, it } from "@effect/vitest";
import {
  applyWorkflowRunsUpdate,
  type WorkflowRun,
  type WorkflowRunStatus,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import {
  arb,
  assertFormalInvariants,
  assertMutantViolatesInvariant,
  forAll,
  type StateSpaceSpec,
} from "@t3tools/shared/testing/propertyCheck";

import {
  applyBroadcastWorkflowFrame,
  buildBroadcastWorkflowFrame,
  canTransitionWorkflowPoolPlaceState,
  canTransitionWorkflowRunStatus,
  diffWorkflowSnapshots,
  indexWorkflowSnapshot,
  isTerminalWorkflowRunStatus,
  type SubscriberWorkflowCursor,
  type WorkflowPoolPlaceState,
} from "./WorkflowStateMachine.ts";

interface PoolRun {
  readonly id: number;
  readonly status: "running" | "paused" | "completed";
  readonly place: WorkflowPoolPlaceState | "none";
}

interface PoolModelState {
  readonly capacity: number;
  readonly runs: ReadonlyArray<PoolRun>;
  readonly waitSignalledCount: number;
  readonly waitWokeWithoutSignal: boolean;
}

interface PoolFaults {
  readonly allowPoolOverflow?: boolean;
  readonly keepPlaceHeldOnPause?: boolean;
  readonly allowDoubleSignalWake?: boolean;
  readonly allowWakeWithoutSignal?: boolean;
}

const makeWorkflowSpec = (): StateSpaceSpec<PoolModelState, PoolFaults> => ({
  initial: {
    capacity: 1,
    runs: [
      { id: 1, status: "running", place: "none" },
      { id: 2, status: "running", place: "none" },
    ],
    waitSignalledCount: 0,
    waitWokeWithoutSignal: false,
  },
  serialize: (s) =>
    JSON.stringify([
      s.waitSignalledCount,
      s.waitWokeWithoutSignal,
      s.runs.map((r) => [r.id, r.status, r.place]),
    ]),
  checkInvariants: (s) => {
    const held = s.runs.filter((r) => r.place === "held").length;
    if (held > s.capacity) return "pool-capacity-bound";
    if (s.waitSignalledCount > 1) return "signal-at-most-once";
    if (s.waitWokeWithoutSignal) return "wake-requires-signal";
    for (const run of s.runs) {
      if (run.status === "paused" && run.place === "held") return "paused-run-releases-pool-place";
      if (run.status === "completed" && run.place !== "none") return "ended-run-holds-no-place";
    }
    return undefined;
  },
  transitions: (s, faults) => {
    const edges: Array<{ label: string; next: PoolModelState }> = [];
    const heldCount = s.runs.filter((r) => r.place === "held").length;
    const replace = (id: number, patch: Partial<PoolRun>): ReadonlyArray<PoolRun> =>
      s.runs.map((r) => (r.id === id ? { ...r, ...patch } : r));

    for (const run of s.runs) {
      if (run.status === "running" && run.place === "none") {
        const canGrant = heldCount < s.capacity || faults.allowPoolOverflow === true;
        edges.push({
          label: `r${run.id}:ask`,
          next: {
            ...s,
            runs: replace(run.id, { place: canGrant ? "held" : "queued" }),
          },
        });
      }
      if (run.status === "running" && run.place === "queued") {
        if (heldCount < s.capacity || faults.allowPoolOverflow === true) {
          edges.push({
            label: `r${run.id}:grant-queued`,
            next: { ...s, runs: replace(run.id, { place: "held" }) },
          });
        }
      }
      if (run.status === "running" && run.place === "held") {
        edges.push({
          label: `r${run.id}:pause`,
          next: {
            ...s,
            runs: replace(run.id, {
              status: "paused",
              place: faults.keepPlaceHeldOnPause ? "held" : "away",
            }),
          },
        });
        edges.push({
          label: `r${run.id}:complete`,
          next: {
            ...s,
            runs: replace(run.id, { status: "completed", place: "none" }),
          },
        });
      }
      if (run.status === "paused" && run.place === "away") {
        edges.push({
          label: `r${run.id}:resume`,
          next: {
            ...s,
            runs: replace(run.id, { status: "running", place: "returning" }),
          },
        });
      }
      if (run.status === "running" && run.place === "returning") {
        if (heldCount < s.capacity || faults.allowPoolOverflow === true) {
          edges.push({
            label: `r${run.id}:reacquire`,
            next: { ...s, runs: replace(run.id, { place: "held" }) },
          });
        }
      }
    }

    if (s.waitSignalledCount === 0 || faults.allowDoubleSignalWake) {
      edges.push({
        label: "signal-wait",
        next: { ...s, waitSignalledCount: s.waitSignalledCount + 1 },
      });
    }
    if (faults.allowWakeWithoutSignal && s.waitSignalledCount === 0) {
      edges.push({
        label: "phantom-wake",
        next: { ...s, waitWokeWithoutSignal: true },
      });
    }

    return edges;
  },
});

const makeRun = (id: number, status: WorkflowRunStatus, updatedAt: string): WorkflowRun => ({
  runId: `run-${id}`,
  workflow: "deploy",
  version: 1,
  title: `Deploy ${id}`,
  status,
  detail: status === "waiting" ? "approval" : null,
  result: status === "completed" ? { ok: true, id } : null,
  pauses: status === "paused" ? 1 : 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: `2026-11-28T00:${String(id % 60).padStart(2, "0")}:00.000Z`,
  updatedAt,
  endedAt: isTerminalWorkflowRunStatus(status) ? updatedAt : null,
});

describe("WorkflowStateMachine formal verification", () => {
  it("exhaustive BFS proves pool conservation, pause release, and wait/signal linearizability", () => {
    const result = assertFormalInvariants(makeWorkflowSpec());
    expect(result.exploredStates).toBeGreaterThan(10);
  });

  it("fault mutants violate each workflow invariant", () => {
    const spec = makeWorkflowSpec();
    assertMutantViolatesInvariant(spec, { allowPoolOverflow: true }, "pool-capacity-bound");
    assertMutantViolatesInvariant(
      spec,
      { keepPlaceHeldOnPause: true },
      "paused-run-releases-pool-place",
    );
    assertMutantViolatesInvariant(spec, { allowDoubleSignalWake: true }, "signal-at-most-once");
    assertMutantViolatesInvariant(spec, { allowWakeWithoutSignal: true }, "wake-requires-signal");
  });

  it("transition matrices keep terminal workflow statuses absorbing", () => {
    const all: ReadonlyArray<WorkflowRunStatus> = [
      "running",
      "waiting",
      "paused",
      "completed",
      "stopped",
      "skipped",
      "cancelled",
    ];
    for (const terminal of ["completed", "stopped", "skipped", "cancelled"] as const) {
      expect(isTerminalWorkflowRunStatus(terminal)).toBe(true);
      for (const next of all) {
        expect(canTransitionWorkflowRunStatus(terminal, next)).toBe(false);
      }
    }
    expect(canTransitionWorkflowPoolPlaceState("queued", "held")).toBe(true);
    expect(canTransitionWorkflowPoolPlaceState("held", "away")).toBe(true);
    expect(canTransitionWorkflowPoolPlaceState("away", "returning")).toBe(true);
    expect(canTransitionWorkflowPoolPlaceState("returning", "held")).toBe(true);
    expect(canTransitionWorkflowPoolPlaceState("queued", "away")).toBe(false);
  });

  it("property: diffWorkflowSnapshots + applyWorkflowRunsUpdate exactly reconstructs any target snapshot", () => {
    const statuses: ReadonlyArray<WorkflowRunStatus> = [
      "running",
      "waiting",
      "paused",
      "completed",
      "cancelled",
    ];
    const runArb = arb.record({
      id: arb.integer(1, 8),
      status: arb.constantFrom(...statuses),
      rev: arb.integer(0, 5),
    });

    forAll(
      arb.record({
        before: arb.array(runArb, { minLength: 0, maxLength: 6 }),
        after: arb.array(runArb, { minLength: 0, maxLength: 6 }),
      }),
      ({ before, after }) => {
        const toSnapshot = (
          entries: ReadonlyArray<{
            readonly id: number;
            readonly status: WorkflowRunStatus;
            readonly rev: number;
          }>,
        ): WorkflowRunsSnapshot => {
          const dedup = new Map<number, WorkflowRun>();
          for (const entry of entries) {
            dedup.set(
              entry.id,
              makeRun(entry.id, entry.status, `2026-11-28T01:00:0${entry.rev}.000Z`),
            );
          }
          const runs = [...dedup.values()].toSorted((a, b) =>
            a.startedAt === b.startedAt ? 0 : a.startedAt < b.startedAt ? 1 : -1,
          );
          return { workflows: [], runs, questions: [] };
        };

        const snapA = toSnapshot(before);
        const snapB = toSnapshot(after);
        const { update } = diffWorkflowSnapshots(indexWorkflowSnapshot(snapA), snapB);
        const reconstructed = applyWorkflowRunsUpdate(snapA, update);
        expect(reconstructed.runs.map((r) => [r.runId, r.status, r.updatedAt]).toSorted()).toEqual(
          snapB.runs.map((r) => [r.runId, r.status, r.updatedAt]).toSorted(),
        );
      },
      { runs: 200, seed: 202611 },
    );
  });

  it("shared-delta broadcast reuses one precomputed delta in O(1) across all caught-up subscribers", () => {
    const runCount = 200;
    const subscriberCount = 20;
    const updates = 40;
    const snaps: Array<WorkflowRunsSnapshot> = Array.from({ length: updates + 1 }, (_, rev) => ({
      workflows: [],
      runs: Array.from({ length: runCount }, (_, i) => ({
        ...makeRun(
          i,
          i === rev % runCount ? "running" : "completed",
          i === rev % runCount
            ? `2026-11-28T01:00:${String(rev % 60).padStart(2, "0")}.000Z`
            : "2026-11-28T00:05:00.000Z",
        ),
        result: { ok: true, commit: `abc${i}`, metrics: { files: i % 15, tests: 42 } },
        tags: ["ci", "staging"],
      })),
      questions: [],
    }));

    let broadcastFrame = buildBroadcastWorkflowFrame(undefined, snaps[0]!);
    const cursors: Array<SubscriberWorkflowCursor | undefined> = Array.from(
      { length: subscriberCount },
      () => applyBroadcastWorkflowFrame(undefined, broadcastFrame).cursor,
    );
    let fastPathHits = 0;
    for (let r = 1; r <= updates; r += 1) {
      broadcastFrame = buildBroadcastWorkflowFrame(broadcastFrame, snaps[r]!);
      for (let s = 0; s < subscriberCount; s += 1) {
        const { cursor, update } = applyBroadcastWorkflowFrame(cursors[s], broadcastFrame);
        expect(update).toBe(broadcastFrame.delta);
        expect("_tag" in update && update.runs.length).toBeGreaterThanOrEqual(1);
        fastPathHits += 1;
        cursors[s] = cursor;
      }
    }
    expect(fastPathHits).toBe(subscriberCount * updates);
  });
});
