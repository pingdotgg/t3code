import { IsoDateTime, MessageId, NodeId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  threadWorkflowSummary,
  type ThreadWorkflowAcceptanceCheck,
  type ThreadWorkflowCoreStage,
  type ThreadWorkflowStage,
  type ThreadWorkflowState,
  type ThreadWorkflowWorker,
  type ThreadWorkflowWorkerStatus,
} from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveActionablePlanRun } from "../../proposedPlan";
import {
  resolveStageProgressSteps,
  resolveWorkflowDisplayRound,
  resolveWorkflowDisplayState,
} from "./ThreadDetailsWorkflow.logic";

const FIXED_ISO = IsoDateTime.make("2026-12-09T20:00:00.000Z");
const FIXED_UTC = DateTime.makeUnsafe("2026-12-09T20:00:00.000Z");

const CORE_STAGES: readonly ThreadWorkflowCoreStage[] = ["FRAME", "EXPLORE", "BUILD", "PROVE"];
const ALL_STAGES: readonly ThreadWorkflowStage[] = [
  "FRAME",
  "EXPLORE",
  "BUILD",
  "PROVE",
  "BLOCKED",
  "DONE",
];
const WORKER_STATUSES: readonly ThreadWorkflowWorkerStatus[] = [
  "active",
  "completed",
  "blocked",
  "cancelled",
];
const RECOVERABLE_STATUSES: readonly OrchestrationV2Run["status"][] = [
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
];
const ACTIVE_STATUSES: readonly OrchestrationV2Run["status"][] = [
  "preparing",
  "starting",
  "running",
  "waiting",
];

class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  bool(prob = 0.5): boolean {
    return this.next() < prob;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }

  subset<T>(items: readonly T[], prob = 0.5): T[] {
    return items.filter(() => this.bool(prob));
  }
}

function makeSeededWorkflowState(rng: SeededRng, trial: number): ThreadWorkflowState {
  const stage = rng.pick(ALL_STAGES);
  const repairRound = rng.int(0, 25);
  const checks: ThreadWorkflowAcceptanceCheck[] = Array.from({ length: rng.int(0, 8) }, (_, i) => {
    const status = rng.pick(["pending", "passed", "failed"] as const);
    return {
      id: `chk-${trial}-${i}`,
      description: `Acceptance check ${i}`,
      required: rng.bool(0.75),
      status,
      owner: rng.bool(0.5) ? `owner-${i}` : null,
      evidence: rng.bool(0.5) ? `evidence-${i}` : null,
      verifiedAt: status === "passed" ? FIXED_ISO : null,
      verifiedByRunId: status === "passed" ? RunId.make(`run:ui-${trial}`) : null,
      verifiedRound: status === "passed" ? rng.int(0, repairRound) : null,
    };
  });
  const workers: ThreadWorkflowWorker[] = Array.from({ length: rng.int(0, 6) }, (_, i) => ({
    workerId: `w-${i}`,
    scope: `scope-${i}`,
    status: rng.pick(WORKER_STATUSES),
    updatedAt: FIXED_ISO,
  }));

  return {
    stage,
    interruptedStage: stage === "BLOCKED" ? rng.pick(CORE_STAGES) : null,
    auto: rng.bool(),
    repairRound,
    ownerRunId: rng.bool(0.8) ? RunId.make(`run:ui-${trial}`) : null,
    planOnly: rng.bool(0.3),
    outcome: rng.bool(0.8) ? `Outcome ${trial}` : null,
    scope: rng.bool(0.8) ? `Scope ${trial}` : null,
    acceptanceChecks: checks,
    designDecision: rng.bool(0.5) ? `Design ${trial}` : null,
    observations: rng.bool(0.5) ? [`Obs ${trial}`] : [],
    deliverable: rng.bool(0.5) ? `Deliverable ${trial}` : null,
    workers,
    acceptedPlans: [],
    satisfiedStages: rng.subset(CORE_STAGES, 0.5),
    findings: [],
    blocker:
      stage === "BLOCKED"
        ? { reason: `Reason ${trial}`, resumeCondition: `Cond ${trial}`, blockedAt: FIXED_ISO }
        : null,
    createdAt: FIXED_ISO,
    updatedAt: FIXED_ISO,
  };
}

