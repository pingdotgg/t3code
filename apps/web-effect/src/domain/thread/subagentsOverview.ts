import {
  formatSubagentDisplayTitle,
  subagentCardDetail,
  subagentDetailPreview,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  isTerminalSubagentStatus,
  promptTitle,
  workflowMemberModelSelection,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { selectLatestSubagentsByChildThread } from "@t3tools/client-runtime/state/thread-relationships";
import {
  deriveThreadSubagentsOverview,
  filterNonRolledBackSubagentShells,
  hasAnyThreadSubagents,
  isSubagentShellActive,
  normalizeSubagentStatus,
  partitionProjectionSubagents,
  reconcileProjectedSubagentWithShell,
  resolveOverviewSubagentStopTarget,
  type OverviewSubagentStopTarget,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { hiddenThreadKeys } from "@t3tools/client-runtime/state/thread-tag-filter";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  OrchestrationV2TurnItemStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { M } from "gt-i18n";
import { msg } from "gt-i18n";

import { AgentTiming, phaseTiming } from "./detailsData.ts";
import { SubagentMember } from "./timeline.ts";

// apps/web ThreadSubagentsPanel and ChatView's subagent facts: the panel's rows from client-runtime
// deriveThreadSubagentsOverview, and what the panel's tab and its proactive offer read.

/** apps/web's Subagents tab dot: a child asks for approval or input, else something runs. */
export const SubagentsTabStatus = Schema.NullOr(
  Schema.Literals(["approval", "user_input", "running"]),
);
export type SubagentsTabStatus = typeof SubagentsTabStatus.Type;

/** What the panel's tab, the "+" menu and the proactive offer read, without the family read. */
export const SubagentsSummary = Schema.Struct({
  available: Schema.Boolean,
  tab: SubagentsTabStatus,
  /** apps/web deriveProactiveSubagentsKey: every child, and the ones at work. */
  key: Schema.NullOr(Schema.String),
  activeKey: Schema.NullOr(Schema.String),
});
export type SubagentsSummary = typeof SubagentsSummary.Type;

export const EMPTY_SUBAGENTS_SUMMARY: SubagentsSummary = {
  available: false,
  tab: null,
  key: null,
  activeKey: null,
};

/** How Stop reaches a row: the subagent, its whole workflow, or an app-owned child's thread. */
export const PanelStop = Schema.Struct({
  kind: Schema.Literals(["workflow", "subagent", "thread"]),
  threadId: ThreadId,
  subagentId: Schema.NullOr(NodeId),
});
export type PanelStop = typeof PanelStop.Type;

const PanelWorkflowMember = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: OrchestrationV2TurnItemStatus,
  childThreadId: Schema.NullOr(ThreadId),
  timing: AgentTiming,
  detail: Schema.NullOr(Schema.String),
  card: SubagentMember,
});
export type PanelWorkflowMember = typeof PanelWorkflowMember.Type;

const PanelWorkflowPhase = Schema.Struct({
  index: Schema.Number,
  title: Schema.String,
  running: Schema.Boolean,
  settledCount: Schema.Number,
  timing: AgentTiming,
  members: Schema.Array(PanelWorkflowMember),
});

