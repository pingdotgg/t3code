import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { resolveSubagentStopTarget } from "@t3tools/client-runtime/state/thread-subagents";
import { resolveActiveThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  isParentThreadRelationship,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  selectLatestSubagentsByChildThread,
  threadRelationshipRowStatus,
  type ThreadRelationshipEdge,
  type ThreadRelationshipGraph,
  type ThreadRelationshipWalkRow,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  isOrchestrationV2WorkActive,
  type NodeId,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { m, type MessageResolver } from "~/i18n/messages";
import { shellParentThreadId } from "~/state/entities";

export type RemoteSubagentEntry = OrchestrationV2Subagent & {
  readonly remoteChild: OrchestrationV2RemoteTaskChild;
};

export interface ProjectedSubagentRecord extends RuntimeSubagent {
  readonly id: NodeId;
  readonly threadId: ThreadId;
  readonly childThreadId: ThreadId | null;
  readonly runId: RunId | null;
  readonly nativeTaskRef: OrchestrationV2Subagent["nativeTaskRef"];
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly modelSelection: OrchestrationV2Subagent["modelSelection"];
  readonly rawSubagent: OrchestrationV2Subagent;
}

export type SubagentPanelParentItem =
  | {
      readonly kind: "parent";
      readonly key: string;
      readonly threadId: ThreadId;
      readonly edge: ThreadRelationshipEdge;
      readonly shell: OrchestrationV2ThreadShell | null;
      readonly status: string | null;
      readonly isMergeTarget: boolean;
    }
  | {
      readonly kind: "delegated-from";
      readonly key: string;
      readonly delegatedFrom: OrchestrationV2DelegatedFrom;
    };

export interface LocalSubagentPanelLine {
  readonly kind: "subagent";
  readonly key: string;
  readonly depth: number;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId | null;
  readonly subagent: ProjectedSubagentRecord | null;
  readonly childShell: OrchestrationV2ThreadShell | null;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly active: boolean;
  readonly subtreeActive: boolean;
  readonly childCount: number;
  readonly workflowGroup: SubagentWorkflowGroup | null;
  readonly timing: SubagentDisplayTiming | null;
  readonly updatedAt: string | null;
  readonly sortTimeMs: number;
}

export interface RemoteSubagentPanelLine {
  readonly kind: "remote-subagent";
  readonly key: string;
  readonly depth: number;
  readonly agent: RemoteSubagentEntry;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly active: boolean;
  readonly subtreeActive: boolean;
  readonly updatedAt: string | null;
  readonly sortTimeMs: number;
}

export type SubagentPanelLine = LocalSubagentPanelLine | RemoteSubagentPanelLine;

export interface RelatedThreadPanelItem {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly edge: ThreadRelationshipEdge;
  readonly shell: OrchestrationV2ThreadShell | null;
  readonly status: string | null;
  readonly isSideChat: boolean;
}

export interface ThreadSubagentsPanelSummary {
  readonly totalSubagents: number;
  readonly statuses: ReadonlyArray<OrchestrationV2TurnItemStatus>;
  readonly activeCount: number;
  readonly attentionCount: number;
  readonly parentCount: number;
  readonly sideChatCount: number;
  readonly relatedCount: number;
}

export interface ThreadSubagentsPanelModel {
  readonly graph: ThreadRelationshipGraph;
  readonly parentItems: ReadonlyArray<SubagentPanelParentItem>;
  readonly subagentLines: ReadonlyArray<SubagentPanelLine>;
  readonly workflowMemberDescendants: ReadonlyMap<ThreadId, ReadonlyArray<LocalSubagentPanelLine>>;
  readonly sideChats: ReadonlyArray<RelatedThreadPanelItem>;
  readonly relatedThreads: ReadonlyArray<RelatedThreadPanelItem>;
  readonly summary: ThreadSubagentsPanelSummary;
}

const VALID_SUBAGENT_STATUSES = new Set<string>([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export interface SubagentShellTimingSource {
  readonly status: string;
  readonly activityRunStatus?: string | null | undefined;
  readonly activityRunStartedAt?: DateTime.Utc | null | undefined;
  readonly latestRunRequestedAt?: DateTime.Utc | null | undefined;
  readonly latestRunStartedAt?: DateTime.Utc | null | undefined;
  readonly latestRunCompletedAt?: DateTime.Utc | null | undefined;
  readonly updatedAt?: DateTime.Utc | null | undefined;
}

export interface SubagentDisplayTiming {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface ResolvedSubagentDisplayState {
  readonly reconciledSubagent: ProjectedSubagentRecord | null;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly active: boolean;
  readonly timing: SubagentDisplayTiming | null;
}

export type PanelSubagentStopTarget =
  | {
      readonly kind: "workflow";
      readonly input: { readonly threadId: ThreadId; readonly subagentId: NodeId };
    }
  | {
      readonly kind: "subagent";
      readonly input: { readonly threadId: ThreadId; readonly subagentId: NodeId };
    }
  | {
      readonly kind: "thread";
      readonly input: { readonly threadId: ThreadId };
    };

function normalizeSubagentStatus(status: string | null | undefined): OrchestrationV2TurnItemStatus {
  if (status === "preparing" || status === "starting" || status === "queued") return "pending";
  if (status === "in_progress") return "running";
  if (status === "blocked") return "waiting";
  if (status === "error") return "failed";
  if (status === "rolled_back") return "interrupted";
  if (status !== null && status !== undefined && VALID_SUBAGENT_STATUSES.has(status)) {
    return status as OrchestrationV2TurnItemStatus;
  }
  return "idle";
}

export function toProjectedSubagentRecord(
  subagent: OrchestrationV2Subagent,
  runtime?: RuntimeSubagent,
): ProjectedSubagentRecord {
  const runtimeRecord = runtime ?? projectedSubagentsToRuntime([subagent])[0]!;
  return {
    ...runtimeRecord,
    id: subagent.id,
    threadId: subagent.threadId,
    childThreadId: subagent.childThreadId,
    runId: subagent.runId,
    nativeTaskRef: subagent.nativeTaskRef,
    driver: subagent.driver,
    providerInstanceId: subagent.providerInstanceId,
    origin: subagent.origin,
    modelSelection: subagent.modelSelection,
    rawSubagent: subagent,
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
  const liveStatus =
    childShell.activityRunStatus ?? (childShell.status === "queued" ? "queued" : null);
  const latestRunMs = Math.max(
    dateTimeMillis(childShell.latestRunRequestedAt),
    dateTimeMillis(childShell.latestRunStartedAt),
  );
  const agentRefMs = parseIsoMillis(agent.completedAt ?? agent.updatedAt ?? agent.startedAt);
  const newerRun = latestRunMs > 0 && latestRunMs > agentRefMs;
  if (!liveStatus && !newerRun) return agent;
  const status = normalizeSubagentStatus(liveStatus ?? childShell.status);
  const startedAt = liveStatus ? childShell.activityRunStartedAt : childShell.latestRunStartedAt;
  const completedAt = liveStatus ? null : childShell.latestRunCompletedAt;
  const startedIso = startedAt ? DateTime.formatIso(startedAt) : null;
  const completedIso = completedAt ? DateTime.formatIso(completedAt) : null;
  return {
    ...agent,
    status,
    startedAt: startedIso,
    completedAt: completedIso,
    updatedAt:
      completedIso ??
      startedIso ??
      (childShell.updatedAt ? DateTime.formatIso(childShell.updatedAt) : agent.updatedAt),
    progress: null,
    result: null,
    error: null,
  };
}

export function resolveSubagentDisplayState(input: {
  readonly subagent: ProjectedSubagentRecord | null;
  readonly shell: SubagentShellTimingSource | null;
  readonly workflowGroup?: SubagentWorkflowGroup | null;
  readonly fallbackStatus?: string | null;
}): ResolvedSubagentDisplayState {
  const { subagent, shell, workflowGroup = null, fallbackStatus = null } = input;
  const reconciledSubagent =
    workflowGroup !== null ? subagent : reconcileProjectedSubagent(subagent, shell);
  const status = workflowGroup
    ? normalizeSubagentStatus(workflowGroup.workflow.status)
    : normalizeSubagentStatus(
        reconciledSubagent?.status ??
          shell?.activityRunStatus ??
          (shell?.status === "queued" ? "pending" : shell?.status) ??
          fallbackStatus,
      );
  const active = isOrchestrationV2WorkActive(status);
  let timing: SubagentDisplayTiming | null = null;
  if (reconciledSubagent !== null) {
    timing = {
      status,
      startedAt: reconciledSubagent.startedAt,
      completedAt: active ? null : reconciledSubagent.completedAt,
    };
  } else if (shell !== null) {
    const startedAt =
      dateTimeIso(shell.activityRunStartedAt) ?? dateTimeIso(shell.latestRunStartedAt);
    const completedAt = active ? null : dateTimeIso(shell.latestRunCompletedAt);
    if (startedAt !== null) {
      timing = {
        status,
        startedAt,
        completedAt,
      };
    }
  }
  return {
    reconciledSubagent,
    status,
    active,
    timing,
  };
}

/**
 * Resolves how Stop reaches a subagent in either the Subagents overview or SideThreadPane,
 * reusing client-runtime's `resolveSubagentStopTarget` and adding thread-level fallback only
 * for active app-owned children (directly prompted follow-ups or nested sub-subagents).
 */
export function resolvePanelSubagentStopTarget(input: {
  readonly subagent: OrchestrationV2Subagent | null | undefined;
  readonly childThreadId: ThreadId | null;
  readonly childThread: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource"> | null;
  readonly active: boolean;
  readonly canOperate: boolean;
  readonly canOperateWorkflow: boolean;
}): PanelSubagentStopTarget | null {
  const { subagent, childThreadId, childThread, active, canOperate, canOperateWorkflow } = input;
  if (subagent != null) {
    const projectedTarget = resolveSubagentStopTarget(subagent);
    if (projectedTarget !== null) {
      if (projectedTarget.kind === "workflow") {
        return canOperateWorkflow ? projectedTarget : null;
      }
      return canOperate ? projectedTarget : null;
    }
    // Unstoppable provider-native tasks must never fall back to interrupting a read-only thread.
    if (subagent.origin === "provider_native") return null;
  }
  if (
    canOperate &&
    active &&
    childThreadId !== null &&
    childThread !== null &&
    sideThreadKindOf(childThread) === "subagent"
  ) {
    return {
      kind: "thread",
      input: { threadId: childThreadId },
    };
  }
  return null;
}

function dateTimeIso(value: DateTime.Utc | null | undefined): string | null {
  return value ? DateTime.formatIso(value) : null;
}

function dateTimeMillis(value: DateTime.Utc | null | undefined): number {
  return value ? DateTime.toEpochMillis(value) : 0;
}

function parseIsoMillis(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function threadNeedsAttention(shell: OrchestrationV2ThreadShell | null): boolean {
  return shell !== null && subagentRequest(shell) !== null;
}

interface SubagentTreeNode {
  readonly line: SubagentPanelLine;
  readonly children: ReadonlyArray<SubagentTreeNode>;
}

function compareTreeNodes(left: SubagentTreeNode, right: SubagentTreeNode): number {
  if (left.line.subtreeActive !== right.line.subtreeActive) {
    return left.line.subtreeActive ? -1 : 1;
  }
  if (left.line.sortTimeMs !== right.line.sortTimeMs) {
    return right.line.sortTimeMs - left.line.sortTimeMs;
  }
  return left.line.key < right.line.key ? -1 : left.line.key > right.line.key ? 1 : 0;
}

function flattenTreeNodes(nodes: ReadonlyArray<SubagentTreeNode>): SubagentPanelLine[] {
  const result: SubagentPanelLine[] = [];
  const visit = (node: SubagentTreeNode) => {
    result.push(node.line);
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return result;
}

/**
 * Builds the full subagent tree (including nested sub-subagents, workflow groups, remote delegated
 * subagents, parent lineage, side chats, and forks/transfers) for the Subagents right-panel tab.
 */
export function buildThreadSubagentsPanelModel(input: {
  readonly currentThreadId: ThreadId;
  readonly currentThread: Pick<OrchestrationV2ThreadShell, "delegatedFrom"> | null;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projection: ThreadStructure | null;
  readonly reopenedRemoteTaskIds: ReadonlySet<NodeId>;
  readonly isThreadHidden?: (threadId: ThreadId) => boolean;
  readonly hidingAnywhere?: boolean;
  readonly resolve?: MessageResolver;
}): ThreadSubagentsPanelModel {
  const resolve = input.resolve ?? m;
  const hidingAnywhere = input.hidingAnywhere === true;
  const isHidden = (threadId: ThreadId) => input.isThreadHidden?.(threadId) === true;

  const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  for (const shell of input.shells) {
    if (!shellsById.has(shell.id)) shellsById.set(shell.id, shell);
  }
  const shells = [...shellsById.values()];
  const graph = deriveThreadRelationshipGraph({ threads: shells, projection: input.projection });

  const projected = input.projection?.subagents ?? [];
  const runtimeSubagents = projectedSubagentsToRuntime(projected);
  const runtimeById = new Map(runtimeSubagents.map((agent) => [agent.id, agent]));
  const toProjectedRecord = (subagent: OrchestrationV2Subagent): ProjectedSubagentRecord =>
    toProjectedSubagentRecord(subagent, runtimeById.get(subagent.id));

  const subagentsByChildThreadId = new Map<ThreadId, ProjectedSubagentRecord>(
    [...selectLatestSubagentsByChildThread(projected).entries()].map(
      ([childThreadId, subagent]) => [childThreadId, toProjectedRecord(subagent)],
    ),
  );
  const workflowGroupsById = new Map<string, SubagentWorkflowGroup>(
    deriveWorkflowGroups(runtimeSubagents, resolve).map((group) => [group.workflow.id, group]),
  );

  // Workflow member child threads are shown inside their workflow's phases, not duplicated outside.
  // Only include workflows that will actually render (latest per childThreadId plus childThreadId === null).
  const renderedWorkflowIds = new Set<string>();
  for (const agent of subagentsByChildThreadId.values()) {
    if (workflowGroupsById.has(agent.id)) renderedWorkflowIds.add(agent.id);
  }
  for (const subagent of projected) {
    if (
      subagent.childThreadId === null &&
      subagent.remoteChild === undefined &&
      workflowGroupsById.has(subagent.id)
    ) {
      renderedWorkflowIds.add(subagent.id);
    }
  }
  const workflowMemberThreadIds = new Set<ThreadId>();
  for (const workflowId of renderedWorkflowIds) {
    const group = workflowGroupsById.get(workflowId);
    if (group === undefined) continue;
    for (const phase of group.phases) {
      for (const member of phase.members) {
        if (member.childThreadId !== null) {
          workflowMemberThreadIds.add(member.childThreadId as ThreadId);
        }
      }
    }
    for (const member of group.unphasedMembers) {
      if (member.childThreadId !== null) {
        workflowMemberThreadIds.add(member.childThreadId as ThreadId);
      }
    }
  }

  // Adjacency map of nested subagent children from every loaded shell in the family.
  const childSubagentsByParentId = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
  for (const shell of shells) {
    if (isHidden(shell.id)) continue;
    if (shell.lineage.relationshipToParent !== "subagent") continue;
    if (shell.lineage.sideChat === true) continue;
    const parentId = shellParentThreadId(shell);
    if (parentId === null || parentId === shell.id) continue;
    const existing = childSubagentsByParentId.get(parentId);
    if (existing) existing.push(shell);
    else childSubagentsByParentId.set(parentId, [shell]);
  }

  const mergeTargetThreadId = resolveMergeBackTargetThreadId(input.projection);
  const isHiddenUnloadedRelation = (row: { threadId: ThreadId; edge: ThreadRelationshipEdge }) =>
    hidingAnywhere &&
    graph.nodes.get(row.threadId)?.missing === true &&
    (row.edge.kind !== "subagent" || isParentThreadRelationship(row.edge, input.currentThreadId));

  const immediateRows = orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, input.currentThreadId),
    currentThreadId: input.currentThreadId,
    mergeTargetThreadId,
  }).filter((row) => !isHidden(row.threadId) && !isHiddenUnloadedRelation(row));

  const parentItems: SubagentPanelParentItem[] = [];
  if (input.currentThread?.delegatedFrom !== undefined) {
    parentItems.push({
      kind: "delegated-from",
      key: `delegated-from:${input.currentThread.delegatedFrom.environmentId}:${input.currentThread.delegatedFrom.threadId}`,
      delegatedFrom: input.currentThread.delegatedFrom,
    });
  }

  const sideChats: RelatedThreadPanelItem[] = [];
  const relatedThreads: RelatedThreadPanelItem[] = [];
  const directSubagentRows: ThreadRelationshipWalkRow[] = [];

  for (const row of immediateRows) {
    const node = graph.nodes.get(row.threadId);
    const shell = shellsById.get(row.threadId) ?? node?.thread ?? null;
    const isParent = isParentThreadRelationship(row.edge, input.currentThreadId);
    const isSideChat = !isParent && shell?.lineage.sideChat === true;
    const status = threadRelationshipRowStatus(graph, row);
    if (isParent) {
      parentItems.push({
        kind: "parent",
        key: `parent:${row.threadId}`,
        threadId: row.threadId,
        edge: row.edge,
        shell,
        status,
        isMergeTarget: row.threadId === mergeTargetThreadId,
      });
    } else if (isSideChat) {
      sideChats.push({
        key: `side-chat:${row.threadId}`,
        threadId: row.threadId,
        edge: row.edge,
        shell,
        status,
        isSideChat: true,
      });
    } else if (row.edge.kind === "subagent") {
      if (!workflowMemberThreadIds.has(row.threadId)) {
        directSubagentRows.push(row);
      }
    } else {
      relatedThreads.push({
        key: `related:${row.edge.kind}:${row.threadId}`,
        threadId: row.threadId,
        edge: row.edge,
        shell,
        status,
        isSideChat: false,
      });
    }
  }

  const visited = new Set<ThreadId>([input.currentThreadId, ...workflowMemberThreadIds]);

  const buildLocalNode = (params: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly depth: number;
    readonly edgeStatus: string | null;
  }): SubagentTreeNode => {
    visited.add(params.threadId);
    const childShell =
      shellsById.get(params.threadId) ?? graph.nodes.get(params.threadId)?.thread ?? null;
    const projectedAgent = subagentsByChildThreadId.get(params.threadId) ?? null;
    const workflowGroup =
      projectedAgent === null ? null : (workflowGroupsById.get(projectedAgent.id) ?? null);
    const display = resolveSubagentDisplayState({
      subagent: projectedAgent,
      shell: childShell,
      workflowGroup,
      fallbackStatus: params.edgeStatus,
    });
    const reconciled = display.reconciledSubagent;

    const rawNestedShells = childSubagentsByParentId.get(params.threadId) ?? [];
    const childNodes: SubagentTreeNode[] = [];
    for (const nestedShell of rawNestedShells) {
      if (visited.has(nestedShell.id)) continue;
      childNodes.push(
        buildLocalNode({
          threadId: nestedShell.id,
          parentThreadId: params.threadId,
          depth: params.depth + 1,
          edgeStatus: nestedShell.activityRunStatus ?? nestedShell.status,
        }),
      );
    }
    childNodes.sort(compareTreeNodes);

    const { status, active } = display;
    const subtreeActive = active || childNodes.some((child) => child.line.subtreeActive);
    const updatedAt =
      dateTimeIso(childShell?.updatedAt) ??
      reconciled?.completedAt ??
      reconciled?.updatedAt ??
      reconciled?.startedAt ??
      null;
    const sortTimeMs = Math.max(
      parseIsoMillis(reconciled?.startedAt),
      parseIsoMillis(updatedAt),
      dateTimeMillis(childShell?.createdAt),
    );

    const line: LocalSubagentPanelLine = {
      kind: "subagent",
      key: `thread:${params.threadId}`,
      depth: params.depth,
      parentThreadId: params.parentThreadId,
      childThreadId: params.threadId,
      subagent: reconciled,
      childShell,
      status,
      active,
      subtreeActive,
      childCount: childNodes.length,
      workflowGroup,
      timing: display.timing,
      updatedAt,
      sortTimeMs,
    };
    return { line, children: childNodes };
  };

  const rootNodes: SubagentTreeNode[] = [];
  for (const row of directSubagentRows) {
    if (visited.has(row.threadId)) continue;
    rootNodes.push(
      buildLocalNode({
        threadId: row.threadId,
        parentThreadId: input.currentThreadId,
        depth: 0,
        edgeStatus: row.edge.status,
      }),
    );
  }

  // Deduplicate follow-up remote tasks pointing at the same linked environment child thread.
  const latestRemoteByKey = new Map<string, RemoteSubagentEntry>();
  for (const subagent of projected) {
    const { remoteChild } = subagent;
    if (remoteChild === undefined) continue;
    const remote: RemoteSubagentEntry = input.reopenedRemoteTaskIds.has(subagent.id)
      ? { ...subagent, remoteChild, status: "running", startedAt: null }
      : { ...subagent, remoteChild };
    const remoteKey = `${remoteChild.environmentId}:${remoteChild.threadId}`;
    const existing = latestRemoteByKey.get(remoteKey);
    if (existing === undefined) {
      latestRemoteByKey.set(remoteKey, remote);
      continue;
    }
    const existingActive = isOrchestrationV2WorkActive(existing.status);
    const nextActive = isOrchestrationV2WorkActive(remote.status);
    if (existingActive && !nextActive) continue;
    if (
      (!existingActive && nextActive) ||
      dateTimeMillis(remote.startedAt ?? remote.updatedAt) >=
        dateTimeMillis(existing.startedAt ?? existing.updatedAt)
    ) {
      latestRemoteByKey.set(remoteKey, remote);
    }
  }
  for (const agent of latestRemoteByKey.values()) {
    const status = normalizeSubagentStatus(agent.status);
    const active = isOrchestrationV2WorkActive(status);
    const updatedAt =
      dateTimeIso(agent.completedAt) ??
      dateTimeIso(agent.updatedAt) ??
      dateTimeIso(agent.startedAt);
    const sortTimeMs = Math.max(dateTimeMillis(agent.startedAt), dateTimeMillis(agent.updatedAt));
    rootNodes.push({
      line: {
        kind: "remote-subagent",
        key: `remote:${agent.remoteChild.environmentId}:${agent.remoteChild.threadId}`,
        depth: 0,
        agent,
        status,
        active,
        subtreeActive: active,
        updatedAt,
        sortTimeMs,
      },
      children: [],
    });
  }

  // Also include subagents without a childThreadId yet (e.g. initializing or lightweight native calls).
  for (const subagent of projected) {
    if (subagent.childThreadId !== null || subagent.remoteChild !== undefined) continue;
    const record = toProjectedRecord(subagent);
    const workflowGroup = workflowGroupsById.get(record.id) ?? null;
    const display = resolveSubagentDisplayState({
      subagent: record,
      shell: null,
      workflowGroup,
    });
    const updatedAt = record.completedAt ?? record.updatedAt ?? record.startedAt;
    const sortTimeMs = Math.max(parseIsoMillis(record.startedAt), parseIsoMillis(updatedAt));
    rootNodes.push({
      line: {
        kind: "subagent",
        key: `subagent:${record.id}`,
        depth: 0,
        parentThreadId: input.currentThreadId,
        childThreadId: null,
        subagent: record,
        childShell: null,
        status: display.status,
        active: display.active,
        subtreeActive: display.active,
        childCount: 0,
        workflowGroup,
        timing: display.timing,
        updatedAt,
        sortTimeMs,
      },
      children: [],
    });
  }

  rootNodes.sort(compareTreeNodes);
  const subagentLines = flattenTreeNodes(rootNodes);

  // Workflow members are rendered inside their workflow group rather than at root, so traverse
  // any nested subagents spawned under those member threads and attach them to their owning member.
  const workflowMemberDescendants = new Map<ThreadId, ReadonlyArray<LocalSubagentPanelLine>>();
  for (const line of subagentLines) {
    if (line.kind !== "subagent" || line.workflowGroup === null) continue;
    const members = [
      ...line.workflowGroup.phases.flatMap((phase) => phase.members),
      ...line.workflowGroup.unphasedMembers,
    ];
    for (const member of members) {
      if (member.childThreadId === null) continue;
      const memberThreadId = member.childThreadId as ThreadId;
      const nestedShells = childSubagentsByParentId.get(memberThreadId) ?? [];
      const memberChildNodes: SubagentTreeNode[] = [];
      for (const nestedShell of nestedShells) {
        if (visited.has(nestedShell.id)) continue;
        memberChildNodes.push(
          buildLocalNode({
            threadId: nestedShell.id,
            parentThreadId: memberThreadId,
            depth: line.depth + 2,
            edgeStatus: nestedShell.activityRunStatus ?? nestedShell.status,
          }),
        );
      }
      if (memberChildNodes.length === 0) continue;
      memberChildNodes.sort(compareTreeNodes);
      const flattened = flattenTreeNodes(memberChildNodes).filter(
        (entry): entry is LocalSubagentPanelLine => entry.kind === "subagent",
      );
      if (flattened.length > 0) {
        workflowMemberDescendants.set(memberThreadId, flattened);
      }
    }
  }

  const statuses: OrchestrationV2TurnItemStatus[] = [];
  let activeCount = 0;
  let attentionCount = 0;
  let totalSubagents = 0;
  const recordLine = (line: SubagentPanelLine) => {
    totalSubagents += 1;
    statuses.push(line.status);
    if (line.active) activeCount += 1;
    if (line.kind === "subagent" && threadNeedsAttention(line.childShell)) {
      attentionCount += 1;
    }
  };
  for (const line of subagentLines) recordLine(line);
  for (const memberThreadId of workflowMemberThreadIds) {
    if (threadNeedsAttention(shellsById.get(memberThreadId) ?? null)) {
      attentionCount += 1;
    }
  }
  for (const descendants of workflowMemberDescendants.values()) {
    for (const descendant of descendants) recordLine(descendant);
  }

  return {
    graph,
    parentItems,
    subagentLines,
    workflowMemberDescendants,
    sideChats,
    relatedThreads,
    summary: {
      totalSubagents,
      statuses,
      activeCount,
      attentionCount,
      parentCount: parentItems.length,
      sideChatCount: sideChats.length,
      relatedCount: relatedThreads.length,
    },
  };
}

/** Whether the Subagents panel entry point should be enabled for a thread. */
export function hasThreadSubagentsSurface(input: {
  readonly projectedSubagentCount: number;
  readonly hasPendingSubagentTask: boolean;
  readonly runningSubagentCount: number;
  readonly descendantSubagentCount: number;
}): boolean {
  return (
    input.projectedSubagentCount > 0 ||
    input.hasPendingSubagentTask ||
    input.runningSubagentCount > 0 ||
    input.descendantSubagentCount > 0
  );
}

function isChildSubagentShellActive(
  shell: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
): boolean {
  return isOrchestrationV2WorkActive(
    normalizeSubagentStatus(
      shell.activityRunStatus ?? (shell.status === "queued" ? "pending" : shell.status),
    ),
  );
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
  if (input.pendingSubagentTasks.length > 0) return true;
  if (input.runningSubagentCount > 0) return true;
  if (input.reopenedRemoteTaskIds.size > 0) return true;
  if (input.projectedSubagents.some((agent) => isOrchestrationV2WorkActive(agent.status))) {
    return true;
  }
  return input.childSubagentShells.some(isChildSubagentShellActive);
}

/**
 * Stable key and active-id key representing the thread's subagents for proactive panel tracking.
 * Uses stable subagent node ids so initialization does not churn keys when childThreadId attaches,
 * excludes workflow member child threads (covered by their workflow id), and only includes
 * non-projected child shells while they are actively running so idle family hydration cannot churn keys.
 */
export function deriveProactiveSubagentsKey(input: {
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "id" | "childThreadId" | "status" | "workflow">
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
  const projectedChildThreadIds = new Set<ThreadId>();
  const activeShellIds = new Set<ThreadId>();
  for (const shell of input.childSubagentShells) {
    if (isChildSubagentShellActive(shell)) {
      activeShellIds.add(shell.id);
    }
  }
  for (const subagent of input.subagents) {
    keys.add(subagent.id);
    if (subagent.childThreadId !== null) {
      projectedChildThreadIds.add(subagent.childThreadId);
    }
    const workflowAgents = subagent.workflow?.agents ?? [];
    for (const agent of workflowAgents) {
      if (agent.childThreadId != null) {
        projectedChildThreadIds.add(agent.childThreadId as ThreadId);
      }
    }
    const shellActive =
      (subagent.childThreadId !== null && activeShellIds.has(subagent.childThreadId)) ||
      workflowAgents.some(
        (agent) =>
          agent.childThreadId != null && activeShellIds.has(agent.childThreadId as ThreadId),
      );
    if (
      isOrchestrationV2WorkActive(subagent.status) ||
      shellActive ||
      input.reopenedRemoteTaskIds?.has(subagent.id) === true
    ) {
      activeIds.add(subagent.id);
    }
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
