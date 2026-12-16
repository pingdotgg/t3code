import {
  pendingPullRequestRelease,
  pullRequestWatchHoldsCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  isOrchestrationV2WorkActive,
  isCompactionCommandMessage,
  type OrchestrationV2ConversationMessage,
  parseGoalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type RunId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { threadPullRequestKeysEqual } from "../sourceControl/threadPullRequests.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import {
  currentLinkForWatchStamp,
  pullRequestSnapshotEndsWatch,
  monitorPullRequestStamps,
} from "./pullRequestWatch.ts";
import { latestStartedRun } from "./RestartBackgroundNote.ts";

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
export const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "id" | "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    if (
      task.origin !== "app_owned" ||
      !run ||
      (run.delegatedCompletion?.disposition ?? "open") !== "open"
    )
      return false;
    if (isOrchestrationV2WorkActive(task.status)) {
      return delivery !== "acknowledged" && delivery !== "delivered" && delivery !== "disposed";
    }
    const inFlight = run.delegatedCompletion?.delivery;
    // Finalizing this delivery reserves a new wake for terminal siblings still pending.
    return (
      task.status !== "idle" &&
      delivery === "pending" &&
      inFlight != null &&
      !inFlight.taskIds.includes(task.id)
    );
  });

type RunStart = { time: number; ordinal: number };

const compareStarts = (a: RunStart, b: RunStart) => a.time - b.time || a.ordinal - b.ordinal;

type GoalWaitInput = Pick<
  OrchestrationV2ConversationMessage,
  "role" | "text" | "attachments" | "creationSource" | "notification" | "delegatedCompletion"
>;

export function classifyGoalWaitInput(
  input: GoalWaitInput | undefined,
): NonNullable<OrchestrationV2Run["goalWaitInputKind"]> {
  if (input?.role === "user") {
    const command = parseGoalCommand(input);
    if (
      isCompactionCommandMessage(input) ||
      command?.type === "show" ||
      command?.type === "pause" ||
      command?.type === "resume"
    )
      return "control";
  }
  return input?.creationSource === "server" && (input.notification || input.delegatedCompletion)
    ? "wake"
    : "task";
}

function indexRunHistory(
  runs: ReadonlyArray<OrchestrationV2Run>,
  provider: OrchestrationV2Run["providerThreadId"],
) {
  const starts = runs
    .flatMap((run) => {
      if (
        run.providerThreadId !== provider ||
        !run.startedAt ||
        run.status === "rolled_back" ||
        run.status === "queued"
      )
        return [];
      return [
        { run, start: { time: DateTime.toEpochMillis(run.startedAt), ordinal: run.ordinal } },
      ];
    })
    .sort((a, b) => compareStarts(b.start, a.start));
  return {
    starts,
    positions: new Map(starts.map(({ run }, i) => [run.id, i])),
    byId: new Map(runs.map((run) => [run.id, run])),
  };
}

type RunHistory = ReturnType<typeof indexRunHistory>;

/** A monitor or a delegated completion can itself own more watches. Skip only controls. */
const taskBefore = Effect.fnUntraced(function* (
  before: OrchestrationV2Run,
  history: RunHistory,
  adopters: ReadonlySet<RunId>,
  store: Pick<ProjectionStore.ProjectionStoreV2Shape, "getMessagesById">,
) {
  if (!before.startedAt) return undefined;
  let until = DateTime.toEpochMillis(before.startedAt);
  const position = history.positions.get(before.id);
  if (position === undefined) return undefined;
  // Read only the recent inputs needed to get past a sequence of controls.
  const batchSize = 8;
  for (let offset = position + 1; offset < history.starts.length; offset += batchSize) {
    const batch = history.starts.slice(offset, offset + batchSize);
    const inputs = yield* store.getMessagesById(
      before.threadId,
      batch.map(({ run }) => run.userMessageId),
    );
    for (const { run, start } of batch) {
      const input = inputs.get(run.userMessageId);
      if (adopters.has(run.id) || classifyGoalWaitInput(input) !== "control")
        return { run, input, until };
      until = start.time;
    }
  }
  return undefined;
});