export const PanelRow = Schema.Struct({
  key: Schema.String,
  depth: Schema.Number,
  childThreadId: Schema.NullOr(ThreadId),
  title: Schema.String,
  status: OrchestrationV2TurnItemStatus,
  active: Schema.Boolean,
  attention: Schema.NullOr(Schema.Literals(["approval", "user_input"])),
  timing: AgentTiming,
  updatedAt: Schema.NullOr(Schema.String),
  childCount: Schema.Number,
  /** What the model label resolves from, with the machine's providers. */
  model: Schema.NullOr(Schema.String),
  modelSelection: Schema.NullOr(ModelSelection),
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  driver: Schema.NullOr(Schema.String),
  /** The child's branch where it differs from the parent's. */
  branch: Schema.NullOr(Schema.String),
  preview: Schema.NullOr(Schema.String),
  stop: Schema.NullOr(PanelStop),
  /** The hover card's agent; a row known only from its thread's shell has none. */
  card: Schema.NullOr(SubagentMember),
  workflow: Schema.NullOr(
    Schema.Struct({
      subtreeActive: Schema.Boolean,
      phases: Schema.Array(PanelWorkflowPhase),
      unphased: Schema.Array(PanelWorkflowMember),
    }),
  ),
  remote: Schema.NullOr(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
});
export type PanelRow = typeof PanelRow.Type;

export const FamilyRead = Schema.Literals(["pending", "failed", "settled"]);
export type FamilyRead = typeof FamilyRead.Type;

export const SubagentsPanelData = Schema.Struct({
  rows: Schema.Array(PanelRow),
  /** Sub-subagents a workflow member started, under that member's thread. */
  memberDescendants: Schema.Record(Schema.String, Schema.Array(PanelRow)),
  statuses: Schema.Array(OrchestrationV2TurnItemStatus),
  totalCount: Schema.Number,
  read: FamilyRead,
  /** No rows yet, but the shell says some run: the panel waits instead of saying "none". */
  loading: Schema.Boolean,
});
export type SubagentsPanelData = typeof SubagentsPanelData.Type;

type Shell = OrchestrationV2ThreadShell;
type Parent = Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> & {
  readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "id" | "branch">;
};

/** apps/web descendantSubagentsAtom: the subagent threads under a thread, nested ones too. */
export function descendantSubagentShells(
  threads: ReadonlyArray<Shell>,
  threadId: ThreadId,
): ReadonlyArray<Shell> {
  const byParent = new Map<ThreadId, Shell[]>();
  for (const thread of threads) {
    if (thread.lineage.relationshipToParent !== "subagent" || thread.lineage.sideChat === true) {
      continue;
    }
    const parentId = thread.lineage.parentThreadId;
    if (parentId === null || parentId === thread.id) continue;
    const list = byParent.get(parentId);
    if (list === undefined) byParent.set(parentId, [thread]);
    else list.push(thread);
  }
  const seen = new Set<ThreadId>([threadId]);
  const queue: ThreadId[] = [threadId];
  const found: Shell[] = [];
  for (const parentId of queue) {
    for (const child of byParent.get(parentId) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      found.push(child);
      queue.push(child.id);
    }
  }
  return found;
}

/** apps/web threadSubagentsPanel.logic hasActiveFamilySubagents. */
function hasActiveFamilySubagents(input: {
  readonly projectedSubagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "status">>;
  readonly pendingSubagentTasks: number;
  readonly runningSubagentCount: number;
  readonly childSubagentShells: ReadonlyArray<Shell>;
  readonly reopenedRemoteTaskIds: ReadonlySet<NodeId>;
}) {
  return (
    input.pendingSubagentTasks > 0 ||
    input.runningSubagentCount > 0 ||
    input.reopenedRemoteTaskIds.size > 0 ||
    input.projectedSubagents.some((agent) => isOrchestrationV2WorkActive(agent.status)) ||
    input.childSubagentShells.some(isSubagentShellActive)
  );
}

function subagentChildKey(
  subagent: Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">,
): string | null {
  if (subagent.childThreadId !== null) return `thread:${subagent.childThreadId}`;
  const remote = subagent.remoteChild;
  return remote === undefined ? null : `remote:${remote.environmentId}:${remote.threadId}`;
}

/**
 * apps/web threadSubagentsPanel.logic deriveProactiveSubagentsKey: one entry per child (its key
 * and every record of it, `|`-joined), which counts as offered when any of its members was.
 */
export function deriveProactiveSubagentsKey(input: {
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "id" | "childThreadId" | "remoteChild" | "status" | "workflow">
  >;
  readonly childSubagentShells: ReadonlyArray<Pick<Shell, "id" | "activityRunStatus" | "status">>;
  readonly reopenedRemoteTaskIds?: ReadonlySet<NodeId> | undefined;
}): { readonly key: string | null; readonly activeKey: string | null } {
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
      if (agent.childThreadId != null) projectedChildThreadIds.add(agent.childThreadId);
    }
    const shellActive =
      (subagent.childThreadId !== null && activeShellIds.has(subagent.childThreadId)) ||
      workflowAgents.some(
        (agent) => agent.childThreadId != null && activeShellIds.has(agent.childThreadId),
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
    key: keys.size === 0 ? null : [...keys].toSorted().join(","),
    activeKey: activeIds.size === 0 ? null : [...activeIds].toSorted().join(","),
  };
}

