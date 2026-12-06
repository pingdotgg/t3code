import * as DateTime from "effect/DateTime";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type NodeId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";

import { resolveLinkedThreadOpen } from "../linkedThread.ts";
import { sideThreadKindOf } from "../sideThread.ts";
import {
  deriveWorkflowGroups,
  isActiveSubagentStatus,
  isTerminalSubagentStatus,
  projectedSubagentsToRuntime,
  type SubagentWorkflowGroup,
} from "./subagentRuntime.ts";
import { selectLatestSubagentsByChildThread } from "./threadRelationships.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";
import { mFallback, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

type Projection = OrchestrationV2ThreadProjection;
type Subagent = OrchestrationV2Subagent;
type RunId = Projection["runs"][number]["id"];

export interface ThreadTurnSubagents {
  readonly runId: RunId | null;
  readonly turnActive: boolean;
  /** No later turn has run since these agents' turn. */
  readonly latestTurn: boolean;
  readonly subagents: ReadonlyArray<Subagent>;
  readonly liveCount: number;
  readonly settledCount: number;
}

export interface SubagentPillSegment {
  readonly label: string;
  readonly accessibilityLabel: string;
}

function orderKey(subagent: Subagent): number {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

export function deriveThreadTurnSubagents(
  projection: Pick<Projection, "runs" | "subagents">,
): ThreadTurnSubagents | null {
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const eligible = projection.subagents.filter(
    (subagent) => subagent.runId === null || !rolledBackRunIds.has(subagent.runId),
  );
  const [first] = eligible;
  if (first === undefined) return null;
  const activeRun = resolveActiveThreadRun(projection);
  const latestUpdated = eligible.reduce(
    (latest, subagent) =>
      DateTime.toEpochMillis(subagent.updatedAt) > DateTime.toEpochMillis(latest.updatedAt)
        ? subagent
        : latest,
    first,
  );
  // Ordinal, not array position: a reordered queue can leave the projection's runs out of order.
  // Queued and never-started runs have not replaced anything yet.
  const latestStartedRun = projection.runs.reduce<Projection["runs"][number] | null>(
    (latest, run) =>
      run.startedAt !== null &&
      !rolledBackRunIds.has(run.id) &&
      (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  const latestStartedRunHasAgents =
    latestStartedRun !== null &&
    eligible.some((subagent) => subagent.runId === latestStartedRun.id);
  const runId =
    activeRun?.id ?? (latestStartedRunHasAgents ? latestStartedRun.id : latestUpdated.runId);
  const subagents = copySorted(
    eligible.filter(
      (subagent) =>
        subagent.runId === runId ||
        isActiveSubagentStatus(subagent.status) ||
        subagent.workflow !== undefined,
    ),
    (left, right) => orderKey(left) - orderKey(right) || left.id.localeCompare(right.id),
  );
  if (subagents.length === 0) return null;

  let liveCount = 0;
  let settledCount = 0;
  for (const subagent of subagents) {
    if (isActiveSubagentStatus(subagent.status)) liveCount += 1;
    else if (isTerminalSubagentStatus(subagent.status)) settledCount += 1;
  }
  return {
    runId,
    turnActive: activeRun !== null,
    latestTurn: runId === null || latestStartedRun === null || runId === latestStartedRun.id,
    subagents,
    liveCount,
    settledCount,
  };
}

export function resolveSubagentPillSegment(
  turn: ThreadTurnSubagents | null,
  resolve: M = mFallback,
): SubagentPillSegment | null {
  if (turn === null) return null;
  // Finished agents stay reachable until a later turn replaces them; workflows always stay reachable.
  if (
    !turn.turnActive &&
    !turn.latestTurn &&
    turn.liveCount === 0 &&
    !turn.subagents.some((subagent) => subagent.workflow !== undefined)
  ) {
    return null;
  }
  const total = turn.subagents.length;
  if (turn.liveCount > 0) {
    return {
      label: `${turn.liveCount}/${total}`,
      accessibilityLabel: resolve(
        msg`${plural(
          { total },
          {
            one: part`${{ live: turn.liveCount }} of ${{ total }} agent working`,
            other: part`${{ live: turn.liveCount }} of ${{ total }} agents working`,
          },
        )}`,
      ),
    };
  }
  return {
    label: resolve(msg`${{ count: turn.settledCount }} done`),
    accessibilityLabel: resolve(
      msg`${plural(
        { count: turn.settledCount },
        {
          one: part`${{ count: turn.settledCount }} agent done`,
          other: part`${{ count: turn.settledCount }} agents done`,
        },
      )}`,
    ),
  };
}

export interface SubagentThreadTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Set when the thread is read through the environment that links to it, not opened there. */
  readonly linked?: { readonly viaEnvironmentId: EnvironmentId; readonly label: string };
}

/**
 * Where an agent's thread opens: here, in the linked environment that runs it when this app is
 * connected there, or read-only through this environment's link. Once the link is gone a saved
 * environment opens in place, where the app can reconnect to it; with neither, the read-only view
 * says what to link again. Null when there is no thread.
 */
export function subagentThreadTarget(
  subagent: Pick<Subagent, "childThreadId" | "remoteChild">,
  environmentId: EnvironmentId,
  ownConnection: (environmentId: EnvironmentId) => { readonly connected: boolean } | undefined,
  /** Whether `environmentId` still holds a link to the given environment. */
  isLinked: (environmentId: EnvironmentId) => boolean,
): SubagentThreadTarget | null {
  if (subagent.childThreadId !== null) {
    return { environmentId, threadId: subagent.childThreadId };
  }
  const remote = subagent.remoteChild;
  if (remote === undefined) return null;
  const target = { environmentId: remote.environmentId, threadId: remote.threadId };
  const open = resolveLinkedThreadOpen({
    environmentId: remote.environmentId,
    viaEnvironmentId: environmentId,
    own: ownConnection(remote.environmentId),
    linked: isLinked(remote.environmentId),
  });
  return open === "direct"
    ? target
    : { ...target, linked: { viaEnvironmentId: environmentId, label: remote.label } };
}

/** How an agent row's Stop reaches the agent, or null when it offers none. */
export function resolveSubagentStopTarget(
  subagent: Pick<
    Subagent,
    | "id"
    | "threadId"
    | "childThreadId"
    | "status"
    | "origin"
    | "driver"
    | "runId"
    | "nativeTaskRef"
    | "workflow"
  >,
) {
  if (!isActiveSubagentStatus(subagent.status)) return null;
  if (subagent.workflow !== undefined) {
    return subagent.status === "running" &&
      subagent.origin === "provider_native" &&
      subagent.driver === "claudeAgent" &&
      Boolean(subagent.nativeTaskRef?.nativeId)
      ? {
          kind: "workflow" as const,
          input: { threadId: subagent.threadId, subagentId: subagent.id },
        }
      : null;
  }
  if (subagent.origin === "app_owned" && subagent.childThreadId !== null) {
    return {
      kind: "subagent" as const,
      input: { threadId: subagent.threadId, subagentId: subagent.id },
    };
  }
  if (
    subagent.origin === "provider_native" &&
    subagent.driver === "claudeAgent" &&
    subagent.runId !== null &&
    subagent.nativeTaskRef?.strength === "strong" &&
    subagent.nativeTaskRef.nativeId !== null
  ) {
    return {
      kind: "subagent" as const,
      input: { threadId: subagent.threadId, subagentId: subagent.id },
    };
  }
  return null;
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

export function normalizeSubagentStatus(
  status: string | null | undefined,
): OrchestrationV2TurnItemStatus {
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

function dateTimeMillis(value: DateTime.Utc | null | undefined): number {
  return value ? DateTime.toEpochMillis(value) : 0;
}

export interface SubagentShellTimingSource {
  readonly status: string;
  readonly activityRunStatus?: string | null | undefined;
  readonly activityRunStartedAt?: DateTime.Utc | null | undefined;
  readonly latestRunRequestedAt?: DateTime.Utc | null | undefined;
  readonly latestRunStartedAt?: DateTime.Utc | null | undefined;
  readonly latestRunCompletedAt?: DateTime.Utc | null | undefined;
  readonly updatedAt?: DateTime.Utc | null | undefined;
}

export interface ReconciledSubagentShellTiming {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc | null;
}

export function resolveShellReconciledSubagentTiming(
  agentRefMs: number,
  childShell: SubagentShellTimingSource,
): ReconciledSubagentShellTiming | null {
  const liveStatus =
    childShell.activityRunStatus ?? (childShell.status === "queued" ? "queued" : null);
  const latestRunMs = Math.max(
    dateTimeMillis(childShell.latestRunRequestedAt),
    dateTimeMillis(childShell.latestRunStartedAt),
  );
  const newerRun = latestRunMs > 0 && latestRunMs > agentRefMs;
  if (liveStatus === null && !newerRun) return null;
  const status = normalizeSubagentStatus(liveStatus ?? childShell.status);
  const startedAt =
    liveStatus !== null
      ? (childShell.activityRunStartedAt ?? null)
      : (childShell.latestRunStartedAt ?? null);
  const completedAt = liveStatus !== null ? null : (childShell.latestRunCompletedAt ?? null);
  const updatedAt = completedAt ?? startedAt ?? childShell.updatedAt ?? null;
  return { status, startedAt, completedAt, updatedAt };
}

function reconcileProjectedSubagentWithShell(
  subagent: Subagent,
  childShell: OrchestrationV2ThreadShell | null,
): Subagent {
  if (
    childShell === null ||
    subagent.workflow !== undefined ||
    isActiveSubagentStatus(subagent.status)
  ) {
    return subagent;
  }
  const agentRefMs = dateTimeMillis(
    subagent.completedAt ?? subagent.updatedAt ?? subagent.startedAt,
  );
  const timing = resolveShellReconciledSubagentTiming(agentRefMs, childShell);
  if (timing === null) return subagent;
  const { progress: _progress, ...rest } = subagent;
  return {
    ...rest,
    status: timing.status,
    startedAt: timing.startedAt,
    completedAt: timing.completedAt,
    updatedAt: timing.updatedAt ?? subagent.updatedAt,
    result: null,
  };
}

export function isPreferredRemoteSubagent<
  T extends {
    readonly id: string;
    readonly status: string;
    readonly startedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
  },
>(candidate: T, current: T): boolean {
  const currentActive = isOrchestrationV2WorkActive(normalizeSubagentStatus(current.status));
  const candidateActive = isOrchestrationV2WorkActive(normalizeSubagentStatus(candidate.status));
  if (currentActive !== candidateActive) return candidateActive;
  const candidateMs = dateTimeMillis(candidate.startedAt ?? candidate.updatedAt);
  const currentMs = dateTimeMillis(current.startedAt ?? current.updatedAt);
  if (candidateMs !== currentMs) return candidateMs > currentMs;
  const candidateUpdated = dateTimeMillis(candidate.updatedAt);
  const currentUpdated = dateTimeMillis(current.updatedAt);
  if (candidateUpdated !== currentUpdated) return candidateUpdated > currentUpdated;
  return candidate.id >= current.id;
}

export type OverviewSubagentStopTarget =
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

/**
 * Resolves how Stop reaches a subagent row in a full-thread Agents overview, reusing
 * `resolveSubagentStopTarget` and adding thread-level fallback only for active app-owned
 * subagent threads (directly prompted follow-ups or nested sub-subagents).
 */
export function resolveOverviewSubagentStopTarget(input: {
  readonly subagent: Subagent | null;
  readonly childThreadId: ThreadId | null;
  readonly childShell: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource"> | null;
  readonly active: boolean;
}): OverviewSubagentStopTarget | null {
  const { subagent, childThreadId, childShell, active } = input;
  if (subagent !== null) {
    const projectedTarget = resolveSubagentStopTarget(subagent);
    if (projectedTarget !== null) return projectedTarget;
    if (subagent.origin === "provider_native") return null;
  }
  if (
    active &&
    childThreadId !== null &&
    childShell !== null &&
    sideThreadKindOf(childShell) === "subagent"
  ) {
    return {
      kind: "thread",
      input: { threadId: childThreadId },
    };
  }
  return null;
}

export interface ThreadSubagentOverviewRow {
  readonly key: string;
  readonly depth: number;
  readonly parentThreadId: ThreadId;
  readonly childThreadId: ThreadId | null;
  readonly subagent: Subagent | null;
  readonly rawSubagent: Subagent | null;
  readonly childShell: OrchestrationV2ThreadShell | null;
  readonly workflowGroup: SubagentWorkflowGroup | null;
  readonly stopTarget: OverviewSubagentStopTarget | null;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly active: boolean;
  readonly subtreeActive: boolean;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly sortTimeMs: number;
}

export interface ThreadSubagentsOverview {
  readonly rows: ReadonlyArray<ThreadSubagentOverviewRow>;
  readonly workflowMemberDescendants: ReadonlyMap<
    ThreadId,
    ReadonlyArray<ThreadSubagentOverviewRow>
  >;
  readonly totalCount: number;
  readonly liveCount: number;
  readonly settledCount: number;
}

interface OverviewTreeNode {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: ReadonlyArray<OverviewTreeNode>;
}

function compareOverviewNodes(left: OverviewTreeNode, right: OverviewTreeNode): number {
  if (left.row.subtreeActive !== right.row.subtreeActive) {
    return left.row.subtreeActive ? -1 : 1;
  }
  if (left.row.sortTimeMs !== right.row.sortTimeMs) {
    return right.row.sortTimeMs - left.row.sortTimeMs;
  }
  return left.row.key < right.row.key ? -1 : left.row.key > right.row.key ? 1 : 0;
}

function flattenOverviewNodes(nodes: ReadonlyArray<OverviewTreeNode>): ThreadSubagentOverviewRow[] {
  const rows: ThreadSubagentOverviewRow[] = [];
  const visit = (node: OverviewTreeNode) => {
    rows.push(node.row);
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return rows;
}

function partitionProjectionSubagents(
  projection: Pick<Projection, "runs" | "subagents"> | null | undefined,
): {
  readonly eligible: ReadonlyArray<Subagent>;
  readonly rolledBackOnlyChildThreadIds: ReadonlySet<ThreadId>;
} {
  if (projection == null) {
    return { eligible: [], rolledBackOnlyChildThreadIds: new Set() };
  }
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const eligible: Subagent[] = [];
  const keptChildThreadIds = new Set<ThreadId>();
  const rolledBackChildThreadIds = new Set<ThreadId>();
  for (const subagent of projection.subagents) {
    if (subagent.runId !== null && rolledBackRunIds.has(subagent.runId)) {
      if (subagent.childThreadId !== null) {
        rolledBackChildThreadIds.add(subagent.childThreadId);
      }
      continue;
    }
    eligible.push(subagent);
    if (subagent.childThreadId !== null) {
      keptChildThreadIds.add(subagent.childThreadId);
    }
  }
  for (const threadId of keptChildThreadIds) {
    rolledBackChildThreadIds.delete(threadId);
  }
  return { eligible, rolledBackOnlyChildThreadIds: rolledBackChildThreadIds };
}

function workflowGroupHasActiveMembersOrDescendants(
  group: SubagentWorkflowGroup,
  workflowMemberDescendants: ReadonlyMap<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>,
  shellsById: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
): boolean {
  const memberActive = (childThreadId: string | null) => {
    if (childThreadId === null) return false;
    const threadId = childThreadId as ThreadId;
    const shell = shellsById.get(threadId);
    if (
      shell !== undefined &&
      isOrchestrationV2WorkActive(
        normalizeSubagentStatus(
          shell.activityRunStatus ?? (shell.status === "queued" ? "pending" : shell.status),
        ),
      )
    ) {
      return true;
    }
    return (
      workflowMemberDescendants.get(threadId)?.some((descendant) => descendant.subtreeActive) ===
      true
    );
  };
  for (const phase of group.phases) {
    for (const member of phase.members) {
      if (memberActive(member.childThreadId)) return true;
    }
  }
  for (const member of group.unphasedMembers) {
    if (memberActive(member.childThreadId)) return true;
  }
  return false;
}

/** Lightweight check for whether a thread has any non-rolled-back subagents across all turns. */
export function hasAnyThreadSubagents(input: {
  readonly currentThreadId: ThreadId;
  readonly projection: Pick<Projection, "runs" | "subagents"> | null | undefined;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
}): boolean {
  const { eligible, rolledBackOnlyChildThreadIds } = partitionProjectionSubagents(input.projection);
  if (eligible.length > 0) return true;
  return input.shells.some(
    (shell) =>
      shell.id !== input.currentThreadId &&
      !rolledBackOnlyChildThreadIds.has(shell.id) &&
      shell.lineage.parentThreadId === input.currentThreadId &&
      shell.lineage.relationshipToParent === "subagent" &&
      shell.lineage.sideChat !== true,
  );
}

/**
 * Builds the all-turn subagent overview for a thread (active first, then previous turns),
 * deduplicating follow-ups to the same child or remote thread, reconciling settled subagents
 * with live child shell activity, and nesting sub-subagents from loaded family shells.
 */
export function deriveThreadSubagentsOverview(input: {
  readonly currentThreadId: ThreadId;
  readonly projection: Pick<Projection, "runs" | "subagents"> | null | undefined;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly resolve?: M;
}): ThreadSubagentsOverview {
  const resolve = input.resolve ?? mFallback;
  const { eligible, rolledBackOnlyChildThreadIds } = partitionProjectionSubagents(input.projection);
  const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  for (const shell of input.shells) {
    if (!shellsById.has(shell.id)) shellsById.set(shell.id, shell);
  }

  const childSubagentsByParentId = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
  for (const shell of shellsById.values()) {
    if (shell.lineage.relationshipToParent !== "subagent") continue;
    if (shell.lineage.sideChat === true) continue;
    const parentId = shell.lineage.parentThreadId;
    if (parentId === null || parentId === shell.id) continue;
    const existing = childSubagentsByParentId.get(parentId);
    if (existing) existing.push(shell);
    else childSubagentsByParentId.set(parentId, [shell]);
  }

  const latestByChildThread = selectLatestSubagentsByChildThread(eligible);
  const latestByRemoteKey = new Map<string, Subagent>();
  const threadlessNative: Subagent[] = [];
  for (const subagent of eligible) {
    if (subagent.childThreadId !== null) continue;
    if (subagent.remoteChild !== undefined) {
      const key = `${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`;
      const existing = latestByRemoteKey.get(key);
      if (existing === undefined || isPreferredRemoteSubagent(subagent, existing)) {
        latestByRemoteKey.set(key, subagent);
      }
      continue;
    }
    threadlessNative.push(subagent);
  }

  const renderedProjected: Subagent[] = [
    ...latestByChildThread.values(),
    ...latestByRemoteKey.values(),
    ...threadlessNative,
  ];
  const workflowGroupsById = new Map<string, SubagentWorkflowGroup>(
    deriveWorkflowGroups(projectedSubagentsToRuntime(renderedProjected), resolve).map((group) => [
      group.workflow.id,
      group,
    ]),
  );

  const workflowMemberThreadIds = new Set<ThreadId>();
  for (const group of workflowGroupsById.values()) {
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

  const visited = new Set<ThreadId>([input.currentThreadId, ...workflowMemberThreadIds]);

  const buildLocalNode = (params: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly depth: number;
    readonly projected: Subagent | null;
  }): OverviewTreeNode => {
    visited.add(params.threadId);
    const childShell = shellsById.get(params.threadId) ?? null;
    const workflowGroup =
      params.projected === null ? null : (workflowGroupsById.get(params.projected.id) ?? null);
    const reconciled =
      params.projected === null
        ? null
        : reconcileProjectedSubagentWithShell(params.projected, childShell);
    const status = workflowGroup
      ? normalizeSubagentStatus(workflowGroup.workflow.status)
      : reconciled !== null
        ? normalizeSubagentStatus(reconciled.status)
        : normalizeSubagentStatus(
            childShell?.activityRunStatus ??
              (childShell?.status === "queued" ? "pending" : childShell?.status),
          );
    const active = isOrchestrationV2WorkActive(status);
    const startedAt =
      reconciled !== null
        ? reconciled.startedAt
        : active
          ? (childShell?.activityRunStartedAt ?? null)
          : (childShell?.latestRunStartedAt ?? childShell?.createdAt ?? null);
    const completedAt = active
      ? null
      : reconciled !== null
        ? reconciled.completedAt
        : (childShell?.latestRunCompletedAt ?? null);
    const stopTarget = resolveOverviewSubagentStopTarget({
      subagent: params.projected,
      childThreadId: params.threadId,
      childShell,
      active,
    });

    const childNodes: OverviewTreeNode[] = [];
    for (const nestedShell of childSubagentsByParentId.get(params.threadId) ?? []) {
      if (visited.has(nestedShell.id)) continue;
      childNodes.push(
        buildLocalNode({
          threadId: nestedShell.id,
          parentThreadId: params.threadId,
          depth: params.depth + 1,
          projected: null,
        }),
      );
    }
    childNodes.sort(compareOverviewNodes);

    const subtreeActive = active || childNodes.some((child) => child.row.subtreeActive);
    const sortTimeMs = Math.max(
      dateTimeMillis(startedAt),
      dateTimeMillis(completedAt),
      dateTimeMillis(reconciled?.updatedAt),
      dateTimeMillis(childShell?.updatedAt),
      dateTimeMillis(childShell?.createdAt),
    );

    return {
      row: {
        key: `thread:${params.threadId}`,
        depth: params.depth,
        parentThreadId: params.parentThreadId,
        childThreadId: params.threadId,
        subagent: reconciled,
        rawSubagent: params.projected,
        childShell,
        workflowGroup,
        stopTarget,
        status,
        active,
        subtreeActive,
        startedAt,
        completedAt,
        sortTimeMs,
      },
      children: childNodes,
    };
  };

  let rootNodes: OverviewTreeNode[] = [];

  for (const [childThreadId, projected] of latestByChildThread.entries()) {
    if (visited.has(childThreadId)) continue;
    rootNodes.push(
      buildLocalNode({
        threadId: childThreadId,
        parentThreadId: input.currentThreadId,
        depth: 0,
        projected,
      }),
    );
  }

  for (const directShell of childSubagentsByParentId.get(input.currentThreadId) ?? []) {
    if (visited.has(directShell.id) || rolledBackOnlyChildThreadIds.has(directShell.id)) continue;
    rootNodes.push(
      buildLocalNode({
        threadId: directShell.id,
        parentThreadId: input.currentThreadId,
        depth: 0,
        projected: null,
      }),
    );
  }

  for (const [remoteKey, remoteSubagent] of latestByRemoteKey.entries()) {
    const status = normalizeSubagentStatus(remoteSubagent.status);
    const active = isOrchestrationV2WorkActive(status);
    rootNodes.push({
      row: {
        key: `remote:${remoteKey}`,
        depth: 0,
        parentThreadId: input.currentThreadId,
        childThreadId: null,
        subagent: remoteSubagent,
        rawSubagent: remoteSubagent,
        childShell: null,
        workflowGroup: null,
        stopTarget: resolveOverviewSubagentStopTarget({
          subagent: remoteSubagent,
          childThreadId: null,
          childShell: null,
          active,
        }),
        status,
        active,
        subtreeActive: active,
        startedAt: remoteSubagent.startedAt,
        completedAt: active ? null : remoteSubagent.completedAt,
        sortTimeMs: Math.max(
          dateTimeMillis(remoteSubagent.startedAt),
          dateTimeMillis(remoteSubagent.updatedAt),
        ),
      },
      children: [],
    });
  }

  for (const nativeSubagent of threadlessNative) {
    const workflowGroup = workflowGroupsById.get(nativeSubagent.id) ?? null;
    const status = workflowGroup
      ? normalizeSubagentStatus(workflowGroup.workflow.status)
      : normalizeSubagentStatus(nativeSubagent.status);
    const active = isOrchestrationV2WorkActive(status);
    rootNodes.push({
      row: {
        key: `subagent:${nativeSubagent.id}`,
        depth: 0,
        parentThreadId: input.currentThreadId,
        childThreadId: null,
        subagent: nativeSubagent,
        rawSubagent: nativeSubagent,
        childShell: null,
        workflowGroup,
        stopTarget: resolveOverviewSubagentStopTarget({
          subagent: nativeSubagent,
          childThreadId: null,
          childShell: null,
          active,
        }),
        status,
        active,
        subtreeActive: active,
        startedAt: nativeSubagent.startedAt,
        completedAt: active ? null : nativeSubagent.completedAt,
        sortTimeMs: Math.max(
          dateTimeMillis(nativeSubagent.startedAt),
          dateTimeMillis(nativeSubagent.updatedAt),
        ),
      },
      children: [],
    });
  }

  const workflowMemberDescendants = new Map<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>();
  for (const memberThreadId of workflowMemberThreadIds) {
    const memberChildNodes: OverviewTreeNode[] = [];
    for (const nestedShell of childSubagentsByParentId.get(memberThreadId) ?? []) {
      if (visited.has(nestedShell.id)) continue;
      memberChildNodes.push(
        buildLocalNode({
          threadId: nestedShell.id,
          parentThreadId: memberThreadId,
          depth: 1,
          projected: null,
        }),
      );
    }
    if (memberChildNodes.length === 0) continue;
    memberChildNodes.sort(compareOverviewNodes);
    workflowMemberDescendants.set(memberThreadId, flattenOverviewNodes(memberChildNodes));
  }

  rootNodes = rootNodes.map((node) => {
    const { workflowGroup } = node.row;
    if (
      workflowGroup === null ||
      node.row.subtreeActive ||
      !workflowGroupHasActiveMembersOrDescendants(
        workflowGroup,
        workflowMemberDescendants,
        shellsById,
      )
    ) {
      return node;
    }
    return {
      ...node,
      row: {
        ...node.row,
        subtreeActive: true,
      },
    };
  });

  rootNodes.sort(compareOverviewNodes);
  const rows = flattenOverviewNodes(rootNodes);

  let totalCount = 0;
  let liveCount = 0;
  let settledCount = 0;
  const countRow = (row: ThreadSubagentOverviewRow) => {
    totalCount += 1;
    if (isActiveSubagentStatus(row.status)) liveCount += 1;
    else if (isTerminalSubagentStatus(row.status)) settledCount += 1;
  };
  for (const row of rows) countRow(row);
  for (const descendants of workflowMemberDescendants.values()) {
    for (const row of descendants) countRow(row);
  }

  return {
    rows,
    workflowMemberDescendants,
    totalCount,
    liveCount,
    settledCount,
  };
}
