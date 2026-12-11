import { pullRequestWatchHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  isOrchestrationV2WorkActive,
  parseGoalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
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
    Pick<OrchestrationV2Subagent, "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

/** Older wakes have no source run. A matching registration can still identify the previous run. */
function legacyMonitorParent(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
  thread: OrchestrationV2AppThread,
  stamps: ReadonlyArray<MonitorPullRequestStamp>,
) {
  const prior = latestStartedRun(
    runs.filter((candidate) => candidate.ordinal < run.ordinal),
    run.providerThreadId,
  );
  if (!prior) return undefined;
  for (const stamp of stamps) {
    const link = thread.pullRequests?.find((candidate) =>
      threadPullRequestKeysEqual(candidate, stamp),
    );
    if (
      [link?.watch, link?.endedWatch].some(
        (watch) => watch?.startedAt === stamp.watchStartedAt && watch.adoptedByRunId === prior.id,
      )
    )
      return prior.id;
  }
  return undefined;
}

type RunStart = { time: number; ordinal: number };

const compareStarts = (a: RunStart, b: RunStart) => a.time - b.time || a.ordinal - b.ordinal;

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
  store: Pick<ProjectionStore.ProjectionStoreV2Shape, "getMessagesById">,
) {
  if (!before.startedAt) return undefined;
  const end = { time: DateTime.toEpochMillis(before.startedAt), ordinal: before.ordinal };
  const between = runs.flatMap((run) => {
    if (
      run.providerThreadId !== before.providerThreadId ||
      !run.startedAt ||
      run.status === "rolled_back" ||
      run.restartContinuationOfRunId
    )
      return [];
    const start = { time: DateTime.toEpochMillis(run.startedAt), ordinal: run.ordinal };
    return compareStarts(start, after) > 0 && compareStarts(start, end) < 0 ? [{ run, start }] : [];
  });
  if (!between.length) return undefined;
  const inputs = yield* store.getMessagesById(
    before.threadId,
    between.map(({ run }) => run.userMessageId),
  );
  return between
    .sort((a, b) => compareStarts(b.start, a.start))
    .find(({ run }) => {
      const input = inputs.get(run.userMessageId);
      if (input?.creationSource === "server" && (input.notification || input.delegatedCompletion))
        return false;
      const command = input && parseGoalCommand(input);
      return command?.type !== "show" && command?.type !== "pause" && command?.type !== "resume";
    })?.run;
});

/** Return the current run if it owns a wait, including one inherited through a server wake. */
export const pullRequestWaitRunId = Effect.fnUntraced(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  thread: OrchestrationV2AppThread,
  awaited: NonNullable<OrchestrationV2AppThread["pullRequests"]>,
  store: Pick<ProjectionStore.ProjectionStoreV2Shape, "getRunMessage" | "getMessagesById">,
) {
  const current = latestStartedRun(runs, thread.activeProviderThreadId);
  if (!current?.startedAt) return undefined;
  let run = current;
  let before = Infinity;
  while (run?.startedAt) {
    const runId = run.id;
    const start = DateTime.toEpochMillis(run.startedAt);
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
      return current.id;
    const message = yield* store.getRunMessage(thread.id, run.id);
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
      if (!(yield* interveningTask(newest, run, runs, store))) return current.id;
    }

    const monitorParent =
      stamps.length > 0 && message?.creationSource === "server" && message.createdBy === "agent"
        ? (message.notification?.sourceRunId ?? legacyMonitorParent(runs, run, thread, stamps))
        : undefined;
    const parentId = message?.delegatedCompletion?.parentRunId ?? monitorParent;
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
    const parent = (yield* interveningTask(origin, run, runs, store)) ?? sourceRun;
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
export const releasesGoalWait = Effect.fnUntraced(function* (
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
