import * as DateTime from "effect/DateTime";

import type { RunAttemptId } from "./baseSchemas.ts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  ThreadGroup,
} from "./orchestrationV2.ts";
import type { ProjectIconOverride } from "./project.ts";

// Pure predicates split out of orchestrationV2.ts so thread-list rendering does not evaluate
// the full RPC/projection Schema graph before first paint.
export const isListedThreadLineage = (lineage: OrchestrationV2AppThreadLineage): boolean =>
  lineage.relationshipToParent !== "subagent" &&
  lineage.sideChat !== true &&
  lineage.workflowStep !== true;

const iconKey = (icon: ProjectIconOverride | undefined) =>
  icon === undefined
    ? ""
    : icon.kind === "emoji"
      ? `emoji:${icon.emoji}`
      : `${icon.kind}:${icon.kind === "lucide" ? icon.name : icon.text}:${icon.color}`;

export const sameThreadGroup = (
  a: ThreadGroup | null | undefined,
  b: ThreadGroup | null | undefined,
) => a?.id === b?.id && a?.name === b?.name && iconKey(a?.icon) === iconKey(b?.icon);

export function isProviderNativeSubagentThread(thread: {
  readonly lineage: Pick<OrchestrationV2AppThreadLineage, "relationshipToParent">;
  readonly creationSource: OrchestrationV2AppThread["creationSource"];
}): boolean {
  return thread.lineage.relationshipToParent === "subagent" && thread.creationSource === "provider";
}

export function orchestrationV2RunWorkStartedAt(
  run: Pick<OrchestrationV2Run, "workStartedAt" | "startedAt" | "requestedAt">,
): OrchestrationV2Run["requestedAt"] {
  return run.workStartedAt ?? run.startedAt ?? run.requestedAt;
}

export function isOrchestrationV2WorkActive(
  status: OrchestrationV2ExecutionNode["status"],
): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export function latestProviderTurnForAttempt<
  Turn extends Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal">,
>(
  providerTurns: ReadonlyArray<Turn>,
  attemptId: RunAttemptId | null | undefined,
): Turn | undefined {
  let latest: Turn | undefined;
  for (const turn of providerTurns) {
    if (attemptId == null || turn.runAttemptId !== attemptId) continue;
    if (latest === undefined || turn.ordinal > latest.ordinal) latest = turn;
  }
  return latest;
}

export function isOlderSettledThreadShell(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "lineage" | "delegatedFrom" | "settledOverride" | "settledAt"
  >,
  beforeMs: number,
): boolean {
  return (
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom == null &&
    thread.settledOverride === "settled" &&
    thread.settledAt !== null &&
    DateTime.toEpochMillis(thread.settledAt) < beforeMs
  );
}
