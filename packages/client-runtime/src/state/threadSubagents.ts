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
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "./subagentRuntime.ts";
import { selectLatestSubagentsByChildThread } from "./threadRelationships.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";
import { mSource, msg, plural, part } from "gt-i18n";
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
  readonly active: boolean;
  readonly liveCount: number;
  readonly compactLabel?: string;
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
  resolve: M = mSource,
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
      active: true,
      liveCount: turn.liveCount,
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
    active: false,
    liveCount: 0,
  };
}

export function resolveThreadSubagentsPillSegment(
  input: {
    readonly overview: Pick<
      ThreadSubagentsOverview,
      "liveCount" | "settledCount" | "totalCount" | "rows"
    >;
    readonly turn?: ThreadTurnSubagents | null | undefined;
    readonly runningSubagentCount?: number | undefined;
    readonly compact?: boolean | undefined;
  },
  resolve: M = mSource,
): SubagentPillSegment | null {
  const liveCount = Math.max(input.overview.liveCount, input.runningSubagentCount ?? 0);
  if (liveCount > 0) {
    const label = resolve(
      msg`${plural(
        { count: liveCount },
        {
          one: part`${{ count: liveCount }} active agent`,
          other: part`${{ count: liveCount }} active agents`,
        },
      )}`,
    );
    const compactLabel = resolve(
      msg({ context: "number of agents working" })`${plural(
        { count: liveCount },
        {
          one: part`${{ count: liveCount }} active`,
          other: part`${{ count: liveCount }} active`,
        },
      )}`,
    );
    return {
      label: input.compact === true ? compactLabel : label,
      compactLabel,
      accessibilityLabel: label,
      active: true,
      liveCount,
    };
  }
  return resolveSubagentPillSegment(input.turn ?? null, resolve);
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
  return status !== null && status !== undefined && VALID_SUBAGENT_STATUSES.has(status)
    ? (status as OrchestrationV2TurnItemStatus)
    : "idle";
}

function shellSubagentStatus(
  shell: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
): OrchestrationV2TurnItemStatus {
  return normalizeSubagentStatus(
    shell.activityRunStatus ?? (shell.status === "queued" ? "pending" : shell.status),
  );
}

