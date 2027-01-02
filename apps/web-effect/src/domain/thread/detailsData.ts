import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import { delegatedChildIsWorking } from "@t3tools/client-runtime/state/models";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  canDetachThreadProviderSession,
  resolveLatestMergeBackRun,
} from "@t3tools/client-runtime/state/thread-workflows";
import { threadChangedRepositories } from "@t3tools/client-runtime/state/thread-repositories";
import { isPreferredRemoteSubagent } from "@t3tools/client-runtime/state/thread-subagents";
import {
  deriveThreadStructureRuntime,
  threadRuntimeHasInterruptibleRun,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  isParentThreadRelationship,
  orderWebThreadLineageRows,
  resolveMergeBackTargetThreadId,
  selectLatestSubagentsByChildThread,
  threadRelationshipRowStatus,
} from "@t3tools/client-runtime/state/thread-relationships";
import {
  pullRequestListLines,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  CheckpointScopeId,
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  canStopNativeSubagent,
  isOrchestrationV2WorkActive,
  OrchestrationV2TurnItemStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";

// What the details card reads from the open thread's projection: its linked pull requests and
// its lineage. apps/web reads the same from its thread shell and projection atoms.

export const LineageGroup = Schema.Literals(["related", "active", "previous", "sideChats"]);

/** What AgentElapsed reads: how long an agent ran, or has run so far. */
export const AgentTiming = Schema.Struct({
  status: OrchestrationV2TurnItemStatus,
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
});
export type AgentTiming = typeof AgentTiming.Type;

const WorkflowMember = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  childThreadId: Schema.NullOr(ThreadId),
  timing: AgentTiming,
});
export type WorkflowMember = typeof WorkflowMember.Type;

export const WorkflowPhase = Schema.Struct({
  index: Schema.Number,
  title: Schema.String,
  state: Schema.Literals(["pending", "running", "done"]),
  settledCount: Schema.Number,
  members: Schema.Array(WorkflowMember),
  /** apps/web ThreadLineageWorkflowRow `phaseElapsed`. */
  timing: AgentTiming,
});
export type WorkflowPhase = typeof WorkflowPhase.Type;

/** The subagent a row's Stop interrupts, from the parent that runs it. */
const SubagentStop = Schema.Struct({ threadId: ThreadId, subagentId: NodeId });

/** apps/web ThreadLineageWorkflowRow's group: the workflow a subagent row coordinates. */
const LineageWorkflow = Schema.Struct({
  label: Schema.String,
  /** Only a running Claude provider-native workflow can be stopped as a whole. */
  stop: Schema.NullOr(SubagentStop),
  phases: Schema.Array(WorkflowPhase),
  unphased: Schema.Array(WorkflowMember),
});

export const LineageRow = Schema.Struct({
  threadId: ThreadId,
  /** Null until a title lookup answers for a thread the projection does not name. */
  title: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.String),
  kind: Schema.Literals(["parent", "fork", "subagent", "transfer"]),
  group: LineageGroup,
  stop: Schema.NullOr(SubagentStop),
  workflow: Schema.NullOr(LineageWorkflow),
  /** A subagent row's agent, whose compact elapsed time shows in place of its status. */
  agent: Schema.NullOr(AgentTiming),
  /** A task delegated to a linked environment, whose thread lives there ("on <label>"). */
  remote: Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  /**
   * A finished subagent whose thread is missing from complete child shells: deleted, or archived
   * since they were read. The title lookup tells them apart; a deleted one leaves.
   */
  unconfirmed: Schema.optional(Schema.Boolean),
});
export type LineageRow = typeof LineageRow.Type;

/** What this client's shell of a remote task's environment knows: its threads, and if it is live. */
export interface RemoteShell {
  readonly live: boolean;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** Titles the environment gave for threads its shell lacks, by thread id. */
  readonly titles?: ReadonlyMap<string, string>;
}

export const ThreadRelations = Schema.Struct({
  projectId: ProjectId,
  /** The thread's current pull request link, then the rest of its visible links. */
  current: Schema.NullOr(ThreadPullRequestLink),
  others: Schema.Array(ThreadPullRequestLink),
  lineage: Schema.Array(LineageRow),
  runningCount: Schema.Number,
  issues: Schema.Array(ThreadIssueLink),
  /**
   * Pull request keys another thread on this thread's shared checkout linked, which its branch
   * pull request leaves to that thread (client-runtime isBranchPullRequestLinkedElsewhere).
   */
  linkedElsewhere: Schema.optional(Schema.Array(Schema.String)),
});
export type ThreadRelations = typeof ThreadRelations.Type;

