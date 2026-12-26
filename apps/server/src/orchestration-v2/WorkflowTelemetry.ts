import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  workflowUsage,
  type ThreadWorkflowState,
  type ThreadWorkflowWorker,
} from "@t3tools/contracts/workflow";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

const MAX_EXECUTIONS = 32;
const MAX_TURNS = 128;

// The first child run belongs to the fork node. Later independent prompts can reuse that thread.
export function workflowTaskId(
  run: Pick<OrchestrationV2Run, "ordinal" | "delegatedTaskId"> | undefined,
  forkNode: OrchestrationV2Subagent["id"] | undefined,
) {
  return run?.delegatedTaskId ?? (run?.ordinal === 1 ? forkNode : undefined);
}

function workerStatus(status: OrchestrationV2Subagent["status"]): ThreadWorkflowWorker["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "cancelled":
    case "interrupted":
      return "cancelled";
    case "failed":
    case "waiting":
      return "blocked";
    default:
      return "active";
  }
}

export function projectWorkflowTelemetry(
  state: ThreadWorkflowState,
  task: OrchestrationV2Subagent | undefined,
  turn?: OrchestrationV2ProviderTurn,
): ThreadWorkflowState {
  const previous = task && state.workers.find((worker) => worker.workerId === task.id);
  if (
    task &&
    !previous &&
    task.runId !== state.ownerRunId &&
    task.startedAt &&
    DateTime.toEpochMillis(task.startedAt) < Date.parse(state.createdAt)
  )
    return state;
  if (
    task &&
    !turn &&
    previous?.origin &&
    DateTime.toEpochMillis(task.updatedAt) < Date.parse(previous.updatedAt)
  )
    return state;
  if (!task && !turn) return state;
  let turns = state.usageTurns ?? [];
  let truncated = state.usageTruncated;
  if (turn && !turn.turnTokenUsage?.localCommand) {
    const usage = turn.turnTokenUsage;
    const snapshot = {
      turnId: turn.id,
      workerId: task?.id ?? null,
      usageStatus: usage?.usageStatus ?? "unavailable",
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
    } as const;
    const index = turns.findIndex((row) => row.turnId === turn.id);
    // Keep identities when full: replay of an evicted turn must never add its usage again.
    if (index >= 0) {
      if (usage) turns = turns.with(index, snapshot);
    } else if (turns.length < MAX_TURNS) turns = [...turns, snapshot];
    else truncated = true;
  }
  let workers = state.workers;
  if (task) {
    const selected = task.modelSelection;
    const effort =
      selected &&
      (getModelSelectionStringOptionValue(selected, "reasoningEffort") ??
        getModelSelectionStringOptionValue(selected, "effort") ??
        getModelSelectionStringOptionValue(selected, "thinking") ??
        getModelSelectionStringOptionValue(selected, "variant"));
    const name = task.title?.trim().slice(0, 100) || previous?.name || task.id;
    const reportedModels = turn?.turnTokenUsage?.models;
    const executedModel =
      turn?.model ??
      (reportedModels?.length === 1 ? reportedModels[0] : undefined) ??
      task.executedModel ??
      previous?.executedModel ??
      (task.origin === "provider_native" ? task.model?.trim() : undefined);
    const worker: ThreadWorkflowWorker = {
      workerId: task.id,
      name,
      scope: previous?.scope ?? name,
      role: task.workerRole ?? previous?.role,
      workerDecision: task.workerDecision ?? previous?.workerDecision,
      origin: task.origin,
      provider: task.providerInstanceId,
      selectedProvider: selected?.instanceId ?? previous?.selectedProvider,
      selectedModel:
        selected?.model ??
        (task.origin === "app_owned" ? task.model : null) ??
        previous?.selectedModel,
      selectedEffort: effort ?? previous?.selectedEffort,
      executedModel,
      executedEffort: turn?.model
        ? turn.reasoningEffort
        : task.origin === "provider_native" && selected?.model === executedModel
          ? effort
          : previous?.executedModel === executedModel
            ? previous?.executedEffort
            : undefined,
      delegationContext:
        task.origin === "app_owned" &&
        task.status === "completed" &&
        task.workerToolOutputBytes &&
        task.result?.trim() &&
        task.prompt.trim()
          ? {
              toolBytes: task.workerToolOutputBytes,
              handoffBytes: Buffer.byteLength(task.prompt) + Buffer.byteLength(task.result),
            }
          : undefined,
      ownerRunId: task.runId,
      executionStatus: task.status,
      status: workerStatus(task.status),
      updatedAt: IsoDateTime.make(DateTime.formatIso(task.updatedAt)),
      usage: workflowUsage(
        turns.filter((row) => row.workerId === task.id),
        truncated,
      ),
    };
    if (previous) workers = workers.map((row) => (row === previous ? worker : row));
    else workers = [...workers, worker];
    // Bound history, not concurrency. A waiting worker can still resume.
    const executions = workers.filter((row) => row.origin);
    if (executions.length > MAX_EXECUTIONS) {
      const oldest = executions.find(
        (row) => row.status !== "active" && row.executionStatus !== "waiting",
      );
      if (oldest) {
        workers = workers.filter((row) => row !== oldest);
        truncated = true;
      }
    }
  }
  return { ...state, workers, usageTurns: turns, usageTruncated: truncated };
}
