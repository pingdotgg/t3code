import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  isBlockingWorkflowFindingCategory,
  type ThreadWorkflowAcceptanceCheck,
  type ThreadWorkflowAcceptedPlan,
  type ThreadWorkflowActorRole,
  type ThreadWorkflowCoreStage,
  type ThreadWorkflowFinding,
  type ThreadWorkflowPhaseOperation,
  type ThreadWorkflowState,
  type ThreadWorkflowWorker,
} from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

export type ThreadWorkflowPhaseCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.workflow-phase" }
>;

export interface WorkflowAuthorityContext {
  /** Currently active main run on the thread, or null when no main run is active. */
  readonly currentMainRunId: RunId | null;
  /** Run IDs known to be terminal, interrupted, cancelled, queued, or superseded. */
  readonly inactiveRunIds: ReadonlySet<RunId>;
  /** Whether the thread has any recorded runs. */
  readonly hasRuns: boolean;
}

const EMPTY_RUN_ID_SET: ReadonlySet<RunId> = new Set();

function isActiveMainRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "preparing" || status === "starting" || status === "running" || status === "waiting"
  );
}

export function deriveWorkflowAuthority(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>,
): WorkflowAuthorityContext {
  const len = runs.length;
  if (len === 0) {
    return {
      currentMainRunId: null,
      inactiveRunIds: EMPTY_RUN_ID_SET,
      hasRuns: false,
    };
  }
  let currentMainRun: Pick<OrchestrationV2Run, "id" | "ordinal" | "status"> | null = null;
  const inactiveRunIds = new Set<RunId>();
  for (let i = 0; i < len; i += 1) {
    const run = runs[i]!;
    if (
      isActiveMainRunStatus(run.status) &&
      (currentMainRun === null || run.ordinal > currentMainRun.ordinal)
    ) {
      if (currentMainRun !== null) {
        inactiveRunIds.add(currentMainRun.id);
      }
      currentMainRun = run;
    } else {
      inactiveRunIds.add(run.id);
    }
  }
  if (currentMainRun !== null) {
    inactiveRunIds.delete(currentMainRun.id);
  }
  return {
    currentMainRunId: currentMainRun?.id ?? null,
    inactiveRunIds,
    hasRuns: true,
  };
}

/**
 * Lightweight authority check for command dispatch when only `actorRunId` (at most one ID)
 * needs membership testing, avoiding allocating an O(N) Set of all historical runs.
 */
function deriveWorkflowAuthorityForActor(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>,
  actorRunId: RunId | undefined,
): WorkflowAuthorityContext {
  const len = runs.length;
  if (len === 0) {
    return {
      currentMainRunId: null,
      inactiveRunIds: EMPTY_RUN_ID_SET,
      hasRuns: false,
    };
  }
  let currentMainRun: Pick<OrchestrationV2Run, "id" | "ordinal" | "status"> | null = null;
  let actorSeenInRuns = false;
  for (let i = 0; i < len; i += 1) {
    const run = runs[i]!;
    if (actorRunId !== undefined && run.id === actorRunId) {
      actorSeenInRuns = true;
    }
    if (
      isActiveMainRunStatus(run.status) &&
      (currentMainRun === null || run.ordinal > currentMainRun.ordinal)
    ) {
      currentMainRun = run;
    }
  }
  const currentMainRunId = currentMainRun?.id ?? null;
  const actorIsInactive =
    actorRunId !== undefined &&
    actorSeenInRuns &&
    (currentMainRunId === null || actorRunId !== currentMainRunId);
  return {
    currentMainRunId,
    inactiveRunIds: actorIsInactive ? new Set([actorRunId]) : EMPTY_RUN_ID_SET,
    hasRuns: true,
  };
}