export function isSubagentShellActive(
  shell: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">,
): boolean {
  return isOrchestrationV2WorkActive(shellSubagentStatus(shell));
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

export function resolveShellReconciledSubagentTiming(
  agentRefMs: number,
  childShell: SubagentShellTimingSource,
): {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc | null;
} | null {
  const liveStatus =
    childShell.activityRunStatus ?? (childShell.status === "queued" ? "queued" : null);
  const latestRunMs = Math.max(
    dateTimeMillis(childShell.latestRunRequestedAt),
    dateTimeMillis(childShell.latestRunStartedAt),
  );
  if (liveStatus === null && !(latestRunMs > 0 && latestRunMs > agentRefMs)) return null;
  const startedAt =
    liveStatus !== null
      ? (childShell.activityRunStartedAt ?? null)
      : (childShell.latestRunStartedAt ?? null);
  const completedAt = liveStatus !== null ? null : (childShell.latestRunCompletedAt ?? null);
  return {
    status: normalizeSubagentStatus(liveStatus ?? childShell.status),
    startedAt,
    completedAt,
    updatedAt: completedAt ?? startedAt ?? childShell.updatedAt ?? null,
  };
}

export function reconcileProjectedSubagentWithShell(
  subagent: Subagent,
  childShell: SubagentShellTimingSource | null,
): Subagent {
  if (
    childShell === null ||
    subagent.workflow !== undefined ||
    isActiveSubagentStatus(subagent.status)
  ) {
    return subagent;
  }
  const timing = resolveShellReconciledSubagentTiming(
    dateTimeMillis(subagent.completedAt ?? subagent.updatedAt ?? subagent.startedAt),
    childShell,
  );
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

function remoteSubagentRank(status: OrchestrationV2TurnItemStatus): number {
  if (!isOrchestrationV2WorkActive(status)) return 0;
  return status === "pending" ? 1 : 2;
}

/** Which of two tasks sent to the same linked-environment thread shows that thread's live state. */
export function isPreferredRemoteSubagent(candidate: Subagent, current: Subagent): boolean {
  const currentRank = remoteSubagentRank(normalizeSubagentStatus(current.status));
  const candidateRank = remoteSubagentRank(normalizeSubagentStatus(candidate.status));
  if (currentRank !== candidateRank) return candidateRank > currentRank;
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
      readonly kind: "workflow" | "subagent";
      readonly input: { readonly threadId: ThreadId; readonly subagentId: NodeId };
    }
  | { readonly kind: "thread"; readonly input: { readonly threadId: ThreadId } };

/**
 * Resolves how Stop reaches a subagent row in an Agents overview, reusing
 * `resolveSubagentStopTarget` with thread-level fallback only for active app-owned children.
 */
export function resolveOverviewSubagentStopTarget(input: {
  readonly subagent: Subagent | null;
  readonly childThreadId: ThreadId | null;
  readonly childShell: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource"> | null;
  readonly active: boolean;
}): OverviewSubagentStopTarget | null {
  if (input.subagent !== null) {
    const projectedTarget = resolveSubagentStopTarget(input.subagent);
    if (projectedTarget !== null) return projectedTarget;
    if (input.subagent.origin === "provider_native") return null;
  }
  if (
    input.active &&
    input.childThreadId !== null &&
    input.childShell !== null &&
    sideThreadKindOf(input.childShell) === "subagent"
  ) {
    return { kind: "thread", input: { threadId: input.childThreadId } };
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
  readonly childCount: number;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
  readonly updatedAt: DateTime.Utc | null;
  readonly sortTimeMs: number;
}

const DEFAULT_FOCUSED_SETTLED_SUBAGENT_LIMIT = 8;

export interface ThreadSubagentsOverview {
  readonly rows: ReadonlyArray<ThreadSubagentOverviewRow>;
  /** Active subtrees plus recent settled subtrees from the latest subagent turn. */
  readonly primaryRows: ReadonlyArray<ThreadSubagentOverviewRow>;
  /** Materialized earlier historical settled subtrees (empty when `includeEarlier` is false). */
  readonly earlierRows: ReadonlyArray<ThreadSubagentOverviewRow>;
  /** Total count of earlier historical settled subagents outside `primaryRows`. */
  readonly earlierCount: number;
  /** Earlier settled subagents not yet materialized past `earlierLimit`. */
  readonly remainingEarlierCount: number;
  readonly workflowMemberDescendants: ReadonlyMap<
    ThreadId,
    ReadonlyArray<ThreadSubagentOverviewRow>
  >;
  readonly statuses: ReadonlyArray<OrchestrationV2TurnItemStatus>;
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

function collectSubagentThreadIds(subagent: Subagent, target: Set<ThreadId>): void {
  if (subagent.childThreadId !== null) target.add(subagent.childThreadId);
  for (const agent of subagent.workflow?.agents ?? []) {
    if (agent.childThreadId != null) target.add(agent.childThreadId as ThreadId);
  }
}

export function partitionProjectionSubagents(
  projection: Pick<Projection, "runs" | "subagents"> | null | undefined,
) {
  if (projection == null) {
    return { eligible: [] as Subagent[], rolledBackOnlyChildThreadIds: new Set<ThreadId>() };
  }
  const rolledBackRunIds = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const eligible: Subagent[] = [];
  const kept = new Set<ThreadId>();
  const rolledBackOnly = new Set<ThreadId>();
  for (const subagent of projection.subagents) {
    if (subagent.runId !== null && rolledBackRunIds.has(subagent.runId)) {
      collectSubagentThreadIds(subagent, rolledBackOnly);
      continue;
    }
    eligible.push(subagent);
    collectSubagentThreadIds(subagent, kept);
  }
  for (const threadId of kept) rolledBackOnly.delete(threadId);
  return { eligible, rolledBackOnlyChildThreadIds: rolledBackOnly };
}

/** Excludes child shells whose ancestor is only referenced by rolled-back runs. */
export function filterNonRolledBackSubagentShells(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  rolledBackOnlyChildThreadIds: ReadonlySet<ThreadId>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  if (rolledBackOnlyChildThreadIds.size === 0 || shells.length === 0) return shells;
  const byId = new Map(shells.map((shell) => [shell.id, shell]));
  return shells.filter((shell) => {
    const seen = new Set<ThreadId>();
    let current: OrchestrationV2ThreadShell | undefined = shell;
    while (current !== undefined && !seen.has(current.id)) {
      if (rolledBackOnlyChildThreadIds.has(current.id)) return false;
      seen.add(current.id);
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      current = parentId === null ? undefined : byId.get(parentId);
    }
    return true;
  });
}

/** Lightweight check for whether a thread has any non-rolled-back subagents across all turns. */
export function hasAnyThreadSubagents(input: {
  readonly currentThreadId: ThreadId;
  readonly projection: Pick<Projection, "runs" | "subagents"> | null | undefined;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
}): boolean {
  const projection = input.projection;
  let rolledBackRunIds: Set<RunId> | null = null;
  if (projection != null && projection.subagents.length > 0) {
    for (const run of projection.runs) {
      if (run.status === "rolled_back") {
        rolledBackRunIds ??= new Set();
        rolledBackRunIds.add(run.id);
      }
    }
    for (const subagent of projection.subagents) {
      if (
        subagent.runId === null ||
        rolledBackRunIds === null ||
        !rolledBackRunIds.has(subagent.runId)
      ) {
        return true;
      }
    }
  }
  if (input.shells.length === 0) return false;
  const { rolledBackOnlyChildThreadIds } =
    rolledBackRunIds === null
      ? { rolledBackOnlyChildThreadIds: new Set<ThreadId>() }
      : partitionProjectionSubagents(projection);
  return input.shells.some(
    (shell) =>
      shell.id !== input.currentThreadId &&
      !rolledBackOnlyChildThreadIds.has(shell.id) &&
      shell.lineage.parentThreadId === input.currentThreadId &&
      shell.lineage.relationshipToParent === "subagent" &&
      shell.lineage.sideChat !== true,
  );
}

function resolveFocusSubagentRunId(
  projection: Pick<Projection, "runs" | "subagents"> | null | undefined,
  eligible: ReadonlyArray<Subagent>,
  toMillis: (value: DateTime.Utc | null | undefined) => number = dateTimeMillis,
): RunId | null {
  if (projection == null || eligible.length === 0) return null;
  const eligibleRunIds = new Set<RunId>();
  for (const subagent of eligible) {
    if (subagent.runId !== null) eligibleRunIds.add(subagent.runId);
  }
  const activeRun = resolveActiveThreadRun(projection);
  if (activeRun !== null && eligibleRunIds.has(activeRun.id)) {
    return activeRun.id;
  }
  let latestStartedRun: Projection["runs"][number] | null = null;
  for (const run of projection.runs) {
    if (run.status === "rolled_back" || run.startedAt === null) continue;
    if (!eligibleRunIds.has(run.id)) continue;
    if (latestStartedRun === null || run.ordinal > latestStartedRun.ordinal) {
      latestStartedRun = run;
    }
  }
  if (latestStartedRun !== null) {
    return latestStartedRun.id;
  }
  let latestUpdated = eligible[0]!;
  let latestUpdatedMs = toMillis(latestUpdated.updatedAt);
  for (let i = 1; i < eligible.length; i += 1) {
    const candidate = eligible[i]!;
    const ms = toMillis(candidate.updatedAt);
    if (ms > latestUpdatedMs) {
      latestUpdated = candidate;
      latestUpdatedMs = ms;
    }
  }
  return latestUpdated.runId;
}

export interface DeriveThreadSubagentsOverviewInput {
  readonly currentThreadId: ThreadId;
  readonly projection: Pick<Projection, "runs" | "subagents"> | null | undefined;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly reopenedRemoteTaskIds?: ReadonlySet<NodeId> | undefined;
  readonly isThreadHidden?: ((threadId: ThreadId) => boolean) | undefined;
  readonly includeEarlier?: boolean | undefined;
  readonly focusedSettledLimit?: number | undefined;
  readonly earlierLimit?: number | undefined;
  readonly resolve?: M;
}

interface OverviewCacheEntry {
  readonly currentThreadId: ThreadId;
  readonly includeEarlier: boolean;
  readonly focusedSettledLimit: number;
  readonly earlierLimit: number;
  readonly mergedOrder: boolean;
  readonly reopenedRemoteTaskIds: ReadonlySet<NodeId> | undefined;
  readonly isThreadHidden: ((threadId: ThreadId) => boolean) | undefined;
  readonly resolve: M;
  readonly result: ThreadSubagentsOverview;
}

const OVERVIEW_CACHE_ENTRIES_PER_KEY = 8;
const NULL_PROJECTION_KEY = {};
const overviewCache = new WeakMap<
  object,
  WeakMap<ReadonlyArray<OrchestrationV2ThreadShell>, OverviewCacheEntry[]>
>();

function sameOptionalNodeIdSet(
  left: ReadonlySet<NodeId> | undefined,
  right: ReadonlySet<NodeId> | undefined,
): boolean {
  if (left === right) return true;
  return (left?.size ?? 0) === 0 && (right?.size ?? 0) === 0;
}

/**
 * Memoized wrapper around `deriveThreadSubagentsOverview`, WeakMap-keyed by
 * `(projection, shells)` so old snapshots can be garbage-collected automatically.
 */
export function deriveThreadSubagentsOverviewCached(
  input: DeriveThreadSubagentsOverviewInput,
): ThreadSubagentsOverview {
  const projectionKey: object = input.projection ?? NULL_PROJECTION_KEY;
  const includeEarlier = input.includeEarlier ?? true;
  const focusedSettledLimit = Math.max(
    0,
    input.focusedSettledLimit ?? DEFAULT_FOCUSED_SETTLED_SUBAGENT_LIMIT,
  );
  const earlierLimit = includeEarlier
    ? Math.max(0, input.earlierLimit ?? Number.POSITIVE_INFINITY)
    : 0;
  const mergedOrder = input.includeEarlier === undefined && input.earlierLimit === undefined;
  const resolve = input.resolve ?? mSource;

  let byShells = overviewCache.get(projectionKey);
  if (byShells === undefined) {
    byShells = new WeakMap();
    overviewCache.set(projectionKey, byShells);
  }
  let entries = byShells.get(input.shells);
  if (entries === undefined) {
    entries = [];
    byShells.set(input.shells, entries);
  } else {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (
        entry.currentThreadId === input.currentThreadId &&
        entry.includeEarlier === includeEarlier &&
        entry.focusedSettledLimit === focusedSettledLimit &&
        entry.earlierLimit === earlierLimit &&
        entry.mergedOrder === mergedOrder &&
        entry.isThreadHidden === input.isThreadHidden &&
        entry.resolve === resolve &&
        sameOptionalNodeIdSet(entry.reopenedRemoteTaskIds, input.reopenedRemoteTaskIds)
      ) {
        if (i > 0) {
          entries.splice(i, 1);
          entries.unshift(entry);
        }
        return entry.result;
      }
    }
  }

  const result = deriveThreadSubagentsOverview(input);
  entries.unshift({
    currentThreadId: input.currentThreadId,
    includeEarlier,
    focusedSettledLimit,
    earlierLimit,
    mergedOrder,
    reopenedRemoteTaskIds: input.reopenedRemoteTaskIds,
    isThreadHidden: input.isThreadHidden,
    resolve,
    result,
  });
  if (entries.length > OVERVIEW_CACHE_ENTRIES_PER_KEY) {
    entries.length = OVERVIEW_CACHE_ENTRIES_PER_KEY;
  }
  return result;
}

/**
 * Builds the subagent overview (active first, then focus turn, then earlier history).
 * Passing `includeEarlier: false` skips materializing older settled subtrees while keeping counts exact.
 */
export function deriveThreadSubagentsOverview(
  input: DeriveThreadSubagentsOverviewInput,
): ThreadSubagentsOverview {
  const resolve = input.resolve ?? mSource;
  const includeEarlier = input.includeEarlier ?? true;
  const focusedSettledLimit = Math.max(
    0,
    input.focusedSettledLimit ?? DEFAULT_FOCUSED_SETTLED_SUBAGENT_LIMIT,
  );
  const earlierLimit = includeEarlier
    ? Math.max(0, input.earlierLimit ?? Number.POSITIVE_INFINITY)
    : 0;
  const epochMillisCache = new Map<DateTime.Utc, number>();
  const cachedDateTimeMillis = (value: DateTime.Utc | null | undefined): number => {
    if (value == null) return 0;
    const cached = epochMillisCache.get(value);
    if (cached !== undefined) return cached;
    const ms = DateTime.toEpochMillis(value);
    epochMillisCache.set(value, ms);
    return ms;
  };
  const workflowMembersCache = new Map<SubagentWorkflowGroup, ReadonlyArray<RuntimeSubagent>>();
  const getWorkflowMembers = (group: SubagentWorkflowGroup): ReadonlyArray<RuntimeSubagent> => {
    const cached = workflowMembersCache.get(group);
    if (cached !== undefined) return cached;
    const list: RuntimeSubagent[] = [];
    for (const phase of group.phases) {
      for (const member of phase.members) list.push(member);
    }
    for (const member of group.unphasedMembers) list.push(member);
    workflowMembersCache.set(group, list);
    return list;
  };
  const isHidden = (threadId: ThreadId) => input.isThreadHidden?.(threadId) === true;
  const { eligible, rolledBackOnlyChildThreadIds } = partitionProjectionSubagents(input.projection);
  const focusRunId = resolveFocusSubagentRunId(input.projection, eligible, cachedDateTimeMillis);

  const shellsById = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const childSubagentsByParentId = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
  for (const shell of input.shells) {
    if (shellsById.has(shell.id)) continue;
    shellsById.set(shell.id, shell);
    if (
      isHidden(shell.id) ||
      shell.lineage.relationshipToParent !== "subagent" ||
      shell.lineage.sideChat === true
    ) {
      continue;
    }
    const parentId = shell.lineage.parentThreadId;
    if (parentId === null || parentId === shell.id) continue;
    const list = childSubagentsByParentId.get(parentId);
    if (list) list.push(shell);
    else childSubagentsByParentId.set(parentId, [shell]);
  }

  // Mark every active shell and its ancestors so settled ancestors of live sub-subagents stay in primaryRows.
  const activeSubtreeThreadIds = new Set<ThreadId>();
  for (const shell of shellsById.values()) {
    if (!isSubagentShellActive(shell)) continue;
    let current: OrchestrationV2ThreadShell | undefined = shell;
    while (current !== undefined && !activeSubtreeThreadIds.has(current.id)) {
      activeSubtreeThreadIds.add(current.id);
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || parentId === input.currentThreadId) break;
      const parentShell = shellsById.get(parentId);
      if (parentShell === undefined) {
        activeSubtreeThreadIds.add(parentId);
        break;
      }
      current = parentShell;
    }
  }

  const latestByChildThread = selectLatestSubagentsByChildThread(eligible);
  const latestByRemoteKey = new Map<string, Subagent>();
  const threadlessNative: Subagent[] = [];
  for (const subagent of eligible) {
    if (subagent.childThreadId !== null) continue;
    if (subagent.remoteChild !== undefined) {
      let candidate: Subagent = subagent;
      if (input.reopenedRemoteTaskIds?.has(subagent.id) === true) {
        const { progress: _progress, ...rest } = subagent;
        candidate = {
          ...rest,
          status: "running",
          startedAt: null,
          completedAt: null,
          result: null,
        };
      }
      const key = `${subagent.remoteChild.environmentId}:${subagent.remoteChild.threadId}`;
      const existing = latestByRemoteKey.get(key);
      if (existing === undefined || isPreferredRemoteSubagent(candidate, existing)) {
        latestByRemoteKey.set(key, candidate);
      }
      continue;
    }
    threadlessNative.push(subagent);
  }

  const visibleByChildThread = [...latestByChildThread].filter(
    ([childThreadId]) => !isHidden(childThreadId),
  );
  // Only workflow-bearing subagents produce workflow groups; skip converting ordinary rows.
  const workflowCandidates: Subagent[] = [];
  for (const [, subagent] of visibleByChildThread) {
    if (subagent.workflow !== undefined) workflowCandidates.push(subagent);
  }
  for (const subagent of latestByRemoteKey.values()) {
    if (subagent.workflow !== undefined) workflowCandidates.push(subagent);
  }
  for (const subagent of threadlessNative) {
    if (subagent.workflow !== undefined) workflowCandidates.push(subagent);
  }
  const workflowGroupsById = new Map<string, SubagentWorkflowGroup>(
    workflowCandidates.length === 0
      ? []
      : deriveWorkflowGroups(
          projectedSubagentsToRuntime(workflowCandidates).filter(
            (agent) => agent.childThreadId === null || !isHidden(agent.childThreadId as ThreadId),
          ),
          resolve,
        ).map((group) => [group.workflow.id, group]),
  );

  const workflowMemberThreadIds = new Set<ThreadId>();
  for (const group of workflowGroupsById.values()) {
    for (const member of getWorkflowMembers(group)) {
      if (member.childThreadId !== null)
        workflowMemberThreadIds.add(member.childThreadId as ThreadId);
    }
  }

  const visited = new Set<ThreadId>([input.currentThreadId, ...workflowMemberThreadIds]);

  // Visible agents owned by this thread. Each one's launcher id is its subagent node id, which a
  // shell-only child carries as forkedFrom. A native agent launched by another agent is owned by
  // this thread too, so it nests by parentNodeId rather than shell lineage.
  interface LocalEntry {
    readonly key: string;
    readonly childThreadId: ThreadId | null;
    readonly projected: Subagent | null;
    readonly launcherId: NodeId | null;
  }
  const localEntries: LocalEntry[] = [];
  for (const [childThreadId, projected] of visibleByChildThread) {
    if (visited.has(childThreadId)) continue;
    localEntries.push({
      key: `thread:${childThreadId}`,
      childThreadId,
      projected,
      launcherId: projected.id,
    });
  }
  for (const shell of childSubagentsByParentId.get(input.currentThreadId) ?? []) {
    if (
      visited.has(shell.id) ||
      latestByChildThread.has(shell.id) ||
      rolledBackOnlyChildThreadIds.has(shell.id)
    ) {
      continue;
    }
    localEntries.push({
      key: `thread:${shell.id}`,
      childThreadId: shell.id,
      projected: null,
      launcherId: shell.forkedFrom?.type === "node" ? shell.forkedFrom.nodeId : null,
    });
  }
  for (const projected of threadlessNative) {
    localEntries.push({
      key: `subagent:${projected.id}`,
      childThreadId: null,
      projected,
      launcherId: projected.id,
    });
  }
  const launcherIds = new Set<NodeId | null>(localEntries.map((entry) => entry.launcherId));
  const nativeParentIdOf = (entry: LocalEntry) =>
    entry.projected?.origin === "provider_native" && launcherIds.has(entry.projected.parentNodeId)
      ? entry.projected.parentNodeId
      : null;
  const nestedByLauncherId = new Map<NodeId, LocalEntry[]>();
  for (const entry of localEntries) {
    const parentId = nativeParentIdOf(entry);
    if (parentId === null) continue;
    const list = nestedByLauncherId.get(parentId);
    if (list) list.push(entry);
    else nestedByLauncherId.set(parentId, [entry]);
  }
  const placedEntries = new Set<LocalEntry>();

  const buildNode = (params: {
    readonly key: string;
    readonly depth: number;
    readonly parentThreadId: ThreadId;
    readonly childThreadId: ThreadId | null;
    readonly projected: Subagent | null;
    readonly workflowGroup?: SubagentWorkflowGroup | null;
    readonly launcherId?: NodeId | null;
  }): OverviewTreeNode => {
    const { childThreadId, projected } = params;
    if (childThreadId !== null) visited.add(childThreadId);
    const childShell = childThreadId === null ? null : (shellsById.get(childThreadId) ?? null);
    const workflowGroup =
      params.workflowGroup !== undefined
        ? params.workflowGroup
        : projected === null
          ? null
          : (workflowGroupsById.get(projected.id) ?? null);
    const reconciled =
      projected === null ? null : reconcileProjectedSubagentWithShell(projected, childShell);
    const status = workflowGroup
      ? normalizeSubagentStatus(workflowGroup.workflow.status)
      : reconciled !== null
        ? normalizeSubagentStatus(reconciled.status)
        : childShell !== null
          ? shellSubagentStatus(childShell)
          : "idle";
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
    const updatedAt =
      childShell?.updatedAt ??
      completedAt ??
      reconciled?.updatedAt ??
      reconciled?.startedAt ??
      null;

    const childNodes: OverviewTreeNode[] = [];
    const nestedEntries =
      params.launcherId == null ? undefined : nestedByLauncherId.get(params.launcherId);
    for (const nested of nestedEntries ?? []) {
      const node = buildLocalNode(nested, params.depth + 1);
      if (node !== null) childNodes.push(node);
    }
    if (childThreadId !== null) {
      for (const nestedShell of childSubagentsByParentId.get(childThreadId) ?? []) {
        if (!visited.has(nestedShell.id)) {
          childNodes.push(
            buildNode({
              key: `thread:${nestedShell.id}`,
              depth: params.depth + 1,
              parentThreadId: childThreadId,
              childThreadId: nestedShell.id,
              projected: null,
            }),
          );
        }
      }
    }
    if (childNodes.length > 1) childNodes.sort(compareOverviewNodes);

    return {
      row: {
        key: params.key,
        depth: params.depth,
        parentThreadId: params.parentThreadId,
        childThreadId,
        subagent: reconciled,
        rawSubagent: projected,
        childShell,
        workflowGroup,
        stopTarget: resolveOverviewSubagentStopTarget({
          subagent: projected,
          childThreadId,
          childShell,
          active,
        }),
        status,
        active,
        subtreeActive: active || childNodes.some((child) => child.row.subtreeActive),
        childCount: childNodes.length,
        startedAt,
        completedAt,
        updatedAt,
        sortTimeMs: Math.max(
          cachedDateTimeMillis(startedAt),
          cachedDateTimeMillis(completedAt),
          cachedDateTimeMillis(reconciled?.updatedAt),
          cachedDateTimeMillis(childShell?.updatedAt),
          cachedDateTimeMillis(childShell?.createdAt),
        ),
      },
      children: childNodes,
    };
  };

  /** Builds a row owned by this thread, or null when it is already shown. */
  const buildLocalNode = (entry: LocalEntry, depth: number): OverviewTreeNode | null => {
    if (placedEntries.has(entry)) return null;
    if (entry.childThreadId !== null && visited.has(entry.childThreadId)) return null;
    placedEntries.add(entry);
    return buildNode({ ...entry, depth, parentThreadId: input.currentThreadId });
  };

  const activeWorkflowMemberStatusCache = new Map<
    SubagentWorkflowGroup,
    OrchestrationV2TurnItemStatus | null
  >();
  const activeWorkflowMemberStatus = (
    group: SubagentWorkflowGroup,
  ): OrchestrationV2TurnItemStatus | null => {
    if (activeWorkflowMemberStatusCache.has(group)) {
      return activeWorkflowMemberStatusCache.get(group)!;
    }
    let best: OrchestrationV2TurnItemStatus | null = null;
    for (const member of getWorkflowMembers(group)) {
      if (member.childThreadId === null) continue;
      const shell = shellsById.get(member.childThreadId as ThreadId);
      if (shell === undefined || !isSubagentShellActive(shell)) continue;
      const status = shellSubagentStatus(shell);
      if (best === null || remoteSubagentRank(status) > remoteSubagentRank(best)) {
        best = status;
      }
    }
    activeWorkflowMemberStatusCache.set(group, best);
    return best;
  };

  const hasActiveNativeDescendant = (
    launcherId: NodeId | null,
    seen = new Set<NodeId>(),
  ): boolean => {
    if (launcherId === null || seen.has(launcherId)) return false;
    seen.add(launcherId);
    for (const child of nestedByLauncherId.get(launcherId) ?? []) {
      if (
        child.projected !== null &&
        isActiveSubagentStatus(normalizeSubagentStatus(child.projected.status))
      ) {
        return true;
      }
      if (child.childThreadId !== null && activeSubtreeThreadIds.has(child.childThreadId)) {
        return true;
      }
      if (hasActiveNativeDescendant(child.launcherId, seen)) return true;
    }
    return false;
  };

  const isLocalEntryActive = (entry: LocalEntry): boolean => {
    const workflowGroup =
      entry.projected === null ? null : (workflowGroupsById.get(entry.projected.id) ?? null);
    if (workflowGroup !== null) {
      if (
        isOrchestrationV2WorkActive(normalizeSubagentStatus(workflowGroup.workflow.status)) ||
        activeWorkflowMemberStatus(workflowGroup) !== null ||
        getWorkflowMembers(workflowGroup).some(
          (member) =>
            member.childThreadId !== null &&
            activeSubtreeThreadIds.has(member.childThreadId as ThreadId),
        )
      ) {
        return true;
      }
    }
    if (
      entry.projected !== null &&
      isOrchestrationV2WorkActive(normalizeSubagentStatus(entry.projected.status))
    ) {
      return true;
    }
    if (entry.childThreadId !== null && activeSubtreeThreadIds.has(entry.childThreadId)) {
      return true;
    }
    return hasActiveNativeDescendant(entry.launcherId);
  };

  const quickSortTimeMs = (
    projected: Subagent | null,
    childShell: OrchestrationV2ThreadShell | null,
  ): number =>
    Math.max(
      cachedDateTimeMillis(projected?.startedAt),
      cachedDateTimeMillis(projected?.completedAt),
      cachedDateTimeMillis(projected?.updatedAt),
      cachedDateTimeMillis(childShell?.updatedAt),
      cachedDateTimeMillis(childShell?.createdAt),
    );

  type RootCandidate =
    | {
        readonly kind: "local";
        readonly key: string;
        readonly entry: LocalEntry;
        readonly active: boolean;
        readonly inFocusTurn: boolean;
        readonly sortTimeMs: number;
      }
    | {
        readonly kind: "remote";
        readonly key: string;
        readonly subagent: Subagent;
        readonly active: boolean;
        readonly inFocusTurn: boolean;
        readonly sortTimeMs: number;
      };

  const rootCandidates: RootCandidate[] = [];
  const rootEntries = localEntries.filter((entry) => nativeParentIdOf(entry) === null);
  const rootEntrySet = new Set(rootEntries);
  const candidateLocalEntries =
    rootEntries.length === localEntries.length
      ? rootEntries
      : [...rootEntries, ...localEntries.filter((entry) => !rootEntrySet.has(entry))];

  // Skip entries already nested beneath a local root so only actual roots enter rootCandidates.
  const nestedEntrySet = new Set<LocalEntry>();
  const markNested = (launcherId: NodeId | null, seen = new Set<NodeId>()) => {
    if (launcherId === null || seen.has(launcherId)) return;
    seen.add(launcherId);
    for (const child of nestedByLauncherId.get(launcherId) ?? []) {
      nestedEntrySet.add(child);
      markNested(child.launcherId, seen);
    }
  };
  for (const entry of rootEntries) markNested(entry.launcherId);

  for (const entry of candidateLocalEntries) {
    if (nestedEntrySet.has(entry)) continue;
    const childShell =
      entry.childThreadId === null ? null : (shellsById.get(entry.childThreadId) ?? null);
    const active = isLocalEntryActive(entry);
    const inFocusTurn =
      focusRunId === null
        ? true
        : entry.projected !== null
          ? entry.projected.runId === focusRunId ||
            (entry.projected.workflow !== undefined && entry.projected.runId === null)
          : false;
    rootCandidates.push({
      kind: "local",
      key: entry.key,
      entry,
      active,
      inFocusTurn,
      sortTimeMs: quickSortTimeMs(entry.projected, childShell),
    });
  }
  for (const [remoteKey, remoteSubagent] of latestByRemoteKey.entries()) {
    const active = isOrchestrationV2WorkActive(normalizeSubagentStatus(remoteSubagent.status));
    rootCandidates.push({
      kind: "remote",
      key: `remote:${remoteKey}`,
      subagent: remoteSubagent,
      active,
      inFocusTurn: focusRunId === null || remoteSubagent.runId === focusRunId,
      sortTimeMs: quickSortTimeMs(remoteSubagent, null),
    });
  }

  if (rootCandidates.length > 1) {
    rootCandidates.sort((left, right) => {
      if (left.active !== right.active) return left.active ? -1 : 1;
      if (left.sortTimeMs !== right.sortTimeMs) return right.sortTimeMs - left.sortTimeMs;
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
    });
  }

  const primaryCandidates: RootCandidate[] = [];
  const earlierCandidates: RootCandidate[] = [];
  let primarySettledCount = 0;
  for (const candidate of rootCandidates) {
    if (candidate.active) {
      primaryCandidates.push(candidate);
    } else if (candidate.inFocusTurn && primarySettledCount < focusedSettledLimit) {
      primaryCandidates.push(candidate);
      primarySettledCount += 1;
    } else {
      earlierCandidates.push(candidate);
    }
  }
  if (primaryCandidates.length === 0 && earlierCandidates.length > 0 && focusedSettledLimit > 0) {
    primaryCandidates.push(...earlierCandidates.splice(0, focusedSettledLimit));
  }

  const buildCandidateNode = (candidate: RootCandidate): OverviewTreeNode | null =>
    candidate.kind === "local"
      ? buildLocalNode(candidate.entry, 0)
      : buildNode({
          key: candidate.key,
          depth: 0,
          parentThreadId: input.currentThreadId,
          childThreadId: null,
          projected: candidate.subagent,
          workflowGroup: null,
        });

  let primaryRootNodes: OverviewTreeNode[] = [];
  for (const candidate of primaryCandidates) {
    const node = buildCandidateNode(candidate);
    if (node !== null) primaryRootNodes.push(node);
  }

  let earlierRootNodes: OverviewTreeNode[] = [];
  const materializedEarlierSlice = earlierLimit > 0 ? earlierCandidates.slice(0, earlierLimit) : [];
  const skippedEarlierSlice =
    earlierLimit > 0 ? earlierCandidates.slice(earlierLimit) : earlierCandidates;
  for (const candidate of materializedEarlierSlice) {
    const node = buildCandidateNode(candidate);
    if (node !== null) earlierRootNodes.push(node);
  }

  const materializedWorkflowMemberIds = new Set<ThreadId>();
  const collectMaterializedWorkflowMembers = (nodes: ReadonlyArray<OverviewTreeNode>) => {
    for (const node of nodes) {
      if (node.row.workflowGroup !== null) {
        for (const member of getWorkflowMembers(node.row.workflowGroup)) {
          if (member.childThreadId !== null) {
            materializedWorkflowMemberIds.add(member.childThreadId as ThreadId);
          }
        }
      }
      if (node.children.length > 0) collectMaterializedWorkflowMembers(node.children);
    }
  };
  collectMaterializedWorkflowMembers(primaryRootNodes);
  collectMaterializedWorkflowMembers(earlierRootNodes);

  const workflowMemberDescendants = new Map<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>();
  for (const memberThreadId of materializedWorkflowMemberIds) {
    const memberChildNodes: OverviewTreeNode[] = [];
    for (const nestedShell of childSubagentsByParentId.get(memberThreadId) ?? []) {
      if (!visited.has(nestedShell.id)) {
        memberChildNodes.push(
          buildNode({
            key: `thread:${nestedShell.id}`,
            depth: 1,
            parentThreadId: memberThreadId,
            childThreadId: nestedShell.id,
            projected: null,
          }),
        );
      }
    }
    if (memberChildNodes.length === 0) continue;
    if (memberChildNodes.length > 1) memberChildNodes.sort(compareOverviewNodes);
    workflowMemberDescendants.set(memberThreadId, flattenOverviewNodes(memberChildNodes));
  }

  const markWorkflowSubtreeActive = (node: OverviewTreeNode): OverviewTreeNode => {
    const { workflowGroup } = node.row;
    if (workflowGroup === null || node.row.subtreeActive) return node;
    const memberActive =
      activeWorkflowMemberStatus(workflowGroup) !== null ||
      getWorkflowMembers(workflowGroup).some(
        (member) =>
          member.childThreadId !== null &&
          workflowMemberDescendants
            .get(member.childThreadId as ThreadId)
            ?.some((d) => d.subtreeActive) === true,
      );
    return memberActive ? { ...node, row: { ...node.row, subtreeActive: true } } : node;
  };

  primaryRootNodes = primaryRootNodes.map(markWorkflowSubtreeActive);
  if (primaryRootNodes.length > 1) primaryRootNodes.sort(compareOverviewNodes);
  earlierRootNodes = earlierRootNodes.map(markWorkflowSubtreeActive);
  if (earlierRootNodes.length > 1) earlierRootNodes.sort(compareOverviewNodes);

  const primaryRows = flattenOverviewNodes(primaryRootNodes);
  const earlierRows = flattenOverviewNodes(earlierRootNodes);
  const rows =
    earlierRows.length === 0
      ? primaryRows
      : input.includeEarlier === undefined && input.earlierLimit === undefined
        ? (() => {
            const combined = [...primaryRootNodes, ...earlierRootNodes];
            if (combined.length > 1) combined.sort(compareOverviewNodes);
            return flattenOverviewNodes(combined);
          })()
        : [...primaryRows, ...earlierRows];

  const statuses: OrchestrationV2TurnItemStatus[] = [];
  let totalCount = 0;
  let liveCount = 0;
  let settledCount = 0;
  const countStatus = (effectiveStatus: OrchestrationV2TurnItemStatus) => {
    totalCount += 1;
    statuses.push(effectiveStatus);
    if (isActiveSubagentStatus(effectiveStatus)) liveCount += 1;
    else if (isTerminalSubagentStatus(effectiveStatus)) settledCount += 1;
  };
  const countRow = (row: ThreadSubagentOverviewRow) => {
    const effectiveStatus =
      row.workflowGroup !== null && !row.active
        ? (activeWorkflowMemberStatus(row.workflowGroup) ?? row.status)
        : row.status;
    countStatus(effectiveStatus);
  };
  for (const row of rows) countRow(row);
  for (const descendants of workflowMemberDescendants.values()) {
    for (const row of descendants) countRow(row);
  }

  let unmaterializedEarlierCount = 0;
  const countUnmaterializedShellDescendants = (
    parentId: ThreadId,
    seenThreads: Set<ThreadId>,
    countAsEarlierRow: boolean,
  ) => {
    for (const child of childSubagentsByParentId.get(parentId) ?? []) {
      if (seenThreads.has(child.id)) continue;
      seenThreads.add(child.id);
      if (countAsEarlierRow) unmaterializedEarlierCount += 1;
      countStatus(shellSubagentStatus(child));
      countUnmaterializedShellDescendants(child.id, seenThreads, countAsEarlierRow);
    }
  };
  const countUnmaterializedLocal = (
    entry: LocalEntry,
    seenEntries: Set<LocalEntry>,
    seenThreads: Set<ThreadId>,
  ) => {
    if (seenEntries.has(entry)) return;
    if (entry.childThreadId !== null && seenThreads.has(entry.childThreadId)) return;
    seenEntries.add(entry);
    if (entry.childThreadId !== null) seenThreads.add(entry.childThreadId);
    const childShell =
      entry.childThreadId === null ? null : (shellsById.get(entry.childThreadId) ?? null);
    const workflowGroup =
      entry.projected === null ? null : (workflowGroupsById.get(entry.projected.id) ?? null);
    const reconciled =
      entry.projected === null
        ? null
        : reconcileProjectedSubagentWithShell(entry.projected, childShell);
    const rawStatus = workflowGroup
      ? normalizeSubagentStatus(workflowGroup.workflow.status)
      : reconciled !== null
        ? normalizeSubagentStatus(reconciled.status)
        : childShell !== null
          ? shellSubagentStatus(childShell)
          : "idle";
    const effectiveStatus =
      workflowGroup !== null && !isOrchestrationV2WorkActive(rawStatus)
        ? (activeWorkflowMemberStatus(workflowGroup) ?? rawStatus)
        : rawStatus;
    unmaterializedEarlierCount += 1;
    countStatus(effectiveStatus);
    if (entry.launcherId !== null) {
      for (const nested of nestedByLauncherId.get(entry.launcherId) ?? []) {
        countUnmaterializedLocal(nested, seenEntries, seenThreads);
      }
    }
    if (entry.childThreadId !== null) {
      countUnmaterializedShellDescendants(entry.childThreadId, seenThreads, true);
    }
    if (workflowGroup !== null) {
      for (const member of getWorkflowMembers(workflowGroup)) {
        if (member.childThreadId !== null) {
          seenThreads.add(member.childThreadId as ThreadId);
          countUnmaterializedShellDescendants(member.childThreadId as ThreadId, seenThreads, false);
        }
      }
    }
  };
  if (skippedEarlierSlice.length > 0) {
    const seenEntries = new Set<LocalEntry>(placedEntries);
    const seenThreads = new Set<ThreadId>(visited);
    for (const candidate of skippedEarlierSlice) {
      if (candidate.kind === "remote") {
        unmaterializedEarlierCount += 1;
        countStatus(normalizeSubagentStatus(candidate.subagent.status));
      } else {
        countUnmaterializedLocal(candidate.entry, seenEntries, seenThreads);
      }
    }
  }

  return {
    rows,
    primaryRows,
    earlierRows,
    earlierCount: earlierRows.length + unmaterializedEarlierCount,
    remainingEarlierCount: unmaterializedEarlierCount,
    workflowMemberDescendants,
    statuses,
    totalCount,
    liveCount,
    settledCount,
  };
}