/** The pull request keys other threads in this thread's project checkout linked, as above. */
export function pullRequestKeysLinkedElsewhere(
  thread: Parameters<typeof threadPullRequestsOf>[0] &
    Pick<OrchestrationV2ThreadShell, "id" | "projectId" | "worktreePath">,
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<string> {
  if (thread.worktreePath !== null) return [];
  const own = new Set(threadPullRequestsOf(thread).map(threadPullRequestKeyOf));
  const keys = new Set<string>();
  for (const other of shells) {
    if (other.id === thread.id || other.projectId !== thread.projectId) continue;
    for (const link of threadPullRequestsOf(other)) {
      if (link.source === "stack" || link.source === "stack-dismissed") continue;
      const key = threadPullRequestKeyOf(link);
      if (!own.has(key)) keys.add(key);
    }
  }
  return [...keys];
}

/** apps/web ThreadRelationshipsControl's stop rule for a subagent row. */
const ACTIVE_AGENT = new Set(["pending", "running", "waiting"]);
function stopOf(agent: OrchestrationV2Subagent | undefined) {
  if (agent === undefined || agent.startedAt === null || !ACTIVE_AGENT.has(agent.status)) {
    return null;
  }
  const stoppable = agent.origin === "app_owned" || canStopNativeSubagent(agent);
  return stoppable ? { threadId: agent.threadId, subagentId: agent.id } : null;
}

const timingOf = (
  agent: Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt">,
): AgentTiming => ({
  status: agent.status,
  startedAt: agent.startedAt,
  completedAt: agent.completedAt,
});

const workflowMember = (member: RuntimeSubagent): WorkflowMember => ({
  id: member.id,
  title: member.title,
  status: member.status,
  childThreadId: member.childThreadId === null ? null : ThreadId.make(member.childThreadId),
  timing: timingOf(member),
});

/** apps/web ThreadLineageWorkflowRow `phaseElapsed`: from its first start to its last finish. */
export function phaseTiming(
  members: ReadonlyArray<RuntimeSubagent>,
  running: boolean,
): AgentTiming {
  const instants = (key: "startedAt" | "completedAt") =>
    members
      .map((member) => member[key])
      .filter((value) => value !== null)
      .sort();
  const startedAt = instants("startedAt")[0] ?? null;
  const completedAt = running ? null : (instants("completedAt").at(-1) ?? null);
  return {
    status: running ? "running" : "completed",
    startedAt: running || completedAt !== null ? startedAt : null,
    completedAt,
  };
}

const isTurnItemStatus = Schema.is(OrchestrationV2TurnItemStatus);

/**
 * apps/web ThreadRelationshipsControl `currentSubagent`: a finished agent whose thread runs again
 * times that run, from the child thread's shell.
 */
function currentTiming(agent: RuntimeSubagent, child: OrchestrationV2ThreadShell | undefined) {
  const timing = timingOf(agent);
  if (child === undefined || isOrchestrationV2WorkActive(agent.status)) return timing;
  const liveStatus = child.activityRunStatus ?? (child.status === "queued" ? "queued" : null);
  const newerRun =
    child.latestRunRequestedAt &&
    DateTime.toEpochMillis(child.latestRunRequestedAt) >
      Date.parse(agent.completedAt ?? agent.startedAt ?? agent.updatedAt);
  if (!liveStatus && !newerRun) return timing;
  const status = liveStatus ?? child.status;
  const startedAt = liveStatus ? child.activityRunStartedAt : child.latestRunStartedAt;
  const completedAt = liveStatus ? null : child.latestRunCompletedAt;
  const mapped =
    status === "preparing" || status === "starting" || status === "queued"
      ? "pending"
      : status === "rolled_back"
        ? "interrupted"
        : status;
  return {
    status: isTurnItemStatus(mapped) ? mapped : timing.status,
    startedAt: startedAt ? DateTime.formatIso(startedAt) : null,
    completedAt: completedAt ? DateTime.formatIso(completedAt) : null,
  };
}

/** apps/web ThreadRelationshipsControl `isFinishedAgentStatus`. */
const isFinishedAgentStatus = (status: string | null) =>
  ["completed", "failed", "error", "cancelled", "interrupted", "idle"].includes(status ?? "");

type ShellLineage = Pick<OrchestrationV2ThreadShell, "forkedFrom" | "lineage">;
const parentOf = (thread: ShellLineage) =>
  thread.forkedFrom?.type === "run" ? thread.forkedFrom.threadId : thread.lineage.parentThreadId;

/**
 * apps/web selectThreadRelationshipShells: the shells the graph reads besides the projection,
 * the ones it names and every child whose parent is this thread (idle subagents among them).
 */
function relationshipShells(
  projection: OrchestrationV2ThreadProjection,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const threadId = projection.thread.id;
  const named = new Set<string>([threadId]);
  const parent = parentOf(projection.thread);
  if (parent !== null) named.add(parent);
  for (const subagent of projection.subagents) {
    if (subagent.childThreadId !== null) named.add(subagent.childThreadId);
    for (const agent of subagent.workflow?.agents ?? []) {
      if (agent.childThreadId !== undefined) named.add(agent.childThreadId);
    }
  }
  for (const transfer of projection.contextTransfers) {
    named.add(transfer.sourceThreadId);
    named.add(transfer.targetThreadId);
  }
  return threads.filter((thread) => named.has(thread.id) || parentOf(thread) === threadId);
}

/**
 * `hidden`: the threads the environment's tag filter hides (see `hiddenThreadIds`), null while
 * off. `excludedChildIds`: finished subagent children missing from `shells` that may be gone.
 */
export function deriveThreadRelations(
  projection: OrchestrationV2ThreadProjection,
  shells: ReadonlyArray<OrchestrationV2ThreadShell> = [],
  remoteShells: ReadonlyMap<string, RemoteShell> = new Map(),
  hidden: ReadonlySet<string> | null = null,
  excludedChildIds: ReadonlySet<ThreadId> | null = null,
): ThreadRelations {
  const links = projection.thread.pullRequests ?? [];
  const current = resolveThreadCurrentPullRequestLink(links);
  const others =
    current === null
      ? []
      : Function.pipe(
          visibleThreadPullRequests(links),
          resolveThreadPullRequestChains,
          pullRequestListLines,
        )
          .map((line) => line.link)
          .filter((link) => threadPullRequestKeyOf(link) !== threadPullRequestKeyOf(current));

  const threadId = projection.thread.id;
  const threads = relationshipShells(projection, shells);
  const graph = deriveThreadRelationshipGraph({ threads, projection });
  const shellTitles = new Map(threads.map((thread) => [thread.id, thread.title]));
  const subagentTitles = new Map(
    projection.subagents.flatMap((agent) =>
      agent.childThreadId !== null && agent.title ? [[agent.childThreadId, agent.title]] : [],
    ),
  );
  const subagentsByChild = selectLatestSubagentsByChildThread(projection.subagents);
  const workflowGroups = new Map(
    deriveWorkflowGroups(projectedSubagentsToRuntime(projection.subagents)).map((group) => [
      group.workflow.id,
      group,
    ]),
  );
  const ordered = orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, threadId),
    currentThreadId: threadId,
    mergeTargetThreadId: resolveMergeBackTargetThreadId(projection),
  });
  // apps/web: the graph rebuilds missing parents from lineage, so its rows are filtered. While
  // hiding, an unloaded parent, fork or transfer may be hidden; unloaded subagent children
  // follow this visible thread, so they stay.
  const rows =
    hidden === null
      ? ordered
      : ordered.filter(
          (row) =>
            !hidden.has(row.threadId) &&
            !(
              graph.nodes.get(row.threadId)?.missing === true &&
              (row.edge.kind !== "subagent" || isParentThreadRelationship(row.edge, threadId))
            ),
        );
  const lineage = rows.map((row): LineageRow => {
    const isParent = isParentThreadRelationship(row.edge, threadId);
    const agent =
      row.edge.kind === "subagent" && !isParent ? subagentsByChild.get(row.threadId) : undefined;
    const group = agent === undefined ? undefined : workflowGroups.get(agent.id);
    const status = group?.workflow.status ?? threadRelationshipRowStatus(graph, row);
    const runtime = agent === undefined ? undefined : projectedSubagentsToRuntime([agent])[0];
    const child = threads.find((thread) => thread.id === row.threadId);
    const title = subagentTitles.get(row.threadId) ?? shellTitles.get(row.threadId) ?? null;
    const unconfirmed =
      excludedChildIds?.has(row.threadId) === true &&
      row.edge.kind === "subagent" &&
      !isParent &&
      isFinishedAgentStatus(row.edge.status) &&
      graph.nodes.get(row.threadId)?.missing === true;
    return {
      ...(unconfirmed ? { unconfirmed } : {}),
      threadId: row.threadId,
      title:
        group?.workflow.workflowName ??
        (title === null
          ? null
          : row.edge.kind === "subagent"
            ? formatSubagentDisplayTitle(title)
            : title),
      status,
      kind: isParent ? "parent" : row.edge.kind,
      group:
        !isParent && graph.nodes.get(row.threadId)?.thread?.lineage.sideChat === true
          ? "sideChats"
          : row.edge.kind !== "subagent" || isParent
            ? "related"
            : isFinishedAgentStatus(group?.workflow.status ?? row.edge.status)
              ? "previous"
              : "active",
      stop: group === undefined ? stopOf(agent) : null,
      agent:
        runtime === undefined
          ? null
          : group === undefined
            ? currentTiming(runtime, child)
            : timingOf(runtime),
      remote: null,
      workflow:
        group === undefined || agent === undefined
          ? null
          : {
              label: group.workflow.workflowName ?? group.workflow.title,
              stop:
                group.workflow.status === "running" &&
                agent.origin === "provider_native" &&
                agent.driver === "claudeAgent"
                  ? { threadId: agent.threadId, subagentId: agent.id }
                  : null,
              phases: group.phases
                .filter((phase) => phase.members.length > 0)
                .map((phase) => ({
                  index: phase.index,
                  title: phase.title,
                  state: phase.state,
                  settledCount: phase.settledCount,
                  members: phase.members.map(workflowMember),
                  timing: phaseTiming(phase.members, phase.state === "running"),
                })),
              unphased: group.unphasedMembers.map(workflowMember),
            },
    };
  });
  const remote = remoteLineage(projection, remoteShells);
  const runningCount =
    projection.subagents.filter(
      (agent) =>
        agent.childThreadId === null &&
        agent.remoteChild === undefined &&
        agent.status === "running",
    ).length +
    lineage.filter((row) => row.group === "active" && row.status === "running").length +
    remote.filter((row) => row.group === "active" && row.status === "running").length;
  return {
    projectId: projection.thread.projectId,
    current,
    others,
    // apps/web: each group lists its remote tasks after its own children.
    lineage: [...lineage, ...remote],
    runningCount,
    issues: projection.thread.issues ?? [],
    linkedElsewhere: pullRequestKeysLinkedElsewhere(projection.thread, shells),
  };
}