function watchStart(link: ThreadPullRequestLink, history: RunHistory): RunStart {
  const watch = link.watch!;
  const owner = watch.adoptedByRunId && history.byId.get(watch.adoptedByRunId);
  return owner && owner.startedAt
    ? { time: DateTime.toEpochMillis(owner.startedAt), ordinal: owner.ordinal }
    : {
        time: DateTime.toEpochMillis(DateTime.makeUnsafe(watch.startedAt)),
        ordinal: Number.MAX_SAFE_INTEGER,
      };
}

function continuationSource(run: OrchestrationV2Run) {
  return (
    run.restartContinuationOfRunId ??
    run.usageLimitContinuationOfRunId ??
    run.manualContinuationOfRunId
  );
}

/** Runs can start out of queue order. At delivery, find any newer task that took ownership
 * while the wake was queued. Inspecting, pausing, or resuming a goal keeps its task. */
const interveningTask = Effect.fnUntraced(function* (
  after: RunStart,
  before: OrchestrationV2Run,
  history: RunHistory,
  adopters: ReadonlySet<RunId>,
  store: Pick<ProjectionStore.ProjectionStoreV2Shape, "getMessagesById">,
) {
  const unknown = [];
  let latestKnown: OrchestrationV2Run | undefined;
  const position = history.positions.get(before.id);
  if (position === undefined) return undefined;
  for (let i = position + 1; i < history.starts.length; i++) {
    const { run, start } = history.starts[i]!;
    if (compareStarts(start, after) <= 0) break;
    if (adopters.has(run.id)) {
      latestKnown = run;
      break;
    }
    if (continuationSource(run)) continue;
    if (run.goalWaitInputKind === "task") {
      latestKnown = run;
      break;
    }
    if (run.goalWaitInputKind === undefined) unknown.push(run);
  }
  // Old runs lack the classification recorded at turn start.
  if (!unknown.length) return latestKnown;
  const inputs = yield* store.getMessagesById(
    before.threadId,
    unknown.map((run) => run.userMessageId),
  );
  return (
    unknown.find((run) => classifyGoalWaitInput(inputs.get(run.userMessageId)) === "task") ??
    latestKnown
  );
});

/** Return the current run if it owns a wait, including one inherited through a server wake. */
export const pullRequestWaitRunId = Effect.fn("PendingGoalWake.pullRequestWaitRunId")(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  thread: OrchestrationV2AppThread,
  awaited: NonNullable<OrchestrationV2AppThread["pullRequests"]>,
  store: Pick<ProjectionStore.ProjectionStoreV2Shape, "getRunMessage" | "getMessagesById">,
) {
  if (!awaited.length) return undefined;
  const adopters = new Set(
    awaited.flatMap(({ watch }) => (watch?.adoptedByRunId ? [watch.adoptedByRunId] : [])),
  );
  let index: RunHistory | undefined;
  const history = () => (index ??= indexRunHistory(runs, thread.activeProviderThreadId));
  let run = latestStartedRun(runs, thread.activeProviderThreadId);
  let ownerId: RunId | undefined;
  let before = Infinity;
  while (run?.startedAt) {
    // A resumed goal can start provider work and explicitly adopt its own watch.
    if (adopters.has(run.id)) return ownerId ?? run.id;
    let message = yield* store.getRunMessage(thread.id, run.id);
    if (classifyGoalWaitInput(message) === "control") {
      const prior = yield* taskBefore(run, history(), adopters, store);
      if (!prior?.run.startedAt) return undefined;
      run = prior.run;
      message = prior.input;
      before = Math.min(before, prior.until);
    }
    ownerId ??= run.id;
    const runId = run.id;
    const start = DateTime.toEpochMillis(run.startedAt!);
    const end = run.completedAt ? DateTime.toEpochMillis(run.completedAt) : Infinity;
    if (
      awaited.some((link) => {
        const watch = link.watch;
        if (!watch) return false;
        if (watch.adoptedByRunId !== undefined) return watch.adoptedByRunId === runId;
        const t = DateTime.toEpochMillis(DateTime.makeUnsafe(watch.startedAt));
        return start <= t && t <= end && t < before;
      })
    )
      return ownerId;
    const stamps = monitorPullRequestStamps(message?.notification?.source);
    const stamped = awaited.filter((link) =>
      stamps.some(
        (stamp) =>
          threadPullRequestKeysEqual(link, stamp) && link.watch?.startedAt === stamp.watchStartedAt,
      ),
    );
    if (stamped.length) {
      const newest = stamped
        .map((link) => watchStart(link, history()))
        .reduce((a, b) => (compareStarts(a, b) >= 0 ? a : b));
      if (!(yield* interveningTask(newest, run, history(), adopters, store))) return ownerId;
    }

    const notification = message?.notification;
    // An unattributed PR notice still interrupts the current task. Follow that task for
    // wait eligibility without recording it as the cause of the unrelated notice.
    const wakeParent =
      message?.creationSource === "server" && message.createdBy === "agent"
        ? stamps.length > 0
          ? (notification?.sourceRunId ??
            (yield* taskBefore(run, history(), adopters, store))?.run.id)
          : notification?.source.kind === "command" || notification?.source.kind === "subagent"
            ? notification.sourceRunId
            : undefined
        : undefined;
    const parentId =
      continuationSource(run) ?? message?.delegatedCompletion?.parentRunId ?? wakeParent;
    if (!parentId) return undefined;
    const sourceRun = history().byId.get(parentId);
    if (
      !sourceRun?.startedAt ||
      sourceRun.status === "rolled_back" ||
      sourceRun.providerThreadId !== run.providerThreadId
    )
      return undefined;
    const origin = {
      time: DateTime.toEpochMillis(sourceRun.startedAt),
      ordinal: sourceRun.ordinal,
    };
    if (compareStarts(origin, { time: start, ordinal: run.ordinal }) >= 0) return undefined;
    const parent = (yield* interveningTask(origin, run, history(), adopters, store)) ?? sourceRun;
    // A waiting parent can lack completedAt. Another run's watch must never
    // be attributed to it merely because the delivery arrived later.
    const position = history().positions.get(parent.id);
    if (position === undefined) return undefined;
    before = Math.min(start, history().starts[position - 1]?.start.time ?? Infinity);
    run = parent;
  }
  return undefined;
});