function resolveAuthoritativeOwnerRun(input: {
  readonly authority: WorkflowAuthorityContext;
  readonly actorRunId?: RunId | undefined;
  readonly actorRole?: ThreadWorkflowActorRole | undefined;
  readonly state: ThreadWorkflowState | null;
  readonly action: ThreadWorkflowPhaseOperation["action"];
}): Result.Result<RunId | null, string> {
  const { authority, actorRunId, actorRole, state, action } = input;
  if (actorRole === "child") {
    return Result.fail("Child or subagent completions cannot advance the parent workflow.");
  }
  if (actorRunId !== undefined) {
    if (authority.inactiveRunIds.has(actorRunId)) {
      return Result.fail(
        `Superseded or inactive run ${actorRunId} cannot advance the parent workflow.`,
      );
    }
    if (authority.currentMainRunId !== null && actorRunId !== authority.currentMainRunId) {
      return Result.fail(
        `Run ${actorRunId} is not the current main run (${authority.currentMainRunId}) and cannot advance the parent workflow.`,
      );
    }
    if (authority.hasRuns && authority.currentMainRunId === null) {
      return Result.fail(
        `No active main run is attached; run ${actorRunId} cannot advance the parent workflow.`,
      );
    }
    return Result.succeed(actorRunId);
  }
  if (actorRole === "main") {
    if (authority.currentMainRunId !== null) {
      return Result.succeed(authority.currentMainRunId);
    }
    if (authority.hasRuns && action !== "set_auto") {
      return Result.fail("No active main run is attached to advance the parent workflow.");
    }
    return Result.succeed(state?.ownerRunId ?? null);
  }
  return Result.succeed(authority.currentMainRunId ?? state?.ownerRunId ?? null);
}

const STAGE_BIT_FRAME = 1;
const STAGE_BIT_EXPLORE = 2;
const STAGE_BIT_BUILD = 4;
const STAGE_BIT_PROVE = 8;

function stageBit(stage: ThreadWorkflowCoreStage): number {
  switch (stage) {
    case "FRAME":
      return STAGE_BIT_FRAME;
    case "EXPLORE":
      return STAGE_BIT_EXPLORE;
    case "BUILD":
      return STAGE_BIT_BUILD;
    case "PROVE":
      return STAGE_BIT_PROVE;
  }
}

function stagesMask(stages: ReadonlyArray<ThreadWorkflowCoreStage>): number {
  let mask = 0;
  for (let i = 0; i < stages.length; i += 1) {
    mask |= stageBit(stages[i]!);
  }
  return mask;
}

function stagesFromMask(mask: number): Array<ThreadWorkflowCoreStage> {
  const out: Array<ThreadWorkflowCoreStage> = [];
  if (mask & STAGE_BIT_FRAME) out.push("FRAME");
  if (mask & STAGE_BIT_EXPLORE) out.push("EXPLORE");
  if (mask & STAGE_BIT_BUILD) out.push("BUILD");
  if (mask & STAGE_BIT_PROVE) out.push("PROVE");
  return out;
}

function addSatisfiedStageMask(
  existing: ReadonlyArray<ThreadWorkflowCoreStage>,
  addMask: number,
): Array<ThreadWorkflowCoreStage> {
  return stagesFromMask(stagesMask(existing) | addMask);
}

function removeSatisfiedStageMask(
  existing: ReadonlyArray<ThreadWorkflowCoreStage>,
  removeMask: number,
): Array<ThreadWorkflowCoreStage> {
  return stagesFromMask(stagesMask(existing) & ~removeMask);
}

