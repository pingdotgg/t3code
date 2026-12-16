import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import type { ThreadStructureTurnItem } from "./models.ts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.status === "cancelled" &&
      (item.type === "run_interrupt_request" ||
        item.type === "run_interrupt_result" ||
        (item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)))
  );
}

/** A reply the provider withdrew after a retry replaced it; it has nothing to show. */
export function turnItemIsWithdrawnReply(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "assistant_message" &&
    item.status === "cancelled" &&
    item.text.length === 0 &&
    !item.attachments?.length
  );
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  for (const run of runs) {
    if (run.workspacePreparation === undefined) continue;
    if (
      run.status === "failed" ||
      (run.status === "interrupted" &&
        run.startedAt === null &&
        run.workspacePreparation.type === "worktree")
    ) {
      stoppedRuns.set(run.id, run.status);
    }
  }
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (stoppedRuns.size === 0) return retryable;
  for (const item of items) {
    if (item.runId === null) continue;
    const runStatus = stoppedRuns.get(item.runId);
    if (
      (runStatus === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (runStatus === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      retryable.add(item.runId);
    }
  }
  return retryable;
}

type ApprovalRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;

/** "Approved by plugin …" or "Declined by plugin …" when a plugin answered the approval, else undefined. */
export function approvalResolutionLabel(item: OrchestrationV2TurnItem): string | undefined {
  if (item.type !== "approval_request" || item.resolvedBy === undefined) return undefined;
  const verb = item.resolvedBy.decision === "accept" ? "Approved" : "Declined";
  return `${verb} by plugin ${item.resolvedBy.pluginName || item.resolvedBy.pluginId}`;
}

/** The approval's prompt, then the answering plugin's reason when it gave one. */
export function approvalRequestDetail(item: ApprovalRequestItem): string | undefined {
  const parts = [item.prompt, item.resolvedBy?.reason].filter(
    (part): part is string => part !== undefined && part.trim() !== "",
  );
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** The answering plugin and its reason as one line for inspectors, else undefined. */
export function approvalResolutionDetail(item: OrchestrationV2TurnItem): string | undefined {
  const label = approvalResolutionLabel(item);
  const reason = item.type === "approval_request" ? item.resolvedBy?.reason?.trim() : undefined;
  return label === undefined || !reason ? label : `${label}: ${reason}`;
}