/**
 * apps/web RemoteSubagentRow: tasks delegated to linked environments, which have no thread here.
 * A follow-up reopens a finished task when its thread there, on a live shell, is at work again.
 */
/**
 * apps/web useReopenedRemoteTasks: a follow-up reopens a finished remote task when its thread
 * there, on a live shell, is at work again. Only a child's newest task counts.
 */
export function reopenedRemoteTasks(
  projection: Pick<OrchestrationV2ThreadProjection, "subagents">,
  remoteShells: ReadonlyMap<string, RemoteShell>,
): ReadonlySet<NodeId> {
  const seen = new Set<string>();
  const reopened = new Set<NodeId>();
  for (const task of projection.subagents.toReversed()) {
    const child = task.remoteChild;
    if (child === undefined) continue;
    const key = `${child.environmentId}:${child.threadId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const shell = remoteShells
      .get(child.environmentId)
      ?.threads.find((thread) => thread.id === child.threadId);
    if (
      task.completedAt !== null &&
      remoteShells.get(child.environmentId)?.live === true &&
      shell !== undefined &&
      delegatedChildIsWorking(shell)
    ) {
      reopened.add(task.id);
    }
  }
  return reopened;
}

function remoteLineage(
  projection: OrchestrationV2ThreadProjection,
  remoteShells: ReadonlyMap<string, RemoteShell>,
) {
  const reopened = reopenedRemoteTasks(projection, remoteShells);
  const childOf = (child: { readonly environmentId: string; readonly threadId: string }) =>
    remoteShells.get(child.environmentId)?.threads.find((thread) => thread.id === child.threadId);
  // Each follow-up sent to a linked thread is its own task; the thread gets one row, like local ones.
  const byChild = new Map<string, OrchestrationV2Subagent>();
  for (const task of projection.subagents) {
    const child = task.remoteChild;
    if (child === undefined) continue;
    // A reopened task runs again; its recorded times belong to the earlier run.
    const candidate = reopened.has(task.id)
      ? { ...task, status: "running" as const, startedAt: null }
      : task;
    const key = `${child.environmentId}:${child.threadId}`;
    const current = byChild.get(key);
    if (current === undefined || isPreferredRemoteSubagent(candidate, current)) {
      byChild.set(key, candidate);
    }
  }
  return [...byChild.values()].flatMap((chosen) => {
    const child = chosen.remoteChild;
    if (child === undefined) return [];
    const again = reopened.has(chosen.id);
    const task = projection.subagents.find((entry) => entry.id === chosen.id) ?? chosen;
    const runtime = projectedSubagentsToRuntime([task])[0];
    const timing = runtime === undefined ? null : timingOf(runtime);
    const status = again ? "running" : task.status;
    const title =
      childOf(child)?.title ??
      remoteShells.get(child.environmentId)?.titles?.get(child.threadId) ??
      task.title ??
      null;
    const lineage: LineageRow = {
      threadId: child.threadId,
      title: title === null ? null : formatSubagentDisplayTitle(title),
      status,
      kind: "subagent",
      group: isFinishedAgentStatus(status) ? "previous" : "active",
      stop: null,
      workflow: null,
      // A reopened task runs again; its recorded times belong to the earlier run.
      agent:
        timing === null
          ? null
          : again
            ? { status: "running", startedAt: null, completedAt: null }
            : timing,
      remote: { environmentId: child.environmentId, label: child.label },
    };
    return [lineage];
  });
}

/**
 * The lineage with looked-up titles (`""`: the lookup answered without the thread, so it is
 * gone). As apps/web ThreadRelationshipsPanel, a row proven gone leaves, and a transfer-only row
 * waits while its lookup is `pending`, as transfers outlive their endpoints; a lookup that failed
 * left no answer, so it hides nothing.
 */
export const lineageWithTitles = (
  relations: ThreadRelations,
  titles: ReadonlyMap<string, string>,
  pending: boolean,
): ThreadRelations =>
  relations.lineage.every((row) => row.title !== null && row.unconfirmed !== true)
    ? relations
    : {
        ...relations,
        lineage: relations.lineage.flatMap((row) => {
          if (row.unconfirmed === true) {
            const found = titles.get(row.threadId);
            if (found === "") return [];
            return [{ ...row, title: row.title ?? found ?? null }];
          }
          if (row.title !== null || row.remote !== null) return [row];
          const found = titles.get(row.threadId);
          if (row.kind === "subagent") return [{ ...row, title: found || null }];
          if (found === undefined) return pending && row.kind === "transfer" ? [] : [row];
          return found === "" ? [] : [{ ...row, title: found }];
        }),
      };

/** Rows whose titles the projection lacks, for one `getThreadTitles` lookup; remote ones aside. */
export const untitledLineage = (relations: ThreadRelations) =>
  relations.lineage.flatMap((row) =>
    (row.title === null && row.remote === null) || row.unconfirmed === true ? [row.threadId] : [],
  );

export const ContextWindow = Schema.Struct({
  usedTokens: Schema.Number,
  maxTokens: Schema.NullOr(Schema.Number),
  usedPercentage: Schema.NullOr(Schema.Number),
  autoCompactThreshold: Schema.NullOr(Schema.Number),
  inputTokens: Schema.NullOr(Schema.Number),
  cachedInputTokens: Schema.NullOr(Schema.Number),
  outputTokens: Schema.NullOr(Schema.Number),
});
export type ContextWindow = typeof ContextWindow.Type;

/** client-runtime `ThreadRepositoryScope`: a tracked repository the thread changed. */
export const ThreadRepository = Schema.Struct({
  scopeId: CheckpointScopeId,
  repositoryPath: Schema.String,
  name: Schema.String,
  cwd: Schema.String,
});
export type ThreadRepository = typeof ThreadRepository.Type;

/**
 * What the details card reads from the thread's runs, sessions and checkpoints besides its
 * relations: the usage inputs, the fork's merge back, the session to disconnect and the
 * repositories it changed.
 */
export const ThreadFacts = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  context: Schema.NullOr(ContextWindow),
  /** A fork's parent; `runId` is null until a run in the fork completes. */
  mergeBack: Schema.NullOr(
    Schema.Struct({ targetThreadId: ThreadId, runId: Schema.NullOr(RunId) }),
  ),
  canDetach: Schema.Boolean,
  /** apps/web deriveCanInterruptRunningThread: a turn runs, so the thread can't change worktree. */
  canInterrupt: Schema.Boolean,
  repositories: Schema.Array(ThreadRepository),
});
export type ThreadFacts = typeof ThreadFacts.Type;

const canInterrupt = (runtime: ReturnType<typeof deriveThreadStructureRuntime>) =>
  runtime !== null &&
  (runtime.status === "running" ||
    runtime.status === "waiting" ||
    threadRuntimeHasInterruptibleRun(runtime));

export function deriveThreadFacts(projection: OrchestrationV2ThreadProjection): ThreadFacts {
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const context = deriveLatestContextWindowSnapshot(
    projection.visibleTurnItems as never,
    latestProviderTurnTokenUsage(projection.providerTurns, projection as never, providerThread),
    providerThread,
  );
  const target = resolveMergeBackTargetThreadId(projection);
  return {
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    context:
      context === null
        ? null
        : {
            usedTokens: context.usedTokens,
            maxTokens: context.maxTokens ?? null,
            usedPercentage: context.usedPercentage,
            autoCompactThreshold: context.autoCompactThreshold ?? null,
            inputTokens: context.inputTokens ?? null,
            cachedInputTokens: context.cachedInputTokens ?? null,
            outputTokens: context.outputTokens ?? null,
          },
    mergeBack:
      target === null
        ? null
        : { targetThreadId: target, runId: resolveLatestMergeBackRun(projection)?.id ?? null },
    canDetach: canDetachThreadProviderSession(projection),
    canInterrupt: canInterrupt(deriveThreadStructureRuntime(projection)),
    repositories: threadChangedRepositories(projection).map((scope) => ({
      scopeId: scope.scopeId,
      repositoryPath: scope.repositoryPath,
      name: scope.name,
      cwd: scope.cwd,
    })),
  };
}

/** Facts are derived again on every projection tick, so readers compare them by value. */
export const sameThreadFacts = (a: ThreadFacts, b: ThreadFacts) =>
  JSON.stringify(a) === JSON.stringify(b);

/** What the card asks the thread's environment to do from its lineage section. */
export type LineageAction =
  | {
      readonly _tag: "mergeBack";
      readonly threadId: ThreadId;
      readonly targetThreadId: ThreadId;
      readonly runId: RunId;
    }
  | { readonly _tag: "stopSession"; readonly threadId: ThreadId }
  | {
      readonly _tag: "stopSubagent";
      readonly threadId: ThreadId;
      /** Null for an app-owned child known only from its thread: that thread's turn stops. */
      readonly subagentId: NodeId | null;
    }
  | { readonly _tag: "stopWorkflow"; readonly threadId: ThreadId; readonly subagentId: NodeId };

const DETAILS_ACTION_FAILURES = {
  mergeBack: "Could not merge back",
  stopSession: "Could not disconnect agent session",
  stopSubagent: "Could not stop subagent",
  stopWorkflow: "Could not stop workflow",
  listRefs: "Could not load refs.",
  openInEditor: "Open in editor failed",
  taskFolder: "Could not read the task folder",
  listFolders: "Could not list folders",
  addTaskFolderRepository: "Could not add the repository",
  moveThread: "Could not move the thread",
} as const;

/** A details card request the server refused; the card words it per action. */
export class DetailsActionError extends Schema.TaggedError<DetailsActionError>()(
  "DetailsActionError",
  {
    action: Schema.Literals([
      "mergeBack",
      "stopSession",
      "stopSubagent",
      "stopWorkflow",
      "listRefs",
      "openInEditor",
      "taskFolder",
      "listFolders",
      "addTaskFolderRepository",
      "moveThread",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return DETAILS_ACTION_FAILURES[this.action];
  }
}

/** What the server said when it refused a details card request, as apps/web's toasts show it. */
export const detailsActionCause = (error: DetailsActionError): string => {
  const cause = error.cause;
  return typeof cause === "object" &&
    cause !== null &&
    "message" in cause &&
    typeof cause.message === "string"
    ? cause.message
    : String(cause);
};
