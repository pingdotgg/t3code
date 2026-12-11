import { pullRequestWatchHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  isOrchestrationV2WorkActive,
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

/** Return the current run if it owns a wait, including one inherited through a server wake. */
export const pullRequestWaitRunId = Effect.fnUntraced(function* (
  runs: ReadonlyArray<OrchestrationV2Run>,
  thread: OrchestrationV2AppThread,
  awaited: NonNullable<OrchestrationV2AppThread["pullRequests"]>,
  getRunMessage: ProjectionStore.ProjectionStoreV2Shape["getRunMessage"],
) {
  const current = latestStartedRun(runs, thread.activeProviderThreadId);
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
      return current?.id;
    const message = yield* getRunMessage(thread.id, run.id);
    const stamps = monitorPullRequestStamps(message?.notification?.source);
    if (
      stamps.some((stamp) =>
        awaited.some(
          (link) =>
            threadPullRequestKeysEqual(link, stamp) &&
            link.watch?.startedAt === stamp.watchStartedAt,
        ),
      )
    )
      return current?.id;

    const monitorParent =
      stamps.length > 0 && message?.creationSource === "server" && message.createdBy === "agent"
        ? (message.notification?.sourceRunId ?? legacyMonitorParent(runs, run, thread, stamps))
        : undefined;
    const parentId = message?.delegatedCompletion?.parentRunId ?? monitorParent;
    if (!parentId) return undefined;
    const parent = runs.find((candidate) => candidate.id === parentId);
    if (
      !parent ||
      parent.ordinal >= run.ordinal ||
      parent.status === "rolled_back" ||
      parent.providerThreadId !== run.providerThreadId
    )
      return undefined;
    // A waiting parent can lack completedAt. Another run's watch must never
    // be attributed to it merely because the delivery arrived later.
    before = runs.reduce(
      (bound, candidate) =>
        candidate.providerThreadId === parent.providerThreadId &&
        candidate.ordinal > parent.ordinal &&
        candidate.startedAt
          ? Math.min(bound, DateTime.toEpochMillis(candidate.startedAt))
          : bound,
      start,
    );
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
    pullRequestWaitRunId(records.runs, thread, links, store.getRunMessage);
  if (!(yield* awaits([released]))) return false;
  const others = thread.pullRequests?.filter(
    (link) => !threadPullRequestKeysEqual(link, released) && pullRequestWatchHoldsCompletion(link),
  );
  return !others?.length || !(yield* awaits(others));
});