/** apps/web ChatView's subagent facts: whether the tab is offered, its dot, and the offer keys. */
export function deriveSubagentsSummary(input: {
  readonly projection: Parent;
  readonly shell: Shell | null;
  readonly descendants: ReadonlyArray<Shell>;
  readonly reopenedRemoteTaskIds: ReadonlySet<NodeId>;
  /** A settled family read backs `descendants`, so a settled child missing from them is gone. */
  readonly childShellsComplete?: boolean;
}): SubagentsSummary {
  const threadId = input.projection.thread.id;
  const { eligible, rolledBackOnlyChildThreadIds } = partitionProjectionSubagents(input.projection);
  const pendingTasks = (input.shell?.pendingBackgroundTasks ?? []).filter(
    (task) => task.kind === "subagent",
  ).length;
  const runningCount = input.shell?.runningSubagentCount ?? 0;
  const children = filterNonRolledBackSubagentShells(
    input.descendants,
    rolledBackOnlyChildThreadIds,
  );
  const active = hasActiveFamilySubagents({
    projectedSubagents: eligible,
    pendingSubagentTasks: pendingTasks,
    runningSubagentCount: runningCount,
    childSubagentShells: children,
    reopenedRemoteTaskIds: input.reopenedRemoteTaskIds,
  });
  let request: "approval" | "user_input" | null = null;
  for (const child of children) {
    const kind = subagentRequest(child);
    if (kind === "approval") {
      request = "approval";
      break;
    }
    request ??= kind;
  }
  const keys = deriveProactiveSubagentsKey({
    subagents: eligible,
    childSubagentShells: children,
    reopenedRemoteTaskIds: input.reopenedRemoteTaskIds,
  });
  return {
    available:
      pendingTasks > 0 ||
      runningCount > 0 ||
      hasAnyThreadSubagents({
        currentThreadId: threadId,
        projection: input.projection,
        shells: children,
        childShellsComplete: input.childShellsComplete === true,
      }),
    tab: request ?? (active ? "running" : null),
    key: keys.key,
    activeKey: keys.activeKey,
  };
}

export const sameSubagentsSummary = (a: SubagentsSummary, b: SubagentsSummary) =>
  a.available === b.available && a.tab === b.tab && a.key === b.key && a.activeKey === b.activeKey;

const panelStop = (target: OverviewSubagentStopTarget | null): PanelStop | null =>
  target === null
    ? null
    : target.kind === "thread"
      ? { kind: "thread", threadId: target.input.threadId, subagentId: null }
      : { kind: target.kind, threadId: target.input.threadId, subagentId: target.input.subagentId };

const iso = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));

