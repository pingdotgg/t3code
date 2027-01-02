import {
  type OrchestrationV2Actor,
  type OrchestrationV2AppThread,
  type OrchestrationV2CreationSource,
  type OrchestrationV2Run,
  sideChatContextThreadId,
  type ThreadGroup,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadIssueKeysEqual } from "@t3tools/contracts/issue";
import {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";

type ThreadRecord = OrchestrationV2ThreadProjection["thread"];

/** apps/server thread.snooze: re-snoozing acknowledges the latest wake even at the same time. */
export const snoozedThreadRecord = (
  thread: ThreadRecord,
  snoozedUntil: DateTime.Utc | null,
  now: DateTime.Utc,
): ThreadRecord => ({
  ...thread,
  snoozedUntil,
  limitRecovery: thread.limitRecovery ? { ...thread.limitRecovery, snooze: false } : null,
  snoozedAt: now,
  updatedAt: now,
});

/** apps/server thread.unsnooze: a thread already awake keeps its last wake and its time. */
export const unsnoozedThreadRecord = (thread: ThreadRecord, now: DateTime.Utc): ThreadRecord => {
  const alreadyAwake = thread.snoozedUntil == null;
  return {
    ...thread,
    snoozedUntil: null,
    snoozedAt: null,
    lastSnoozeWakeAt: alreadyAwake ? thread.lastSnoozeWakeAt : now,
    updatedAt: alreadyAwake ? thread.updatedAt : now,
  };
};

/** apps/server thread.settle: settling again keeps the first settle time. */
export const settledThreadRecord = (
  thread: ThreadRecord,
  settledAt: DateTime.Utc | undefined,
  now: DateTime.Utc,
): ThreadRecord => {
  const wasPinned = thread.pinnedAt != null;
  const alreadySettled =
    thread.settledOverride === "settled" && thread.settledAt !== null && !wasPinned;
  return {
    ...thread,
    settledOverride: "settled",
    settledAt: alreadySettled ? thread.settledAt : (settledAt ?? now),
    lastResultAt: null,
    // Settled threads refuse recovery, so an armed resume would stay hidden until un-settled.
    limitRecovery: thread.limitRecovery
      ? { ...thread.limitRecovery, autoResume: false, snooze: false }
      : thread.limitRecovery,
    pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
    // A settled group origin keeps anchoring its group by its reopen time, unless a later
    // drag placed it instead: then the reopen time would lift the group above that drop.
    unsettledAt: thread.activeOrderKey == null ? (thread.unsettledAt ?? null) : null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    activeOrderAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    updatedAt:
      alreadySettled && thread.snoozedUntil == null && thread.snoozedAt == null
        ? thread.updatedAt
        : now,
  };
};

/**
 * apps/server thread.unsettle: `restoredUnsettledAt` puts back the reopen anchor an undo restores
 * (undefined: reopened now).
 */
export const unsettledThreadRecord = (
  thread: ThreadRecord,
  restoredUnsettledAt: DateTime.Utc | null | undefined,
  now: DateTime.Utc,
): ThreadRecord => {
  const alreadyPinnedActive = thread.settledOverride === "active";
  return {
    ...thread,
    settledOverride: "active",
    settledAt: null,
    unsettledAt: alreadyPinnedActive
      ? (thread.unsettledAt ?? null)
      : restoredUnsettledAt === undefined
        ? now
        : restoredUnsettledAt,
    updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
  };
};

/** A pull request link with `watch`, or with the watch it had kept as ended when there is none. */
export function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

/** apps/server thread.archive: an archived thread ends its guest link and its PR watches. */
export const archivedThreadRecord = (thread: ThreadRecord, now: DateTime.Utc): ThreadRecord => ({
  ...thread,
  archivedAt: now,
  titleRegeneration: null,
  guestShare: null,
  pullRequests: thread.pullRequests?.map((link) => withPullRequestWatch(link, undefined)),
  updatedAt: now,
});

/** How long past its reset a usage-limited thread may still resume on its own. */
export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

/** apps/server thread.unarchive. */
export const unarchivedThreadRecord = (thread: ThreadRecord, now: DateTime.Utc): ThreadRecord => {
  const recovery = thread.limitRecovery;
  // Reopening a thread long after its resume was due must not start the agent. A snooze
  // that outlasts the reset delays the resume until it ends.
  const stale =
    recovery?.autoResume === true &&
    DateTime.toEpochMillis(now) -
      Math.max(
        Date.parse(recovery.resetAt),
        thread.snoozedUntil == null ? 0 : DateTime.toEpochMillis(thread.snoozedUntil),
      ) >
      MAX_OVERDUE_ARM_MS;
  return {
    ...thread,
    archivedAt: null,
    ...(stale ? { limitRecovery: { ...recovery, autoResume: false } } : {}),
    updatedAt: now,
  };
};

/** apps/server thread.issue.link and unlink: a link is added once and removed if there. */
export const issueLinkedThreadRecord = (
  thread: ThreadRecord,
  command: Extract<OrchestrationV2Command, { type: "thread.issue.link" | "thread.issue.unlink" }>,
  now: DateTime.Utc,
): ThreadRecord => {
  const links = thread.issues ?? [];
  const existing = links.find((link) => threadIssueKeysEqual(link, command));
  if (command.type === "thread.issue.unlink") {
    if (!existing) return thread;
    return {
      ...thread,
      issues: links.filter((link) => !threadIssueKeysEqual(link, command)),
      updatedAt: now,
    };
  }
  if (existing) return thread;
  return {
    ...thread,
    issues: [
      ...links,
      {
        tracker: command.tracker,
        host: command.host.trim().toLowerCase(),
        scope: command.scope.trim(),
        key: command.key.trim(),
        projectId: command.projectId,
        url: command.url,
        displayKey: command.displayKey,
        title: command.title,
        source: command.source,
        linkedAt: DateTime.formatIso(now),
      },
    ],
    updatedAt: now,
  };
};

/** apps/server thread.delete `onlyIfUnused`: a thread a message or run reached is kept. */
export const keptByOnlyIfUnused = (usage: { readonly runs: number; readonly messages: number }) =>
  usage.runs > 0 || usage.messages > 0;

/**
 * apps/server thread.delete's cascade: the thread's side chats, then every live thread nested under
 * it or them, by lineage, ancestors before descendants. The thread itself is left out.
 */
export const deletionCascadeIds = <Id extends string>(
  threadId: Id,
  sideChatIds: ReadonlyArray<Id>,
  nested: ReadonlyArray<{ readonly threadId: Id; readonly parentThreadId: Id | null }>,
): ReadonlyArray<Id> => {
  const visited = new Set<Id>([threadId, ...sideChatIds]);
  const queue: Array<Id> = [threadId, ...sideChatIds];
  for (let index = 0; index < queue.length; index += 1) {
    for (const child of nested) {
      if (child.parentThreadId !== queue[index] || visited.has(child.threadId)) continue;
      visited.add(child.threadId);
      queue.push(child.threadId);
    }
  }
  return queue.slice(1);
};

/** apps/server ThreadForkService: the forked thread's record, from its source's. */
export const forkedThreadRecord = (input: {
  readonly source: OrchestrationV2AppThread;
  readonly sourceRunId: RunId | null;
  readonly targetThreadId: ThreadId;
  readonly title?: string | undefined;
  readonly sideChat?: boolean | undefined;
  readonly group?: ThreadGroup | undefined;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly createdAt: DateTime.Utc;
}): OrchestrationV2AppThread => {
  // The remote parent delegated the source thread, and an agent launched it, not its forks.
  // Nor is a fork a step of the run its source was one of, or part of its move.
  const {
    delegatedFrom: _delegatedFrom,
    launchedFrom: _launchedFrom,
    workflowRun: _workflowRun,
    handoff: _handoff,
    movedFrom: _movedFrom,
    settleOnMerge: _settleOnMerge,
    movedSubagentBranches: _movedSubagentBranches,
    // The source's rewind is not the fork's to wait on.
    rollbackRequestId: _rollbackRequestId,
    // A side chat or a hidden fork joins no group, and no fork does while Thread groups is off.
    group: _group,
    // The threads a captain runs stay with it, and a fork starts by talking normally.
    captain,
    takenOver: _takenOver,
    linkedThreads: _linkedThreads,
    ...inherited
  } = input.source;
  const contextThreadId = input.sideChat ? null : sideChatContextThreadId(input.source.lineage);
  return {
    ...inherited,
    ...(input.group === undefined ? {} : { group: input.group }),
    ...(captain ? { captainEndedAt: DateTime.formatIso(input.createdAt) } : {}),
    // PR context follows the conversation; watches and review ownership stay with the source.
    pullRequests: input.source.pullRequests?.map(
      ({ watch: _watch, endedWatch: _endedWatch, reviewTarget: _reviewTarget, ...link }) => link,
    ),
    createdBy: input.createdBy,
    creationSource: input.creationSource,
    id: input.targetThreadId,
    title: input.title ?? `${input.source.title} fork`,
    // The source's title job and rename stay with the source thread. An agent's title is a
    // chosen name; the one a client sends is a stand-in ("X fork") the first message replaces.
    titleRegeneration: null,
    lastTitleRegeneration: null,
    titleRenamed: input.createdBy === "agent" && input.title !== undefined,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: input.source.id,
      relationshipToParent: "fork",
      rootThreadId: input.source.lineage.rootThreadId,
      ...(contextThreadId === null ? {} : { sideChatContextThreadId: contextThreadId }),
      ...(input.sideChat ? { sideChat: true } : {}),
    },
    forkedFrom:
      input.sourceRunId === null
        ? null
        : { type: "run", threadId: input.source.id, runId: input.sourceRunId },
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastSnoozeWakeAt: null,
    limitRecovery: null,
    rollbackFailure: null,
    rollbackUnrestored: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    activeOrderAt: null,
    autoSettleDisabledAt: null,
    // A guest link belongs to the thread it was made for.
    guestShare: null,
    lastResultAt: null,
    lastVisitedAt: null,
    // A fork is a new thread; it does not inherit how often the source was opened.
    opens: null,
    deletedAt: null,
  };
};

/** apps/server: the newest completed run with a checkpoint, which a fork starts from. */
function latestStableRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): OrchestrationV2Run | null {
  return (
    projection.runs
      .filter((run) => run.status === "completed" && run.checkpointId !== null)
      .sort((left, right) => right.ordinal - left.ordinal)[0] ?? null
  );
}

/** apps/server: the run a fork or merge-back source point names, if any. */
export function runForSourcePoint(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "checkpoints">,
  sourcePoint: Extract<
    OrchestrationV2Command,
    { readonly type: "thread.fork" | "thread.merge_back" }
  >["sourcePoint"],
): OrchestrationV2Run | null {
  switch (sourcePoint.type) {
    case "latest_stable":
      return latestStableRun(projection);
    case "run":
      return projection.runs.find((run) => run.id === sourcePoint.runId) ?? null;
    case "checkpoint": {
      const checkpoint = projection.checkpoints.find(
        (candidate) => candidate.id === sourcePoint.checkpointId,
      );
      return checkpoint?.runId === null || checkpoint === undefined
        ? null
        : (projection.runs.find((run) => run.id === checkpoint.runId) ?? null);
    }
  }
}