export const quietReleaseMessagePrefix = "message:pr-watch-release:";

export function quietReleaseWatch(
  thread: OrchestrationV2AppThread,
  message: OrchestrationV2ConversationMessage,
) {
  if (
    message.creationSource !== "server" ||
    message.createdBy !== "agent" ||
    !message.id.startsWith(quietReleaseMessagePrefix)
  )
    return undefined;
  const stamp = monitorPullRequestStamps(message.notification?.source)[0];
  if (!stamp) return undefined;
  const link = thread.pullRequests?.find(
    (l) => l.source !== "stack-dismissed" && threadPullRequestKeysEqual(l, stamp),
  );
  if (
    !link ||
    (stamp.watchEnded ? link.watch !== undefined : pullRequestWatchHoldsCompletion(link))
  )
    return undefined;
  if (
    !stamp.watchEnded &&
    pullRequestSnapshotEndsWatch(link.snapshot, stamp.watchStartedAt, stamp.openObservedAt)
  )
    return undefined;
  const watch = stamp.watchEnded ? link.endedWatch : link.watch;
  if (
    !watch ||
    watch.startedAt !== stamp.watchStartedAt ||
    (stamp.headSha !== null && watch.headSha !== stamp.headSha)
  )
    return undefined;
  return {
    ...link,
    watch: message.notification?.sourceRunId
      ? { ...watch, adoptedByRunId: message.notification.sourceRunId }
      : watch,
  };
}

