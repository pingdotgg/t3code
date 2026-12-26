import {
  threadWorkflowSummary,
  type ThreadWorkflowAcceptanceCheck,
  type ThreadWorkflowBlocker,
  type ThreadWorkflowCoreStage,
  type ThreadWorkflowStage,
  type ThreadWorkflowState,
  type ThreadWorkflowSummary,
  type ThreadWorkflowWorkerCounts,
} from "@t3tools/contracts/workflow";

const WORKFLOW_CORE_STAGES: readonly ThreadWorkflowCoreStage[] = [
  "FRAME",
  "EXPLORE",
  "BUILD",
  "PROVE",
];

export type WorkflowStageStepVisual = "completed" | "current" | "blocked" | "skipped" | "upcoming";

export interface WorkflowStageStepItem {
  readonly stage: ThreadWorkflowCoreStage;
  readonly visual: WorkflowStageStepVisual;
}

export interface WorkflowDisplayState {
  readonly executions: NonNullable<ThreadWorkflowSummary["executions"]>;
  readonly usageTruncated: boolean;
  readonly steeringUsage: ThreadWorkflowSummary["steeringUsage"];
  readonly workerUsage: ThreadWorkflowSummary["workerUsage"];
  readonly stage: ThreadWorkflowStage;
  readonly interruptedStage: ThreadWorkflowCoreStage | null;
  readonly auto: boolean;
  readonly repairRound: number;
  readonly displayRound: number;
  readonly currentTask: string | null;
  readonly planOnly: boolean;
  readonly workerCounts: ThreadWorkflowWorkerCounts;
  readonly openCheckCount: number;
  readonly passedCheckCount: number;
  readonly totalCheckCount: number;
  readonly openCheck: ThreadWorkflowAcceptanceCheck | null;
  readonly acceptanceChecks: readonly ThreadWorkflowAcceptanceCheck[];
  readonly blocker: ThreadWorkflowBlocker | null;
  readonly steps: readonly WorkflowStageStepItem[];
}

export function resolveStageProgressSteps(input: {
  readonly stage: ThreadWorkflowStage;
  readonly interruptedStage: ThreadWorkflowCoreStage | null;
  readonly satisfiedStages?: readonly ThreadWorkflowCoreStage[];
  readonly planOnly: boolean;
}): readonly WorkflowStageStepItem[] {
  const satisfied = new Set(input.satisfiedStages ?? []);
  const activeStage: ThreadWorkflowCoreStage | null =
    input.stage === "BLOCKED"
      ? input.interruptedStage
      : input.stage === "DONE"
        ? null
        : input.stage;
  const activeIndex = activeStage === null ? -1 : WORKFLOW_CORE_STAGES.indexOf(activeStage);

  return WORKFLOW_CORE_STAGES.map((coreStage, index) => {
    if (input.planOnly && coreStage === "BUILD") {
      return { stage: coreStage, visual: "skipped" };
    }
    if (input.stage === "DONE") {
      return { stage: coreStage, visual: "completed" };
    }
    if (input.stage === "BLOCKED" && input.interruptedStage === coreStage) {
      return { stage: coreStage, visual: "blocked" };
    }
    if (activeStage === coreStage) {
      return { stage: coreStage, visual: "current" };
    }
    if (satisfied.has(coreStage) || (activeIndex !== -1 && index < activeIndex)) {
      return { stage: coreStage, visual: "completed" };
    }
    return { stage: coreStage, visual: "upcoming" };
  });
}

/**
 * Maps 0-based server `repairRound` to a 1-based user-facing round number.
 * Initial pass (`repairRound === 0`) displays as `Round 1`, never `Round 0`.
 */
export function resolveWorkflowDisplayRound(repairRound: number): number {
  if (!Number.isFinite(repairRound) || repairRound <= 0) {
    return 1;
  }
  return Math.max(1, Math.floor(repairRound) + 1);
}

export function resolveWorkflowDisplayState(
  workflowState: ThreadWorkflowState | null | undefined,
  workflowSummary: ThreadWorkflowSummary | null | undefined,
): WorkflowDisplayState | null {
  const summary =
    workflowState != null
      ? (threadWorkflowSummary(workflowState) ?? null)
      : (workflowSummary ?? null);
  if (summary === null) {
    return null;
  }

  const acceptanceChecks: readonly ThreadWorkflowAcceptanceCheck[] =
    workflowState?.acceptanceChecks ?? (summary.openCheck ? [summary.openCheck] : []);

  return {
    stage: summary.stage,
    interruptedStage: summary.interruptedStage,
    auto: summary.auto,
    repairRound: summary.repairRound,
    displayRound: resolveWorkflowDisplayRound(summary.repairRound),
    currentTask: summary.currentTask,
    planOnly: summary.planOnly,
    workerCounts: summary.workerCounts,
    executions: summary.executions ?? [],
    usageTruncated: summary.usageTruncated === true,
    steeringUsage: summary.steeringUsage,
    workerUsage: summary.workerUsage,
    openCheckCount: summary.openCheckCount,
    passedCheckCount: summary.passedCheckCount,
    totalCheckCount: summary.totalCheckCount,
    openCheck: summary.openCheck,
    acceptanceChecks,
    blocker: summary.blocker,
    steps: resolveStageProgressSteps({
      stage: summary.stage,
      interruptedStage: summary.interruptedStage,
      ...(workflowState?.satisfiedStages ? { satisfiedStages: workflowState.satisfiedStages } : {}),
      planOnly: summary.planOnly,
    }),
  };
}

export function estimatedContextSaved(
  executions: WorkflowDisplayState["executions"],
  truncated = false,
) {
  if (truncated || !executions.length) return null;
  let bytes = 0;
  for (const execution of executions) {
    const basis = execution.delegationContext;
    if (execution.executionStatus !== "completed" || !basis?.toolBytes || !basis.handoffBytes)
      return null;
    bytes += basis.toolBytes - basis.handoffBytes;
  }
  return Math.trunc(bytes / 4) || 0;
}
