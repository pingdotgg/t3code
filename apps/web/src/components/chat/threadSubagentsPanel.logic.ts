import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { RuntimeSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  isSubagentShellActive,
  resolveOverviewSubagentStopTarget,
  resolveShellReconciledSubagentTiming,
  type OverviewSubagentStopTarget,
  type SubagentShellTimingSource,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  subagentCardDetail,
  subagentCardPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import { resolveActiveThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import {
  isOrchestrationV2WorkActive,
  type NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type PanelSubagentStopTarget = OverviewSubagentStopTarget;

export function toSubagentElapsedInput(input: {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
}) {
  return {
    status: input.status,
    startedAt: input.startedAt ? DateTime.formatIso(input.startedAt) : null,
    completedAt: input.completedAt ? DateTime.formatIso(input.completedAt) : null,
  };
}

export function projectionToTimingSource(
  projection: Pick<ThreadStructure, "runs"> | null | undefined,
): SubagentShellTimingSource | null {
  if (projection == null) return null;
  const liveRun = resolveActiveThreadRun(projection);
  const latestRun = projection.runs.reduce<OrchestrationV2Run | null>(
    (best, run) => (best === null || run.ordinal >= best.ordinal ? run : best),
    null,
  );
  return {
    status: liveRun?.status ?? latestRun?.status ?? "idle",
    activityRunStatus: liveRun?.status ?? null,
    activityRunStartedAt: liveRun?.startedAt ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    updatedAt:
      liveRun?.startedAt ??
      latestRun?.completedAt ??
      latestRun?.startedAt ??
      latestRun?.requestedAt ??
      null,
  };
}

export function reconcileProjectedSubagent<
  Agent extends Pick<
    RuntimeSubagent,
    "status" | "startedAt" | "completedAt" | "updatedAt" | "progress" | "result" | "error"
  >,
>(
  agent: Agent | null | undefined,
  childShell: SubagentShellTimingSource | null | undefined,
): Agent | null {
  if (!agent || !childShell || isOrchestrationV2WorkActive(agent.status)) return agent ?? null;
  const parsed = Date.parse(agent.completedAt ?? agent.updatedAt ?? agent.startedAt ?? "");
  const timing = resolveShellReconciledSubagentTiming(
    Number.isFinite(parsed) ? parsed : 0,
    childShell,
  );
  if (timing === null) return agent;
  return {
    ...agent,
    status: timing.status,
    startedAt: timing.startedAt ? DateTime.formatIso(timing.startedAt) : null,
    completedAt: timing.completedAt ? DateTime.formatIso(timing.completedAt) : null,
    updatedAt: timing.updatedAt ? DateTime.formatIso(timing.updatedAt) : agent.updatedAt,
    progress: null,
    result: null,
    error: null,
  };
}

export function resolvePanelSubagentStopTarget(input: {
  readonly subagent: OrchestrationV2Subagent | null | undefined;
  readonly childThreadId: ThreadId | null;
  readonly childThread: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource"> | null;
  readonly active: boolean;
  readonly canOperate: boolean;
  readonly canOperateWorkflow: boolean;
}): PanelSubagentStopTarget | null {
  const target = resolveOverviewSubagentStopTarget({
    subagent: input.subagent ?? null,
    childThreadId: input.childThreadId,
    childShell: input.childThread,
    active: input.active,
  });
  if (target === null) return null;
  return (target.kind === "workflow" ? input.canOperateWorkflow : input.canOperate) ? target : null;
}

/** Whether any direct, nested, remote, or directly prompted child subagent is actively running. */
export function hasActiveFamilySubagents(input: {
  readonly projectedSubagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "status">>;
  readonly pendingSubagentTasks: ReadonlyArray<unknown>;
  readonly runningSubagentCount: number;
  readonly childSubagentShells: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">
  >;
  readonly reopenedRemoteTaskIds: ReadonlySet<NodeId>;
}): boolean {
  return (
    input.pendingSubagentTasks.length > 0 ||
    input.runningSubagentCount > 0 ||
    input.reopenedRemoteTaskIds.size > 0 ||
    input.projectedSubagents.some((agent) => isOrchestrationV2WorkActive(agent.status)) ||
    input.childSubagentShells.some(isSubagentShellActive)
  );
}

/**
 * Stable key and active-id key representing the thread's subagents for proactive panel tracking.
 * Excludes workflow member threads (covered by their workflow id) and idle non-projected shells.
 * A child's key and its records (spawn plus each follow-up) share one `|`-joined entry, which
 * counts as already offered when any of its members was.
 */
export function deriveProactiveSubagentsKey(input: {
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "id" | "childThreadId" | "remoteChild" | "status" | "workflow">
  >;
  readonly childSubagentShells: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "id" | "activityRunStatus" | "status">
  >;
  readonly reopenedRemoteTaskIds?: ReadonlySet<NodeId> | undefined;
}): {
  readonly key: string | null;
  readonly activeKey: string | null;
} {
  const keys = new Set<string>();
  const activeIds = new Set<string>();
  const childRecords = new Map<string, { ids: string[]; active: boolean }>();
  const projectedChildThreadIds = new Set<ThreadId>();
  const activeShellIds = new Set(
    input.childSubagentShells.filter(isSubagentShellActive).map((shell) => shell.id),
  );
  for (const subagent of input.subagents) {
    if (subagent.childThreadId !== null) projectedChildThreadIds.add(subagent.childThreadId);
    const workflowAgents = subagent.workflow?.agents ?? [];
    for (const agent of workflowAgents) {
      if (agent.childThreadId != null) projectedChildThreadIds.add(agent.childThreadId as ThreadId);
    }
    const shellActive =
      (subagent.childThreadId !== null && activeShellIds.has(subagent.childThreadId)) ||
      workflowAgents.some(
        (agent) =>
          agent.childThreadId != null && activeShellIds.has(agent.childThreadId as ThreadId),
      );
    const active =
      isOrchestrationV2WorkActive(subagent.status) ||
      shellActive ||
      input.reopenedRemoteTaskIds?.has(subagent.id) === true;
    const childKey = subagentChildKey(subagent);
    const groupKey = childKey ?? subagent.id;
    const records = childRecords.get(groupKey);
    if (records === undefined) {
      childRecords.set(groupKey, {
        ids: childKey === null ? [subagent.id] : [childKey, subagent.id],
        active,
      });
    } else {
      records.ids.push(subagent.id);
      records.active ||= active;
    }
  }
  for (const records of childRecords.values()) {
    const entry = records.ids.toSorted().join("|");
    keys.add(entry);
    if (records.active) activeIds.add(entry);
  }
  for (const shell of input.childSubagentShells) {
    if (!projectedChildThreadIds.has(shell.id) && activeShellIds.has(shell.id)) {
      const shellKey = `thread:${shell.id}`;
      keys.add(shellKey);
      activeIds.add(shellKey);
    }
  }
  return {
    key: keys.size === 0 ? null : [...keys].sort().join(","),
    activeKey: activeIds.size === 0 ? null : [...activeIds].sort().join(","),
  };
}

function subagentChildKey(
  subagent: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">,
): string | null {
  if (subagent.childThreadId !== null) return `thread:${subagent.childThreadId}`;
  const remote = subagent.remoteChild;
  return remote === undefined ? null : `remote:${remote.environmentId}:${remote.threadId}`;
}

const MODEL_NOTICE =
  /^Requested model [^;\n]+;\s*the provider reported running [^\n]+?\.(?=\s|$)\s*/i;

function withoutModelNotice(text: string | null | undefined) {
  if (!text) return text;
  const rest = text.replace(MODEL_NOTICE, "");
  return rest.trim().length > 0 ? rest : text;
}

/** A panel row's one-line preview: the subagent's own detail, else the child's latest reply. */
export function panelSubagentPreview(
  subagent: {
    readonly status: OrchestrationV2TurnItemStatus;
    readonly result?: string | null | undefined;
    readonly progress?: string | null | undefined;
  } | null,
  latestReply?: string | null,
): string | null {
  if (subagent && (subagent.result?.trim() || subagent.progress?.trim())) {
    return subagentCardPreview({
      status: subagent.status,
      result: withoutModelNotice(subagent.result),
      progress: withoutModelNotice(subagent.progress),
    });
  }
  return subagentCardDetail(withoutModelNotice(latestReply));
}