/** Undelivered releases remain wake sources until delivery or a change of task or watch. */
export const hasPendingPullRequestWake = Effect.fn("PendingGoalWake.hasPendingPullRequestWake")(
  function* (
    records: Pick<OrchestrationV2ThreadProjection, "runs" | "thread">,
    store: ProjectionStore.ProjectionStoreV2Shape,
  ) {
    const { thread, runs } = records;
    if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
    const links = thread.pullRequests?.filter(
      (link) => link.source !== "stack-dismissed" && (link.watch || link.endedWatch),
    );
    if (!links?.length) return false;
    const awaited = links.flatMap((link) => {
      const pending = pendingPullRequestRelease(link);
      return pending
        ? [{ ...link, watch: pending }]
        : pullRequestWatchHoldsCompletion(link)
          ? [link]
          : [];
    });
    // A known wait settles it, so an unrelated queue read cannot hide it.
    if ((yield* pullRequestWaitRunId(runs, thread, awaited, store)) !== undefined) return true;
    const queued = runs.filter(
      (r) => r.status === "queued" && r.providerThreadId === thread.activeProviderThreadId,
    );
    if (!queued.length) return false;
    const known = awaited.length;
    const inputs = yield* store.getMessagesById(
      thread.id,
      queued.map((r) => r.userMessageId),
    );
    const messages = [...inputs.values()];
    for (const msg of messages) {
      if (msg.id.startsWith(quietReleaseMessagePrefix)) {
        const link = quietReleaseWatch(thread, msg);
        if (link) awaited.push(link);
        continue;
      }
      if (msg.creationSource !== "server" || msg.createdBy !== "agent") continue;
      const stamps = monitorPullRequestStamps(msg.notification?.source);
      for (const stamp of stamps) {
        const link = currentLinkForWatchStamp({ thread, messages }, stamp);
        const watch = link?.watch ?? link?.endedWatch;
        if (!link || !watch) continue;
        // A batch's top-level source can belong to a different PR.
        const owner =
          stamp.sourceRunId ?? (stamps.length === 1 ? msg.notification?.sourceRunId : undefined);
        awaited.push({ ...link, watch: owner ? { ...watch, adoptedByRunId: owner } : watch });
      }
    }
    if (awaited.length === known) return false;
    return (yield* pullRequestWaitRunId(runs, thread, awaited, store)) !== undefined;
  },
);

export interface QuietReleaseSiblings {
  readonly queued: ReadonlyArray<OrchestrationV2Run>;
  readonly deferred: ReadonlyArray<ThreadPullRequestLink>;
}

/** A release without PR news needs a turn only if this goal has no other wake to wait for. */
export const releasesGoalWait = Effect.fn("PendingGoalWake.releasesGoalWait")(function* (
  store: ProjectionStore.ProjectionStoreV2Shape,
  thread: OrchestrationV2AppThread,
  released: ThreadPullRequestLink,
) {
  if (!thread.activeProviderThreadId) return undefined;
  const { providerThreads } = yield* store.getThreadRecords(thread.id, ["providerThreads"], {
    providerThreadIds: [thread.activeProviderThreadId],
  });
  const goal = providerThreads[0]?.goal;
  if (goal?.status !== "active" && !(goal?.status === "paused" && goal.resumeOnWake))
    return undefined;
  const records = yield* store.getThreadRecords(thread.id, ["runs", "subagents"]);
  if (delegatedTaskWillWake(records)) return undefined;
  const awaits = (links: ReadonlyArray<ThreadPullRequestLink>) =>
    pullRequestWaitRunId(records.runs, thread, links, store);
  const owner = yield* awaits([released]);
  if (!owner) return undefined;
  const others =
    thread.pullRequests?.filter(
      (link) => !threadPullRequestKeysEqual(link, released) && link.source !== "stack-dismissed",
    ) ?? [];
  const live = others.filter(pullRequestWatchHoldsCompletion);
  const blocked = live.length > 0 && (yield* awaits(live)) !== undefined;
  const queued: OrchestrationV2Run[] = [];
  const deferred: ThreadPullRequestLink[] = [];
  if (!blocked && others.length > 0) {
    // Each PR keeps its own claim until a valid wake for this goal actually starts.
    for (const link of others) {
      const prior = pendingPullRequestRelease(link);
      if (prior && (yield* awaits([{ ...link, watch: prior }])) === owner) deferred.push(link);
    }
    const candidates = records.runs.filter(
      (run) =>
        run.status === "queued" &&
        run.providerThreadId === thread.activeProviderThreadId &&
        run.userMessageId.startsWith(quietReleaseMessagePrefix),
    );
    if (candidates.length) {
      const inputs = yield* store.getMessagesById(
        thread.id,
        candidates.map((run) => run.userMessageId),
      );
      for (const run of candidates) {
        const message = inputs.get(run.userMessageId);
        const prior = message && quietReleaseWatch(thread, message);
        if (
          prior &&
          !threadPullRequestKeysEqual(prior, released) &&
          (yield* awaits([prior])) === owner
        )
          queued.push(run);
      }
    }
  }
  return { owner, blocked, siblings: { queued, deferred } };
});
