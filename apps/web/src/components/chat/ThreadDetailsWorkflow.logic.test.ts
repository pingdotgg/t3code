import { IsoDateTime, RunId } from "@t3tools/contracts/baseSchemas";
import type { ThreadWorkflowState, ThreadWorkflowSummary } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  estimatedContextSaved,
  resolveStageProgressSteps,
  resolveWorkflowDisplayRound,
  resolveWorkflowDisplayState,
} from "./ThreadDetailsWorkflow.logic";

const NOW = IsoDateTime.make("2026-12-09T20:00:00.000Z");

it("compares only measured delegated output and handoff, including losses and incomplete coverage", () => {
  const worker = {
    workerId: "worker",
    scope: "audit",
    updatedAt: NOW,
    status: "completed",
    executionStatus: "completed",
    usage: { usageStatus: "complete", inputTokens: 90_000, outputTokens: 40 },
  } as const;
  const saved = { ...worker, delegationContext: { toolBytes: 500, handoffBytes: 100 } };
  const loss = { ...worker, delegationContext: { toolBytes: 80, handoffBytes: 120 } };
  expect(estimatedContextSaved([])).toBeNull();
  expect(estimatedContextSaved([saved, worker])).toBeNull();
  expect(estimatedContextSaved([{ ...saved, executionStatus: "failed" }])).toBeNull();
  expect(estimatedContextSaved([saved])).toBe(100);
  expect(estimatedContextSaved([saved], true)).toBeNull();
  expect(estimatedContextSaved([loss])).toBe(-10);
  expect(estimatedContextSaved([saved, loss])).toBe(90);
});

function makeWorkflowState(overrides?: Partial<ThreadWorkflowState>): ThreadWorkflowState {
  return {
    stage: "BUILD",
    interruptedStage: null,
    auto: true,
    repairRound: 1,
    ownerRunId: RunId.make("run-main-1"),
    planOnly: false,
    outcome: "Ship T3 workflow v1",
    scope: "apps/web thread status surface",
    acceptanceChecks: [
      {
        id: "W1",
        description: "All required checks verified before DONE",
        required: true,
        status: "pending",
        owner: "desktop-ui",
        evidence: "Unit tests passing; awaiting Chromium proof",
        verifiedAt: null,
        verifiedByRunId: null,
        verifiedRound: null,
      },
      {
        id: "W2",
        description: "Resume preserves scope and owners",
        required: true,
        status: "passed",
        owner: "workflow-backend",
        evidence: "Reconnect test green",
        verifiedAt: NOW,
        verifiedByRunId: RunId.make("run-main-1"),
        verifiedRound: 0,
      },
    ],
    designDecision: "Render workflow status inside ThreadDetailsPanel",
    observations: ["ThreadDetailsCard already supports density-aware blocks"],
    deliverable: "ThreadDetailsWorkflow component wired to contracts",
    workers: [
      {
        workerId: "worker-1",
        scope: "apps/web",
        status: "active",
        updatedAt: NOW,
      },
      {
        workerId: "worker-2",
        scope: "apps/server",
        status: "completed",
        updatedAt: NOW,
      },
    ],
    acceptedPlans: [],
    satisfiedStages: ["FRAME", "EXPLORE"],
    findings: [],
    blocker: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("ThreadDetailsWorkflow.logic", () => {
  it("returns null for existing threads with no workflow state or summary", () => {
    expect(resolveWorkflowDisplayState(null, null)).toBeNull();
    expect(resolveWorkflowDisplayState(undefined, undefined)).toBeNull();
  });

  it("derives full workflow display state from ThreadWorkflowState", () => {
    const state = makeWorkflowState();
    const display = resolveWorkflowDisplayState(state, null);
    expect(display).not.toBeNull();
    expect(display?.stage).toBe("BUILD");
    expect(display?.auto).toBe(true);
    expect(display?.repairRound).toBe(1);
    expect(display?.displayRound).toBe(2);
    expect(display?.currentTask).toBe("ThreadDetailsWorkflow component wired to contracts");
    expect(display?.workerCounts).toEqual({ active: 1, completed: 1, blocked: 0, total: 2 });
    expect(display?.openCheckCount).toBe(1);
    expect(display?.passedCheckCount).toBe(1);
    expect(display?.totalCheckCount).toBe(2);
    expect(display?.openCheck?.id).toBe("W1");
    expect(display?.openCheck?.owner).toBe("desktop-ui");
    expect(display?.openCheck?.evidence).toBe("Unit tests passing; awaiting Chromium proof");
    expect(display?.steps).toEqual([
      { stage: "FRAME", visual: "completed" },
      { stage: "EXPLORE", visual: "completed" },
      { stage: "BUILD", visual: "current" },
      { stage: "PROVE", visual: "upcoming" },
    ]);
  });

  it("falls back cleanly to compact ThreadWorkflowSummary when full state is absent", () => {
    const summary: ThreadWorkflowSummary = {
      stage: "PROVE",
      interruptedStage: null,
      auto: false,
      repairRound: 2,
      currentTask: "Verify Chromium tests",
      ownerRunId: RunId.make("run-main-2"),
      planOnly: false,
      workerCounts: { active: 0, completed: 2, blocked: 1, total: 3 },
      openCheckCount: 1,
      passedCheckCount: 1,
      totalCheckCount: 2,
      openCheck: {
        id: "T3",
        description: "UI distinguishes measured zero from unavailable",
        required: true,
        status: "pending",
        owner: "desktop-ui",
        evidence: null,
        verifiedAt: null,
        verifiedByRunId: null,
        verifiedRound: null,
      },
      blocker: null,
      updatedAt: NOW,
    };

    const display = resolveWorkflowDisplayState(null, summary);
    expect(display?.stage).toBe("PROVE");
    expect(display?.auto).toBe(false);
    expect(display?.repairRound).toBe(2);
    expect(display?.displayRound).toBe(3);
    expect(display?.openCheck?.id).toBe("T3");
    expect(display?.acceptanceChecks).toHaveLength(1);
  });

  it("marks interrupted stage as blocked and plan-only BUILD as skipped", () => {
    expect(
      resolveStageProgressSteps({
        stage: "BLOCKED",
        interruptedStage: "PROVE",
        satisfiedStages: ["FRAME", "EXPLORE", "BUILD"],
        planOnly: false,
      }),
    ).toEqual([
      { stage: "FRAME", visual: "completed" },
      { stage: "EXPLORE", visual: "completed" },
      { stage: "BUILD", visual: "completed" },
      { stage: "PROVE", visual: "blocked" },
    ]);

    expect(
      resolveStageProgressSteps({
        stage: "DONE",
        interruptedStage: null,
        satisfiedStages: ["FRAME", "EXPLORE", "PROVE"],
        planOnly: true,
      }),
    ).toEqual([
      { stage: "FRAME", visual: "completed" },
      { stage: "EXPLORE", visual: "completed" },
      { stage: "BUILD", visual: "skipped" },
      { stage: "PROVE", visual: "completed" },
    ]);
  });

  it("maps 0-based repairRound to 1-based displayRound so Round 0 is never shown", () => {
    expect(resolveWorkflowDisplayRound(0)).toBe(1);
    expect(resolveWorkflowDisplayRound(1)).toBe(2);
    expect(resolveWorkflowDisplayRound(2)).toBe(3);
    expect(resolveWorkflowDisplayRound(1.9)).toBe(2);
    expect(resolveWorkflowDisplayRound(-3)).toBe(1);
    expect(resolveWorkflowDisplayRound(Number.NaN)).toBe(1);
  });
});
