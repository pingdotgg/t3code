import { describe, expect, it } from "@effect/vitest";
import {
  applyWorkflowRunsUpdate,
  type WorkflowRun,
  type WorkflowRunStatus,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import { arb, forAll } from "@t3tools/shared/testing/propertyCheck";

import {
  applyBroadcastWorkflowFrame,
  buildBroadcastWorkflowFrame,
  canTransitionWorkflowPoolPlaceState,
  canTransitionWorkflowRunStatus,
  diffWorkflowSnapshots,
  indexWorkflowSnapshot,
  isTerminalWorkflowRunStatus,
  type SubscriberWorkflowCursor,
} from "./WorkflowStateMachine.ts";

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