function createInitialWorkflowState(
  nowIso: string,
  ownerRunId: RunId | null,
  auto = true,
): ThreadWorkflowState {
  return {
    stage: "FRAME",
    interruptedStage: null,
    auto,
    repairRound: 0,
    ownerRunId,
    planOnly: false,
    outcome: null,
    scope: null,
    acceptanceChecks: [],
    designDecision: null,
    observations: [],
    deliverable: null,
    workers: [],
    acceptedPlans: [],
    satisfiedStages: [],
    findings: [],
    blocker: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function mergeAcceptedPlan(
  existing: ReadonlyArray<ThreadWorkflowAcceptedPlan>,
  incoming:
    | {
        readonly planId: string;
        readonly summary?: string | undefined;
        readonly coveredStages: ReadonlyArray<ThreadWorkflowCoreStage>;
      }
    | undefined,
  nowIso: string,
): {
  readonly plans: ReadonlyArray<ThreadWorkflowAcceptedPlan>;
  readonly coveredMask: number;
} {
  if (incoming === undefined) {
    return { plans: existing, coveredMask: 0 };
  }
  const coveredMask = stagesMask(incoming.coveredStages);
  const normalized: ThreadWorkflowAcceptedPlan = {
    planId: incoming.planId,
    ...(incoming.summary === undefined ? {} : { summary: incoming.summary }),
    coveredStages: stagesFromMask(coveredMask),
    acceptedAt: nowIso,
  };
  const next: Array<ThreadWorkflowAcceptedPlan> = [];
  for (let i = 0; i < existing.length; i += 1) {
    const plan = existing[i]!;
    if (plan.planId !== incoming.planId) {
      next.push(plan);
    }
  }
  next.push(normalized);
  return { plans: next, coveredMask };
}

export function decideThreadWorkflowState(input: {
  readonly current: ThreadWorkflowState | null | undefined;
  readonly operation: ThreadWorkflowPhaseOperation;
  readonly authority: WorkflowAuthorityContext;
  readonly actorRunId?: RunId | undefined;
  readonly actorRole?: ThreadWorkflowActorRole | undefined;
  readonly now: DateTime.Utc;
}): Result.Result<ThreadWorkflowState, string> {
  const state = input.current ?? null;
  const ownerResult = resolveAuthoritativeOwnerRun({
    authority: input.authority,
    actorRunId: input.actorRunId,
    actorRole: input.actorRole,
    state,
    action: input.operation.action,
  });
  if (Result.isFailure(ownerResult)) {
    return Result.fail(ownerResult.failure);
  }
  const ownerRunId = ownerResult.success;
  const op = input.operation;

  switch (op.action) {
    case "set_auto": {
      const nowIso = DateTime.formatIso(input.now);
      const base = state ?? createInitialWorkflowState(nowIso, ownerRunId, op.auto);
      return Result.succeed({
        ...base,
        auto: op.auto,
        ownerRunId,
        updatedAt: nowIso,
      });
    }

    case "accept_plan": {
      const nowIso = DateTime.formatIso(input.now);
      const base = state ?? createInitialWorkflowState(nowIso, ownerRunId, true);
      const { plans, coveredMask } = mergeAcceptedPlan(base.acceptedPlans, op.plan, nowIso);
      return Result.succeed({
        ...base,
        ownerRunId,
        acceptedPlans: plans,
        satisfiedStages: addSatisfiedStageMask(base.satisfiedStages, coveredMask),
        updatedAt: nowIso,
      });
    }

    case "frame": {
      if (state !== null && state.stage === "BLOCKED") {
        return Result.fail("Workflow is BLOCKED; resume before re-framing.");
      }
      if (op.acceptanceChecks.length === 0) {
        return Result.fail("FRAME requires at least one acceptance check.");
      }
      const nowIso = DateTime.formatIso(input.now);
      const changed =
        state?.outcome != null && (state.outcome !== op.outcome || state.scope !== op.scope);
      const base =
        state === null || changed
          ? {
              ...createInitialWorkflowState(nowIso, ownerRunId, state?.auto),
              repairRound: state?.repairRound ?? 0,
            }
          : state;
      if (base.stage === "DONE") {
        return Result.fail("Workflow is DONE; frame a new outcome or scope to start another task.");
      }
      let priorById: Map<string, ThreadWorkflowAcceptanceCheck> | null = null;
      if (base.acceptanceChecks.length > 0) {
        priorById = new Map();
        for (let i = 0; i < base.acceptanceChecks.length; i += 1) {
          const check = base.acceptanceChecks[i]!;
          priorById.set(check.id, check);
        }
      }
      const seenIds = new Set<string>();
      const acceptanceChecks: Array<ThreadWorkflowAcceptanceCheck> = new Array(
        op.acceptanceChecks.length,
      );
      for (let i = 0; i < op.acceptanceChecks.length; i += 1) {
        const check = op.acceptanceChecks[i]!;
        if (seenIds.has(check.id)) {
          return Result.fail(`Duplicate acceptance check id: ${check.id}.`);
        }
        seenIds.add(check.id);
        const prior = priorById?.get(check.id);
        if (prior !== undefined && prior.description === check.description) {
          acceptanceChecks[i] = {
            ...prior,
            required: check.required ?? true,
            owner: check.owner === undefined ? prior.owner : check.owner,
          };
        } else {
          acceptanceChecks[i] = {
            id: check.id,
            description: check.description,
            required: check.required ?? true,
            status: "pending",
            owner: check.owner ?? null,
            evidence: null,
            verifiedAt: null,
            verifiedByRunId: null,
            verifiedRound: null,
          };
        }
      }
      const { plans, coveredMask } = mergeAcceptedPlan(base.acceptedPlans, op.acceptedPlan, nowIso);
      return Result.succeed({
        ...base,
        interruptedStage: null,
        blocker: null,
        auto: op.auto ?? base.auto,
        planOnly: op.planOnly ?? base.planOnly,
        ownerRunId,
        outcome: op.outcome,
        scope: op.scope,
        acceptanceChecks,
        acceptedPlans: plans,
        satisfiedStages: addSatisfiedStageMask(base.satisfiedStages, STAGE_BIT_FRAME | coveredMask),
        updatedAt: nowIso,
      });
    }

    case "explore": {
      if (state === null) {
        return Result.fail("Cannot enter EXPLORE before FRAME or an accepted plan.");
      }
      if (state.stage === "BLOCKED") {
        return Result.fail("Workflow is BLOCKED; resume before entering EXPLORE.");
      }
      if (state.stage === "BUILD" || state.stage === "PROVE" || state.stage === "DONE") {
        return Result.fail("Cannot return to EXPLORE without a blocking review or a new frame.");
      }
      const satisfiedMask = stagesMask(state.satisfiedStages);
      if ((satisfiedMask & STAGE_BIT_FRAME) === 0) {
        return Result.fail("FRAME must be satisfied before entering EXPLORE.");
      }
      if (op.observations.length === 0) {
        return Result.fail(
          "EXPLORE requires at least one observation supporting the design decision.",
        );
      }
      const nowIso = DateTime.formatIso(input.now);
      const { plans, coveredMask } = mergeAcceptedPlan(
        state.acceptedPlans,
        op.acceptedPlan,
        nowIso,
      );
      return Result.succeed({
        ...state,
        stage: "EXPLORE",
        ownerRunId,
        designDecision: op.designDecision,
        observations: [...op.observations],
        acceptedPlans: plans,
        satisfiedStages: stagesFromMask(satisfiedMask | STAGE_BIT_EXPLORE | coveredMask),
        updatedAt: nowIso,
      });
    }

    case "build": {
      if (state === null) {
        return Result.fail("Cannot enter BUILD before FRAME and EXPLORE.");
      }
      if (state.stage === "BLOCKED") {
        return Result.fail("Workflow is BLOCKED; resume before entering BUILD.");
      }
      if (state.stage === "PROVE" || state.stage === "DONE") {
        return Result.fail("Cannot return to BUILD without a blocking review or a new frame.");
      }
      const satisfiedMask = stagesMask(state.satisfiedStages);
      if (
        (satisfiedMask & (STAGE_BIT_FRAME | STAGE_BIT_EXPLORE)) !==
        (STAGE_BIT_FRAME | STAGE_BIT_EXPLORE)
      ) {
        return Result.fail("FRAME and EXPLORE must be satisfied before entering BUILD.");
      }
      const nowIso = DateTime.formatIso(input.now);
      let workers: ReadonlyArray<ThreadWorkflowWorker> = state.workers;
      if (op.workers !== undefined && op.workers.length > 0) {
        const workersById = new Map<string, ThreadWorkflowWorker>();
        for (let i = 0; i < state.workers.length; i += 1) {
          const worker = state.workers[i]!;
          workersById.set(worker.workerId, worker);
        }
        for (let i = 0; i < op.workers.length; i += 1) {
          const worker = op.workers[i]!;
          const prior = workersById.get(worker.workerId);
          const role = worker.role ?? prior?.role;
          if (prior?.origin) {
            workersById.set(worker.workerId, {
              ...prior,
              scope: worker.scope,
              role,
            });
            continue;
          }
          workersById.set(worker.workerId, {
            workerId: worker.workerId,
            scope: worker.scope,
            ...(role === undefined ? {} : { role }),
            status: worker.status,
            ownerRunId:
              worker.ownerRunId !== undefined
                ? worker.ownerRunId
                : prior === undefined
                  ? ownerRunId
                  : prior.ownerRunId,
            updatedAt: nowIso,
          });
        }
        workers = [...workersById.values()];
      }
      return Result.succeed({
        ...state,
        stage: "BUILD",
        ownerRunId,
        deliverable: op.deliverable,
        workers,
        satisfiedStages: stagesFromMask(satisfiedMask | STAGE_BIT_BUILD),
        updatedAt: nowIso,
      });
    }

    case "prove": {
      if (state === null) {
        return Result.fail("Cannot enter PROVE before FRAME.");
      }
      if (state.stage === "BLOCKED") {
        return Result.fail("Workflow is BLOCKED; resume before entering PROVE.");
      }
      if (state.stage === "DONE") {
        return Result.fail("Workflow is already DONE.");
      }
      const satisfiedMask = stagesMask(state.satisfiedStages);
      if (
        (satisfiedMask & (STAGE_BIT_FRAME | STAGE_BIT_EXPLORE)) !==
        (STAGE_BIT_FRAME | STAGE_BIT_EXPLORE)
      ) {
        return Result.fail("FRAME and EXPLORE must be satisfied before entering PROVE.");
      }
      if (!state.planOnly && (satisfiedMask & STAGE_BIT_BUILD) === 0) {
        return Result.fail("BUILD must be satisfied before entering PROVE (unless planOnly).");
      }
      if (op.evidence.length === 0) {
        return Result.fail("PROVE requires at least one acceptance check evidence entry.");
      }
      const nowIso = DateTime.formatIso(input.now);
      let acceptanceChecks: Array<ThreadWorkflowAcceptanceCheck>;
      if (op.evidence.length === 1) {
        const update = op.evidence[0]!;
        let foundIndex = -1;
        for (let i = 0; i < state.acceptanceChecks.length; i += 1) {
          if (state.acceptanceChecks[i]!.id === update.checkId) {
            foundIndex = i;
            break;
          }
        }
        if (foundIndex === -1) {
          return Result.fail(`Unknown acceptance check id: ${update.checkId}.`);
        }
        const existing = state.acceptanceChecks[foundIndex]!;
        acceptanceChecks = state.acceptanceChecks.slice();
        acceptanceChecks[foundIndex] = {
          ...existing,
          status: update.status,
          evidence: update.evidence,
          owner: update.owner === undefined ? existing.owner : update.owner,
          verifiedAt: nowIso,
          verifiedByRunId: ownerRunId,
          verifiedRound: state.repairRound,
        };
      } else {
        const updatesById = new Map<string, (typeof op.evidence)[number]>();
        for (let i = 0; i < op.evidence.length; i += 1) {
          const item = op.evidence[i]!;
          updatesById.set(item.checkId, item);
        }
        let matchedCount = 0;
        acceptanceChecks = new Array(state.acceptanceChecks.length);
        for (let i = 0; i < state.acceptanceChecks.length; i += 1) {
          const check = state.acceptanceChecks[i]!;
          const update = updatesById.get(check.id);
          if (update === undefined) {
            acceptanceChecks[i] = check;
          } else {
            matchedCount += 1;
            acceptanceChecks[i] = {
              ...check,
              status: update.status,
              evidence: update.evidence,
              owner: update.owner === undefined ? check.owner : update.owner,
              verifiedAt: nowIso,
              verifiedByRunId: ownerRunId,
              verifiedRound: state.repairRound,
            };
          }
        }
        if (matchedCount < updatesById.size) {
          const existingIds = new Set<string>();
          for (let i = 0; i < state.acceptanceChecks.length; i += 1) {
            existingIds.add(state.acceptanceChecks[i]!.id);
          }
          for (let i = 0; i < op.evidence.length; i += 1) {
            const item = op.evidence[i]!;
            if (!existingIds.has(item.checkId)) {
              return Result.fail(`Unknown acceptance check id: ${item.checkId}.`);
            }
          }
        }
      }
      return Result.succeed({
        ...state,
        stage: "PROVE",
        ownerRunId,
        acceptanceChecks,
        satisfiedStages: stagesFromMask(satisfiedMask | STAGE_BIT_PROVE),
        updatedAt: nowIso,
      });
    }

    case "review": {
      if (state === null) {
        return Result.fail("Cannot submit review findings before workflow starts.");
      }
      if (state.stage === "BLOCKED") {
        return Result.fail("Workflow is BLOCKED; resume before submitting review findings.");
      }
      if (state.stage === "DONE") {
        return Result.fail("Workflow is already DONE.");
      }
      if (op.findings.length === 0) {
        return Result.fail("Review requires at least one finding.");
      }
      let hasBlocking = false;
      let hasDesignInvalidation = false;
      let checkIds: Set<string> | null = null;
      let affectedCheckIds: Set<string> | null = null;
      for (let i = 0; i < op.findings.length; i += 1) {
        const finding = op.findings[i]!;
        if (!isBlockingWorkflowFindingCategory(finding.category)) continue;
        hasBlocking = true;
        if (finding.category === "design_invalidation") {
          hasDesignInvalidation = true;
        }
        const affected = finding.affectedCheckIds;
        if (affected !== undefined && affected.length > 0) {
          if (checkIds === null) {
            checkIds = new Set<string>();
            for (let j = 0; j < state.acceptanceChecks.length; j += 1) {
              checkIds.add(state.acceptanceChecks[j]!.id);
            }
          }
          if (affectedCheckIds === null) {
            affectedCheckIds = new Set<string>();
          }
          for (let j = 0; j < affected.length; j += 1) {
            const checkId = affected[j]!;
            if (!checkIds.has(checkId)) {
              return Result.fail(
                `Blocking finding ${finding.id} references unknown check ${checkId}.`,
              );
            }
            affectedCheckIds.add(checkId);
          }
        }
      }
      const nowIso = DateTime.formatIso(input.now);
      const nextRepairRound = hasBlocking ? state.repairRound + 1 : state.repairRound;
      const recordedFindings: Array<ThreadWorkflowFinding> = new Array(op.findings.length);
      for (let i = 0; i < op.findings.length; i += 1) {
        const finding = op.findings[i]!;
        recordedFindings[i] = {
          id: finding.id,
          summary: finding.summary,
          category: finding.category,
          blocking: isBlockingWorkflowFindingCategory(finding.category),
          affectedCheckIds: finding.affectedCheckIds ? [...finding.affectedCheckIds] : [],
          recordedAt: nowIso,
          repairRound: nextRepairRound,
        };
      }
      if (!hasBlocking) {
        // Non-blocking suggestions/cleanups never reopen work or clear check evidence.
        return Result.succeed({
          ...state,
          ownerRunId,
          findings: [...state.findings, ...recordedFindings],
          updatedAt: nowIso,
        });
      }
      const routeToExplore = hasDesignInvalidation || state.planOnly;
      if (
        !state.satisfiedStages.includes("FRAME") ||
        (!routeToExplore && !state.satisfiedStages.includes("EXPLORE"))
      ) {
        return Result.fail("Cannot reopen a repair phase before its prerequisites are satisfied.");
      }
      const targetStage: ThreadWorkflowCoreStage = routeToExplore ? "EXPLORE" : "BUILD";
      const invalidatedMask = routeToExplore
        ? STAGE_BIT_EXPLORE | STAGE_BIT_BUILD | STAGE_BIT_PROVE
        : STAGE_BIT_BUILD | STAGE_BIT_PROVE;
      let acceptanceChecks: ReadonlyArray<ThreadWorkflowAcceptanceCheck> = state.acceptanceChecks;
      if (affectedCheckIds !== null && affectedCheckIds.size > 0) {
        const updatedChecks: Array<ThreadWorkflowAcceptanceCheck> = new Array(
          state.acceptanceChecks.length,
        );
        for (let i = 0; i < state.acceptanceChecks.length; i += 1) {
          const check = state.acceptanceChecks[i]!;
          updatedChecks[i] = affectedCheckIds.has(check.id)
            ? {
                ...check,
                status: "pending" as const,
                evidence: null,
                verifiedAt: null,
                verifiedByRunId: null,
                verifiedRound: null,
              }
            : check;
        }
        acceptanceChecks = updatedChecks;
      }
      return Result.succeed({
        ...state,
        stage: targetStage,
        ownerRunId,
        repairRound: nextRepairRound,
        acceptanceChecks,
        satisfiedStages: removeSatisfiedStageMask(state.satisfiedStages, invalidatedMask),
        findings: [...state.findings, ...recordedFindings],
        updatedAt: nowIso,
      });
    }

    case "block": {
      if (state === null) {
        return Result.fail("Cannot enter BLOCKED before workflow starts.");
      }
      if (state.stage === "DONE") {
        return Result.fail("Cannot block a workflow that is already DONE.");
      }
      const nowIso = DateTime.formatIso(input.now);
      const interruptedStage: ThreadWorkflowCoreStage =
        state.stage === "BLOCKED" ? (state.interruptedStage ?? "FRAME") : state.stage;
      return Result.succeed({
        ...state,
        stage: "BLOCKED",
        interruptedStage,
        ownerRunId,
        blocker: {
          reason: op.reason,
          resumeCondition: op.resumeCondition,
          blockedAt: nowIso,
        },
        updatedAt: nowIso,
      });
    }

    case "resume": {
      if (state === null) {
        return Result.fail("Cannot resume before workflow starts.");
      }
      const nowIso = DateTime.formatIso(input.now);
      if (state.stage === "BLOCKED") {
        return Result.succeed({
          ...state,
          stage: state.interruptedStage ?? "FRAME",
          interruptedStage: null,
          blocker: null,
          ownerRunId,
          updatedAt: nowIso,
        });
      }
      // Reconnecting after main run interruption preserves stage, scope, owners, and evidence.
      return Result.succeed({
        ...state,
        ownerRunId,
        updatedAt: nowIso,
      });
    }

    case "complete": {
      if (state === null) {
        return Result.fail("Cannot complete before workflow starts.");
      }
      if (state.stage === "BLOCKED") {
        return Result.fail("Workflow is BLOCKED; resume and prove checks before completing.");
      }
      const satisfiedMask = stagesMask(state.satisfiedStages);
      const requiredStagesMask = STAGE_BIT_FRAME | STAGE_BIT_EXPLORE | STAGE_BIT_PROVE;
      if ((satisfiedMask & requiredStagesMask) !== requiredStagesMask) {
        return Result.fail("FRAME, EXPLORE, and PROVE must be satisfied before entering DONE.");
      }
      if (!state.planOnly && (satisfiedMask & STAGE_BIT_BUILD) === 0) {
        return Result.fail("BUILD must be satisfied before entering DONE (unless planOnly).");
      }
      if (state.acceptanceChecks.length === 0) {
        return Result.fail("Cannot complete without acceptance checks.");
      }
      let missingIds: Array<string> | null = null;
      for (let i = 0; i < state.acceptanceChecks.length; i += 1) {
        const check = state.acceptanceChecks[i]!;
        if (
          check.required &&
          (check.status !== "passed" ||
            check.evidence === null ||
            check.evidence.trim().length === 0)
        ) {
          if (missingIds === null) missingIds = [];
          missingIds.push(check.id);
        }
      }
      if (missingIds !== null) {
        return Result.fail(
          `Cannot enter DONE; required acceptance check(s) lack passing evidence: ${missingIds.join(", ")}.`,
        );
      }
      const nowIso = DateTime.formatIso(input.now);
      return Result.succeed({
        ...state,
        stage: "DONE",
        interruptedStage: null,
        blocker: null,
        ownerRunId,
        updatedAt: nowIso,
      });
    }
  }
}

export function decideThreadWorkflowCommand(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>;
  readonly command: ThreadWorkflowPhaseCommand;
  readonly now: DateTime.Utc;
}): Result.Result<OrchestrationV2AppThread, string> {
  if (input.thread.deletedAt !== null) {
    return Result.fail(`Thread ${input.thread.id} is deleted.`);
  }
  const authority = deriveWorkflowAuthorityForActor(input.runs, input.command.actorRunId);
  const nextState = decideThreadWorkflowState({
    current: input.thread.workflowState,
    operation: input.command.operation,
    authority,
    actorRunId: input.command.actorRunId,
    actorRole: input.command.actorRole,
    now: input.now,
  });
  if (Result.isFailure(nextState)) {
    return Result.fail(nextState.failure);
  }
  return Result.succeed({
    ...input.thread,
    workflowState: nextState.success,
    updatedAt: input.now,
  });
}
