import { pullRequestWatchHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  isOrchestrationV2WorkActive,
  isCompactionCommandMessage,
  type OrchestrationV2ConversationMessage,
  parseGoalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type RunId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { threadPullRequestKeysEqual } from "../sourceControl/threadPullRequests.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import { monitorPullRequestStamps, type MonitorPullRequestStamp } from "./pullRequestWatch.ts";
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

function earlierStarts(
  before: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  after?: RunStart,
) {
  if (!before.startedAt) return [];
  const end = { time: DateTime.toEpochMillis(before.startedAt), ordinal: before.ordinal };
  return runs
    .flatMap((run) => {
      if (
        run.providerThreadId !== before.providerThreadId ||
        !run.startedAt ||
        run.status === "rolled_back" ||
        run.status === "queued"
      )
        return [];
      const start = { time: DateTime.toEpochMillis(run.startedAt), ordinal: run.ordinal };
      return compareStarts(start, end) < 0 && (!after || compareStarts(start, after) > 0)
        ? [{ run, start }]
        : [];
    })
    .sort((a, b) => compareStarts(b.start, a.start));
}

/** A monitor or a delegated completion can itself own more watches. Skip only controls. */
const taskBefore = Effect.fnUntraced(function* (
  before: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  adopters: ReadonlySet<RunId>,
  store: Pick<ProjectionStore.ProjectionStoreV2Shape, "getMessagesById">,
) {
  if (!before.startedAt) return undefined;
  let until = DateTime.toEpochMillis(before.startedAt);
  const earlier = earlierStarts(before, runs);
  // Read only the recent inputs needed to get past a sequence of controls.
  const batchSize = 8;
  for (let offset = 0; offset < earlier.length; offset += batchSize) {
    const batch = earlier.slice(offset, offset + batchSize);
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

/** Older wakes have no source run. A matching registration can still identify the previous run. */
const legacyMonitorParent = Effect.fnUntraced(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
  thread: OrchestrationV2AppThread,
  stamps: ReadonlyArray<MonitorPullRequestStamp>,
  store: Pick<ProjectionStore.ProjectionStoreV2Shape, "getMessagesById">,
) {
  const adopters = new Set<RunId>();
  for (const stamp of stamps) {
    const link = thread.pullRequests?.find((candidate) =>
      threadPullRequestKeysEqual(candidate, stamp),
    );
    for (const watch of [link?.watch, link?.endedWatch]) {
      if (watch?.startedAt === stamp.watchStartedAt && watch.adoptedByRunId)
        adopters.add(watch.adoptedByRunId);
    }
  }
  if (!adopters.size) return undefined;
  const prior = (yield* taskBefore(run, runs, adopters, store))?.run;
  return prior && adopters.has(prior.id) ? prior.id : undefined;
});

function watchStart(
  link: ThreadPullRequestLink,
  runs: ReadonlyArray<OrchestrationV2Run>,
): RunStart {
  const watch = link.watch!;
  const owner = watch.adoptedByRunId && runs.find((run) => run.id === watch.adoptedByRunId);
  return owner && owner.startedAt
    ? { time: DateTime.toEpochMillis(owner.startedAt), ordinal: owner.ordinal }
    : { time: Date.parse(watch.startedAt), ordinal: Number.MAX_SAFE_INTEGER };
}

/** Runs can start out of queue order. At delivery, find any newer task that took ownership
 * while the wake was queued. Inspecting, pausing, or resuming a goal keeps its task. */
const interveningTask = Effect.fnUntraced(function* (
  after: RunStart,
  before: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  adopters: ReadonlySet<RunId>,
  store: Pick<ProjectionStore.ProjectionStoreV2Shape, "getMessagesById">,
) {
  const unknown = [];
  let latestKnown: OrchestrationV2Run | undefined;
  for (const { run } of earlierStarts(before, runs, after)) {
    if (adopters.has(run.id)) {
      latestKnown = run;
      break;
    }
    if (run.restartContinuationOfRunId) continue;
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
  let run = latestStartedRun(runs, thread.activeProviderThreadId);
  let ownerId: RunId | undefined;
  let before = Infinity;
  while (run?.startedAt) {
    // A resumed goal can start provider work and explicitly adopt its own watch.
    if (adopters.has(run.id)) return ownerId ?? run.id;
    let message = yield* store.getRunMessage(thread.id, run.id);
    if (classifyGoalWaitInput(message) === "control") {
      const prior = yield* taskBefore(run, runs, adopters, store);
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
        const t = Date.parse(watch.startedAt);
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
        .map((link) => watchStart(link, runs))
        .reduce((a, b) => (compareStarts(a, b) >= 0 ? a : b));
      if (!(yield* interveningTask(newest, run, runs, adopters, store))) return ownerId;
    }

    const monitorParent =
      stamps.length > 0 && message?.creationSource === "server" && message.createdBy === "agent"
        ? (message.notification?.sourceRunId ??
          (yield* legacyMonitorParent(runs, run, thread, stamps, store)))
        : undefined;
    const parentId =
      run.restartContinuationOfRunId ?? message?.delegatedCompletion?.parentRunId ?? monitorParent;
    if (!parentId) return undefined;
    const sourceRun = runs.find((candidate) => candidate.id === parentId);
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
    const parent = (yield* interveningTask(origin, run, runs, adopters, store)) ?? sourceRun;
    // A waiting parent can lack completedAt. Another run's watch must never
    // be attributed to it merely because the delivery arrived later.
    const parentStart = {
      time: DateTime.toEpochMillis(parent.startedAt!),
      ordinal: parent.ordinal,
    };
    before = runs.reduce((bound, candidate) => {
      if (
        candidate.providerThreadId !== parent.providerThreadId ||
        !candidate.startedAt ||
        candidate.status === "rolled_back"
      )
        return bound;
      const time = DateTime.toEpochMillis(candidate.startedAt);
      return compareStarts({ time, ordinal: candidate.ordinal }, parentStart) > 0
        ? Math.min(bound, time)
        : bound;
    }, start);
    run = parent;
  }
  return undefined;
});

/** A release without PR news needs a turn only if this goal has no other wake to wait for. */
export const releasesGoalWait = Effect.fn("PendingGoalWake.releasesGoalWait")(function* (
  store: ProjectionStore.ProjectionStoreV2Shape,
  thread: OrchestrationV2AppThread,
  released: ThreadPullRequestLink,
) {
  const records = yield* store.getThreadRecords(thread.id, [
    "runs",
    "providerThreads",
    "subagents",
  ]);
  const goal = records.providerThreads.find(
    (provider) => provider.id === thread.activeProviderThreadId,
  )?.goal;
  if (goal?.status !== "active" && !(goal?.status === "paused" && goal.resumeOnWake)) return false;
  if (delegatedTaskWillWake(records)) return false;
  const awaits = (links: ReadonlyArray<ThreadPullRequestLink>) =>
    pullRequestWaitRunId(records.runs, thread, links, store);
  if (!(yield* awaits([released]))) return false;
  const others = thread.pullRequests?.filter(
    (link) => !threadPullRequestKeysEqual(link, released) && pullRequestWatchHoldsCompletion(link),
  );
  return !others?.length || !(yield* awaits(others));
});