const nonEmpty = (value: string | null | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

/** apps/web ThreadSubagentsPanel formatCompactPreview. */
export function formatCompactPreview(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/^Requested model [^;\n]+;\s*the provider reported running [^\n]+?\.(?=\s|$)\s*/i, "")
    // Brackets that are no link are matched and kept whole, up to the last `](` that the same
    // whitespace breaks: retrying from each `[` is quadratic.
    .replace(
      /\[([^\]]+)(?:$|\](?:(\([^)\s]*(?:\)|$))|\((?:[^)\s]*\]\()?)?)/g,
      (match, label: string, destination?: string) => (destination === undefined ? match : label),
    )
    .replace(/[*`#]+/g, "")
    .trim();
  return subagentCardDetail(cleaned.length > 0 ? cleaned : raw);
}

const cardOf = (
  agent: OrchestrationV2Subagent,
  title: string,
  status: OrchestrationV2TurnItemStatus,
  timing: AgentTiming,
): SubagentMember => ({
  id: agent.id,
  title,
  driver: agent.driver,
  status,
  result: agent.result?.trim() ?? "",
  progress: agent.progress?.trim() ?? "",
  startedAt: timing.startedAt,
  completedAt: timing.completedAt,
  childThreadId: agent.childThreadId,
  remoteLabel: agent.remoteChild?.label ?? null,
  remote:
    agent.remoteChild === undefined
      ? null
      : { environmentId: agent.remoteChild.environmentId, threadId: agent.remoteChild.threadId },
  providerInstanceId: agent.providerInstanceId,
  origin: agent.origin,
  model: agent.model ?? null,
  modelSelection: agent.modelSelection ?? null,
});

const workflowMember = (
  member: RuntimeSubagent,
  providerInstanceId: ProviderInstanceId | null,
  driver: string,
): PanelWorkflowMember => {
  const timing = {
    status: member.status,
    startedAt: member.startedAt,
    completedAt: member.completedAt,
  };
  const childThreadId = member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
  return {
    id: member.id,
    title: member.title,
    status: member.status,
    childThreadId,
    timing,
    detail: subagentCardDetail(
      isTerminalSubagentStatus(member.status)
        ? (member.error ?? member.result ?? member.progress)
        : member.progress,
    ),
    card: {
      id: member.id,
      title: member.title,
      driver,
      status: member.status,
      result: (member.result ?? member.error ?? "").trim(),
      progress: member.progress?.trim() ?? "",
      startedAt: member.startedAt,
      completedAt: member.completedAt,
      childThreadId,
      remoteLabel: null,
      remote: null,
      providerInstanceId: providerInstanceId ?? ProviderInstanceId.make(driver),
      origin: "provider_native",
      model: member.model,
      modelSelection:
        providerInstanceId === null
          ? null
          : (workflowMemberModelSelection(member, providerInstanceId) ?? null),
    },
  };
};

function panelRow(
  row: ThreadSubagentOverviewRow,
  parent: { readonly branch: string | null },
  m: M,
): PanelRow {
  const { subagent, childShell, workflowGroup, status, active } = row;
  const remote = subagent?.remoteChild;
  const title = formatSubagentDisplayTitle(
    nonEmpty(workflowGroup?.workflow.workflowName) ??
      nonEmpty(childShell?.title) ??
      nonEmpty(subagent?.title) ??
      (subagent && subagent.prompt.trim().length > 0 ? promptTitle(subagent.prompt) : null) ??
      m(msg("Subagent")),
  );
  // A recorded model names the subagent even when its catalog no longer lists it; the child
  // thread's selection stands in only when none was recorded.
  const metadataSelection =
    subagent?.modelSelection ?? (subagent?.model?.trim() ? undefined : childShell?.modelSelection);
  const providerInstanceId =
    metadataSelection?.instanceId ??
    subagent?.providerInstanceId ??
    childShell?.modelSelection.instanceId ??
    null;
  const driver = subagent?.driver ?? null;
  const attention = childShell === null ? null : subagentRequest(childShell);
  const timing = {
    status,
    startedAt: iso(row.startedAt),
    completedAt: iso(row.completedAt),
  };
  const target = row.stopTarget;
  const stop: PanelStop | null =
    target === null
      ? null
      : target.kind === "thread"
        ? { kind: "thread", threadId: target.input.threadId, subagentId: null }
        : {
            kind: target.kind,
            threadId: target.input.threadId,
            subagentId: target.input.subagentId,
          };
  const preview = formatCompactPreview(
    (subagent ? subagentDetailPreview(subagent) : null) ??
      (childShell?.latestVisibleMessage?.role === "assistant"
        ? childShell.latestVisibleMessage.text
        : null),
  );
  const workflowDriver = driver ?? "";
  return {
    key: row.key,
    depth: row.depth,
    childThreadId: row.childThreadId,
    title,
    status,
    active,
    attention: remote === undefined ? attention : null,
    timing,
    updatedAt: !active && row.updatedAt !== null ? DateTime.formatIso(row.updatedAt) : null,
    childCount: row.childCount,
    model: subagent?.model ?? null,
    // A subagent that reports its own model is not described by the child thread's selection.
    modelSelection: metadataSelection ?? null,
    providerInstanceId,
    driver,
    branch:
      remote === undefined && childShell?.branch && childShell.branch !== parent.branch
        ? childShell.branch
        : null,
    preview,
    stop: remote === undefined ? stop : null,
    card: subagent === null ? null : cardOf(subagent, title, status, timing),
    workflow:
      workflowGroup === null
        ? null
        : {
            subtreeActive: row.subtreeActive,
            phases: workflowGroup.phases
              .filter((phase) => phase.members.length > 0)
              .map((phase) => ({
                index: phase.index,
                title: phase.title,
                running: phase.state === "running",
                settledCount: phase.settledCount,
                timing: phaseTiming(phase.members, phase.state === "running"),
                members: phase.members.map((member) =>
                  workflowMember(member, providerInstanceId, workflowDriver),
                ),
              })),
            unphased: workflowGroup.unphasedMembers.map((member) =>
              workflowMember(member, providerInstanceId, workflowDriver),
            ),
          },
    remote:
      remote === undefined
        ? null
        : { environmentId: remote.environmentId, threadId: remote.threadId, label: remote.label },
  };
}

/**
 * apps/web useHiddenThreadKeys for one environment: the threads its tag filter hides, a subagent
 * or side chat following its parent. Null while the filter is off, so nothing is computed then.
 */
export function hiddenThreadIds(
  environmentId: EnvironmentId,
  threads: ReadonlyArray<Shell>,
  hiddenTags: ReadonlyArray<string> | null,
): ReadonlySet<string> | null {
  if (hiddenTags === null) return null;
  const keys = hiddenThreadKeys([{ environmentId, threads, hiddenTags }]);
  return new Set(
    threads
      .filter((thread) => keys.has(threadKey({ environmentId, threadId: thread.id })))
      .map((thread) => thread.id),
  );
}

/** apps/web ThreadSubagentsPanel's rows, from the projection and the family's shells. */
export function deriveSubagentsPanel(input: {
  readonly projection: Parent;
  readonly shell: Shell | null;
  readonly descendants: ReadonlyArray<Shell>;
  readonly reopenedRemoteTaskIds: ReadonlySet<NodeId>;
  readonly read: FamilyRead;
  /**
   * A settled family read and the loaded shell back `descendants`, so a settled child missing
   * from them was archived or deleted and leaves the list.
   */
  readonly childShellsComplete?: boolean;
  /** Threads the tag filter hides (`hiddenThreadIds`); their rows are left out. */
  readonly hidden?: ReadonlySet<string> | null;
  readonly m: M;
}): SubagentsPanelData {
  const hidden = input.hidden ?? null;
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: input.projection.thread.id,
    projection: input.projection,
    shells: input.descendants,
    reopenedRemoteTaskIds: input.reopenedRemoteTaskIds,
    isThreadHidden: hidden === null ? undefined : (threadId) => hidden.has(threadId),
    childShellsComplete: input.childShellsComplete === true,
    resolve: input.m,
  });
  const parent = input.projection.thread;
  const loading =
    overview.rows.length === 0 &&
    (input.read === "pending" ||
      (input.read !== "failed" &&
        ((input.shell?.runningSubagentCount ?? 0) > 0 ||
          (input.shell?.pendingBackgroundTasks ?? []).some((task) => task.kind === "subagent"))));
  return {
    rows: overview.rows.map((row) => panelRow(row, parent, input.m)),
    memberDescendants: Object.fromEntries(
      [...overview.workflowMemberDescendants].map(([threadId, rows]) => [
        threadId,
        rows.map((row) => panelRow(row, parent, input.m)),
      ]),
    ),
    statuses: overview.statuses,
    totalCount: overview.totalCount,
    read: input.read,
    loading,
  };
}

/** apps/web SideThreadPane's subagent header: how the subagent stands, and how Stop reaches it. */
export const SubagentPane = Schema.Struct({
  status: OrchestrationV2TurnItemStatus,
  timing: AgentTiming,
  stop: Schema.NullOr(PanelStop),
  driver: Schema.NullOr(Schema.String),
});
export type SubagentPane = typeof SubagentPane.Type;

export function deriveSubagentPane(
  parentSubagents: ReadonlyArray<OrchestrationV2Subagent>,
  child: Shell,
): SubagentPane {
  const matched = selectLatestSubagentsByChildThread(parentSubagents).get(child.id);
  const reconciled =
    matched === undefined ? null : reconcileProjectedSubagentWithShell(matched, child);
  const status =
    reconciled !== null
      ? normalizeSubagentStatus(reconciled.status)
      : normalizeSubagentStatus(
          child.activityRunStatus ?? (child.status === "queued" ? "pending" : child.status),
        );
  const running = isOrchestrationV2WorkActive(status);
  return {
    status,
    timing: {
      status,
      startedAt: iso(
        reconciled !== null
          ? reconciled.startedAt
          : (child.activityRunStartedAt ?? child.latestRunStartedAt ?? null),
      ),
      completedAt: running
        ? null
        : iso(reconciled !== null ? reconciled.completedAt : (child.latestRunCompletedAt ?? null)),
    },
    stop: panelStop(
      resolveOverviewSubagentStopTarget({
        subagent: matched ?? null,
        childThreadId: child.id,
        childShell: child,
        active: running,
      }),
    ),
    driver: matched?.driver ?? null,
  };
}