function makeRun(input: {
  readonly id: string;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
  readonly userMessageId?: MessageId | null;
}): OrchestrationV2Run {
  return {
    id: RunId.make(input.id),
    ordinal: input.ordinal,
    status: input.status,
    userMessageId: input.userMessageId ?? null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
    createdAt: FIXED_UTC,
    updatedAt: FIXED_UTC,
  } as unknown as OrchestrationV2Run;
}

describe("ThreadDetailsWorkflow display properties", () => {
  it("maps every generated repairRound to displayRound >= 1 and never renders Round 0", () => {
    const rng = new SeededRng(0xbeef0001);

    // Exhaustive edge values including 0, negative, fractional, and non-finite inputs.
    const edgeInputs = [
      0,
      -0,
      1,
      2,
      3,
      10,
      999,
      1_000_000,
      Number.MAX_SAFE_INTEGER - 1,
      0.1,
      0.99,
      1.5,
      -1,
      -42,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    for (const raw of edgeInputs) {
      const displayRound = resolveWorkflowDisplayRound(raw);
      expect(Number.isInteger(displayRound)).toBe(true);
      expect(displayRound).toBeGreaterThanOrEqual(1);
      expect(`Round ${displayRound}`).not.toBe("Round 0");
    }

    // 500 seeded non-negative integers: exact 1-based offset and strict monotonicity.
    for (let trial = 0; trial < 500; trial++) {
      const repairRound = trial < 20 ? trial : rng.int(0, 100_000);
      const displayRound = resolveWorkflowDisplayRound(repairRound);
      expect(displayRound).toBe(repairRound + 1);
      expect(displayRound).toBeGreaterThanOrEqual(1);
      expect(`Round ${displayRound}`).not.toBe("Round 0");

      const nextDisplayRound = resolveWorkflowDisplayRound(repairRound + 1);
      expect(nextDisplayRound).toBeGreaterThan(displayRound);
    }

    // Through resolveWorkflowDisplayState, server repairRound is preserved while displayRound >= 1.
    for (let trial = 0; trial < 100; trial++) {
      const state = makeSeededWorkflowState(rng, trial);
      const fromState = resolveWorkflowDisplayState(state, null);
      expect(fromState).not.toBeNull();
      expect(fromState!.repairRound).toBe(state.repairRound);
      expect(fromState!.displayRound).toBe(state.repairRound + 1);
      expect(fromState!.displayRound).toBeGreaterThanOrEqual(1);
      expect(`Round ${fromState!.displayRound}`).not.toBe("Round 0");
    }
  });

  it("satisfies progress rail step invariants across all stage, interruptedStage, satisfiedStages, and planOnly combinations", () => {
    const interruptedCandidates: readonly (ThreadWorkflowCoreStage | null)[] = [
      null,
      ...CORE_STAGES,
    ];
    // Exhaustive over all 16 subsets of satisfiedStages x 6 stages x 5 interruptedStage x 2 planOnly = 960 combinations.
    for (let mask = 0; mask < 16; mask++) {
      const satisfiedStages = CORE_STAGES.filter((_, idx) => ((mask >> idx) & 1) === 1);

      for (const stage of ALL_STAGES) {
        for (const interruptedStage of interruptedCandidates) {
          for (const planOnly of [false, true]) {
            const steps = resolveStageProgressSteps({
              stage,
              interruptedStage,
              satisfiedStages,
              planOnly,
            });

            // Canonical 4-step rail order.
            expect(steps.map((s) => s.stage)).toEqual(CORE_STAGES);

            // planOnly skips BUILD and only BUILD.
            const buildStep = steps.find((s) => s.stage === "BUILD")!;
            if (planOnly) {
              expect(buildStep.visual).toBe("skipped");
            } else {
              expect(steps.every((s) => s.visual !== "skipped")).toBe(true);
            }
            for (const step of steps) {
              if (step.stage !== "BUILD") {
                expect(step.visual).not.toBe("skipped");
              }
            }

            if (stage === "DONE") {
              // Every non-skipped step is completed when DONE.
              for (const step of steps) {
                if (planOnly && step.stage === "BUILD") {
                  expect(step.visual).toBe("skipped");
                } else {
                  expect(step.visual).toBe("completed");
                }
              }
            } else if (stage === "BLOCKED") {
              const blockedSteps = steps.filter((s) => s.visual === "blocked");
              const currentSteps = steps.filter((s) => s.visual === "current");
              expect(currentSteps).toHaveLength(0);
              if (interruptedStage !== null && !(planOnly && interruptedStage === "BUILD")) {
                expect(blockedSteps).toHaveLength(1);
                expect(blockedSteps[0]!.stage).toBe(interruptedStage);
              } else {
                expect(blockedSteps).toHaveLength(0);
              }
            } else {
              // Active core stage: zero blocked steps; active step is current unless skipped by planOnly.
              expect(steps.filter((s) => s.visual === "blocked")).toHaveLength(0);
              const currentSteps = steps.filter((s) => s.visual === "current");
              if (planOnly && stage === "BUILD") {
                expect(currentSteps).toHaveLength(0);
              } else {
                expect(currentSteps).toHaveLength(1);
                expect(currentSteps[0]!.stage).toBe(stage);
              }
              const activeIdx = CORE_STAGES.indexOf(stage);
              for (let i = 0; i < activeIdx; i++) {
                const step = steps[i]!;
                if (!(planOnly && step.stage === "BUILD")) {
                  expect(step.visual).toBe("completed");
                }
              }
            }
          }
        }
      }
    }
  });

  it("keeps resolveWorkflowDisplayState consistent between full state and compact summary across 200 seeded states", () => {
    const rng = new SeededRng(0xbeef0003);

    for (let trial = 0; trial < 200; trial++) {
      const state = makeSeededWorkflowState(rng, trial);
      const summary = threadWorkflowSummary(state)!;

      const fromState = resolveWorkflowDisplayState(state, null)!;
      const fromSummary = resolveWorkflowDisplayState(null, summary)!;

      expect(fromState.stage).toBe(fromSummary.stage);
      expect(fromState.interruptedStage).toBe(fromSummary.interruptedStage);
      expect(fromState.auto).toBe(fromSummary.auto);
      expect(fromState.repairRound).toBe(fromSummary.repairRound);
      expect(fromState.displayRound).toBe(fromSummary.displayRound);
      expect(fromState.currentTask).toBe(fromSummary.currentTask);
      expect(fromState.planOnly).toBe(fromSummary.planOnly);
      expect(fromState.workerCounts).toEqual(fromSummary.workerCounts);
      expect(fromState.openCheckCount).toBe(fromSummary.openCheckCount);
      expect(fromState.passedCheckCount).toBe(fromSummary.passedCheckCount);
      expect(fromState.totalCheckCount).toBe(fromSummary.totalCheckCount);
      expect(fromState.openCheck).toEqual(fromSummary.openCheck);
      expect(fromState.blocker).toEqual(fromSummary.blocker);

      // Full state takes precedence over a stale summary when both are provided.
      const staleSummary = { ...summary, repairRound: summary.repairRound + 7 };
      const preferState = resolveWorkflowDisplayState(state, staleSummary)!;
      expect(preferState.repairRound).toBe(state.repairRound);
      expect(preferState.displayRound).toBe(resolveWorkflowDisplayRound(state.repairRound));
    }
  });

  it("preserves actionable proposed plans across arbitrary trailing compaction, interrupted, and delegated runs", () => {
    const rng = new SeededRng(0xbeef0004);
    const completedCohort: NonNullable<OrchestrationV2Run["delegatedCompletion"]> = {
      disposition: "open",
      nextGeneration: 2,
      delivery: null,
    };

    for (let trial = 0; trial < 150; trial++) {
      const planRunId = RunId.make(`run:plan-${trial}`);
      const runs: OrchestrationV2Run[] = [
        makeRun({
          id: `run:plan-${trial}`,
          ordinal: 1,
          status: "completed",
          delegatedCompletion: completedCohort,
        }),
      ];
      const messages: Array<{
        readonly id: MessageId;
        readonly runId: RunId | null;
        readonly role: string;
        readonly text: string;
        readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
      }> = [];

      const trailingCount = rng.int(0, 6);
      for (let i = 0; i < trailingCount; i++) {
        const kind = rng.int(0, 2);
        const ordinal = i + 2;
        const runIdStr = `run:trail-${trial}-${i}`;
        if (kind === 0) {
          // Compaction-only completed run (regression for e7d47ebce).
          const msgId = MessageId.make(`msg:compact-${trial}-${i}`);
          runs.push(
            makeRun({
              id: runIdStr,
              ordinal,
              status: "completed",
              userMessageId: msgId,
            }),
          );
          messages.push({
            id: msgId,
            runId: RunId.make(runIdStr),
            role: "user",
            text: "/compact",
          });
        } else if (kind === 1) {
          // Recoverable interrupted/failed/cancelled/rolled_back run (regression for 7a4d0c206).
          runs.push(
            makeRun({
              id: runIdStr,
              ordinal,
              status: rng.pick(RECOVERABLE_STATUSES),
            }),
          );
        } else {
          // Delegated completion wake-up run; the marker lives on its actual user message.
          const msgId = MessageId.make(`msg:delegated-wake-${trial}-${i}`);
          const delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"] = {
            parentRunId: planRunId,
            generation: 1,
            taskIds: [NodeId.make(`task:delegated-${trial}-${i}`)],
          };
          runs.push(
            makeRun({
              id: runIdStr,
              ordinal,
              status: "completed",
              userMessageId: msgId,
            }),
          );
          messages.push({
            id: msgId,
            runId: RunId.make(runIdStr),
            role: "user",
            text: "Delegated task reached a terminal state.",
            delegatedCompletion,
          });
        }
      }

      const plans = [{ kind: "proposed_plan", status: "active", runId: planRunId }];
      const interactionMode = rng.bool() ? ("plan" as const) : ("default" as const);

      const resolved = resolveActionablePlanRun({
        runs,
        plans,
        messages,
        interactionMode,
      });
      expect(resolved?.id).toBe(planRunId);

      // An active trailing non-delegated run hides plan actions until it finishes.
      const withActive = resolveActionablePlanRun({
        runs: [
          ...runs,
          makeRun({
            id: `run:active-${trial}`,
            ordinal: trailingCount + 2,
            status: rng.pick(ACTIVE_STATUSES),
          }),
        ],
        plans,
        messages,
        interactionMode,
      });
      expect(withActive).toBeUndefined();

      // A normal completed non-compaction follow-up run supersedes the older plan run.
      const followUpMsgId = MessageId.make(`msg:followup-${trial}`);
      const followUpRunId = `run:followup-${trial}`;
      const withFollowUp = resolveActionablePlanRun({
        runs: [
          ...runs,
          makeRun({
            id: followUpRunId,
            ordinal: trailingCount + 2,
            status: "completed",
            userMessageId: followUpMsgId,
          }),
        ],
        plans,
        messages: [
          ...messages,
          {
            id: followUpMsgId,
            runId: RunId.make(followUpRunId),
            role: "user",
            text: "Implement the next feature",
          },
        ],
        interactionMode: "default",
      });
      expect(withFollowUp).toBeUndefined();
    }
  });
});
