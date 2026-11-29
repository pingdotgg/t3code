import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2Run } from "@t3tools/contracts";
import {
  assertFormalInvariants,
  assertMutantViolatesInvariant,
  type StateSpaceSpec,
} from "@t3tools/shared/testing/propertyCheck";
import * as DateTime from "effect/DateTime";

import {
  canTransitionRunStatus,
  checkRunInvariants,
  isTerminalRunStatus,
  type OrchestrationV2RunStatus,
} from "./RunStateMachine.ts";

interface ModelRun {
  readonly status: OrchestrationV2RunStatus;
  readonly queuePosition: number | null;
  readonly completedAt: OrchestrationV2Run["completedAt"];
  readonly attemptActive: boolean;
  readonly revertedFromTerminal: boolean;
}

interface RunFaults {
  readonly keepQueuePosAfterStart?: boolean;
  readonly allowBackwardFromTerminal?: boolean;
  readonly leaveAttemptActiveOnCancel?: boolean;
  readonly omitCompletedAtOnTerminal?: boolean;
}

const TS = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");

const makeRunSpec = (): StateSpaceSpec<ModelRun, RunFaults> => ({
  initial: {
    status: "queued",
    queuePosition: 1,
    completedAt: null,
    attemptActive: false,
    revertedFromTerminal: false,
  },
  serialize: (r) =>
    JSON.stringify([
      r.status,
      r.queuePosition,
      r.completedAt !== null,
      r.attemptActive,
      r.revertedFromTerminal,
    ]),
  checkInvariants: (r) => {
    if (r.revertedFromTerminal) return "terminal-no-backward-transition";
    const fieldViolation = checkRunInvariants(r);
    if (fieldViolation !== undefined) return fieldViolation;
    if (isTerminalRunStatus(r.status) && r.attemptActive) return "terminal-closes-attempt";
    return undefined;
  },
  transitions: (r, faults) => {
    const edges: Array<{ label: string; next: ModelRun }> = [];
    if (r.status === "queued") {
      edges.push({
        label: "start",
        next: {
          ...r,
          status: "starting",
          queuePosition: faults.keepQueuePosAfterStart ? r.queuePosition : null,
          attemptActive: true,
        },
      });
      edges.push({
        label: "cancel-queued",
        next: {
          ...r,
          status: "cancelled",
          queuePosition: null,
          completedAt: faults.omitCompletedAtOnTerminal ? null : TS,
          attemptActive: false,
        },
      });
    }
    if (r.status === "starting") {
      edges.push({
        label: "running",
        next: { ...r, status: "running", queuePosition: null, completedAt: null },
      });
      edges.push({
        label: "fail-start",
        next: {
          ...r,
          status: "failed",
          queuePosition: null,
          completedAt: faults.omitCompletedAtOnTerminal ? null : TS,
          attemptActive: false,
        },
      });
    }
    if (r.status === "running" || r.status === "waiting") {
      edges.push({
        label: r.status === "running" ? "wait" : "resume",
        next: {
          ...r,
          status: r.status === "running" ? "waiting" : "running",
          queuePosition: null,
          completedAt: null,
        },
      });
      for (const terminal of ["completed", "failed", "interrupted", "cancelled"] as const) {
        edges.push({
          label: terminal,
          next: {
            ...r,
            status: terminal,
            queuePosition: null,
            completedAt: faults.omitCompletedAtOnTerminal ? null : TS,
            attemptActive: terminal === "cancelled" && faults.leaveAttemptActiveOnCancel === true,
          },
        });
      }
    }
    if (isTerminalRunStatus(r.status) && r.status !== "rolled_back") {
      edges.push({
        label: "rollback",
        next: {
          ...r,
          status: "rolled_back",
          queuePosition: null,
          completedAt: TS,
          attemptActive: false,
        },
      });
      if (faults.allowBackwardFromTerminal) {
        edges.push({
          label: "illegal-reopen",
          next: {
            ...r,
            status: "running",
            completedAt: null,
            revertedFromTerminal: true,
          },
        });
      }
    }
    return edges;
  },
});

describe("RunStateMachine formal verification", () => {
  it("BFS explorer proves run monotonicity, queuePosition invariants, and attempt closure", () => {
    const result = assertFormalInvariants(makeRunSpec());
    expect(result.exploredStates).toBeGreaterThan(6);
  });

  it("fault mutants violate each run invariant", () => {
    const spec = makeRunSpec();
    assertMutantViolatesInvariant(
      spec,
      { keepQueuePosAfterStart: true },
      "non-queued-clears-position",
    );
    assertMutantViolatesInvariant(
      spec,
      { allowBackwardFromTerminal: true },
      "terminal-no-backward-transition",
    );
    assertMutantViolatesInvariant(
      spec,
      { leaveAttemptActiveOnCancel: true },
      "terminal-closes-attempt",
    );
    assertMutantViolatesInvariant(
      spec,
      { omitCompletedAtOnTerminal: true },
      "terminal-requires-completedAt",
    );
  });

  it("transition matrix allows only rollback from terminal statuses and none from rolled_back", () => {
    expect(canTransitionRunStatus("queued", "starting")).toBe(true);
    expect(canTransitionRunStatus("completed", "rolled_back")).toBe(true);
    expect(canTransitionRunStatus("completed", "running")).toBe(false);
    expect(canTransitionRunStatus("cancelled", "waiting")).toBe(false);
    expect(canTransitionRunStatus("rolled_back", "completed")).toBe(false);
  });
});
