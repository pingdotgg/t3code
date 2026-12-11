import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DispatchPairState from "./DispatchPairState.ts";

/** Work this server owes or runs, counted per source; `unreadable` means a source could not be read. */
export interface ProtectedWork {
  readonly workingThreads: number;
  readonly runningParts: number;
  readonly queuedRuns: number;
  readonly owedWakes: number;
  readonly scheduledTasksDue: number;
  readonly pullRequestWatches: number;
  readonly heldRuns: number;
  readonly unreadable: boolean;
}

export const isQuiet = (work: ProtectedWork): boolean =>
  !work.unreadable &&
  work.workingThreads === 0 &&
  work.runningParts === 0 &&
  work.queuedRuns === 0 &&
  work.owedWakes === 0 &&
  work.scheduledTasksDue === 0 &&
  work.pullRequestWatches === 0 &&
  work.heldRuns === 0;

const noProtectedWork: ProtectedWork = {
  workingThreads: 0,
  runningParts: 0,
  queuedRuns: 0,
  owedWakes: 0,
  scheduledTasksDue: 0,
  pullRequestWatches: 0,
  heldRuns: 0,
  unreadable: false,
};

/** What a restart of this server would interrupt. */
export class RestartGuard extends Context.Service<
  RestartGuard,
  {
    readonly workInProgress: Effect.Effect<{
      readonly workingThreads: number;
      readonly runningParts: number;
    }>;
    /** Unlike `workInProgress`, a source that cannot be read reports `unreadable` instead of zero. */
    readonly protectedWork: Effect.Effect<ProtectedWork>;
  }
>()("t3/dispatchPair/RestartGuard") {}

export const idle: RestartGuard["Service"] = {
  workInProgress: Effect.succeed({ workingThreads: 0, runningParts: 0 }),
  protectedWork: Effect.succeed(noProtectedWork),
};

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const pairState = yield* DispatchPairState.DispatchPairState;
  const sql = yield* SqlClient.SqlClient;

  // The recovery ids also cover queued runs and pending requests, which a restart keeps.
  const readWorkingThreads = projections.getRecoveryThreadIds("runtime").pipe(
    Effect.flatMap((threadIds) =>
      Effect.forEach(threadIds, (threadId) => projections.getRuntimeRecoveryProjection(threadId)),
    ),
    Effect.map(
      (states) =>
        states.filter(({ runs, providerThreads, turnItems }) => {
          if (
            runs.some(
              (run) =>
                run.status === "preparing" ||
                run.status === "starting" ||
                run.status === "running" ||
                run.status === "waiting",
            )
          ) {
            return true;
          }
          const latestRun = runs.reduce<(typeof runs)[number] | null>(
            (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
            null,
          );
          return (
            derivePendingBackgroundWork({ latestRun, runs, providerThreads, turnItems }).length > 0
          );
        }).length,
    ),
  );

  const countWorkingThreads = readWorkingThreads.pipe(
    // An unreadable database must not block the update that may repair it.
    Effect.catch((cause) =>
      Effect.logWarning("Could not count working threads before a restart", { cause }).pipe(
        Effect.as(0),
      ),
    ),
  );

  const readRunningParts = Effect.gen(function* () {
    const environmentId = yield* environment.getEnvironmentId;
    const pass = yield* pairState.latest;
    return (pass?.snapshot.pairs ?? []).reduce(
      (sum, pair) =>
        pair.environmentId === environmentId ? sum + pair.progress.partsRunning : sum,
      0,
    );
  });

  const workInProgress = Effect.gen(function* () {
    const runningParts = yield* readRunningParts;
    return { workingThreads: yield* countWorkingThreads, runningParts };
  });

  const countThreads = (kind: ProjectionStore.ProjectionRecoveryKind) =>
    projections.getRecoveryThreadIds(kind).pipe(Effect.map((ids) => ids.length));

  const countRows = (rows: ReadonlyArray<{ readonly count: number }>) => rows[0]?.count ?? 0;

  // Counts only what the thread itself armed: assuming either setting is on would count every
  // old usage-limit failure and keep the guard busy forever.
  const countOwedLimitWakes = DateTime.now.pipe(
    Effect.flatMap((now) =>
      projections.getLimitRecoveryCandidates({ now, autoResume: false, snooze: false }),
    ),
    Effect.map((candidates) => candidates.length),
  );

  const countOwedWakes = Effect.all([
    countThreads("delegated-completions"),
    countThreads("unread-steers"),
    countThreads("subagent-results"),
    countOwedLimitWakes,
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox
      WHERE status IN ('pending', 'running')
    `.pipe(NodeSqliteClient.readOnly, Effect.map(countRows)),
  ]).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

  // Read from the tables so the guard does not depend on ScheduledTaskService, which depends on it.
  const countScheduledTasksDue = Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const tasks = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM scheduled_tasks
      WHERE last_run_status = 'running'
        OR (enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ${now})
    `.pipe(NodeSqliteClient.readOnly, Effect.map(countRows));
    const webhooks = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
      WHERE state IN ('pending', 'dispatching', 'running')
    `.pipe(NodeSqliteClient.readOnly, Effect.map(countRows));
    return tasks + webhooks;
  });

  const countPullRequestWatches = projections
    .getThreadsWithPullRequests()
    .pipe(
      Effect.map((threads) =>
        threads.reduce(
          (sum, thread) =>
            sum + (thread.pullRequests ?? []).filter((link) => link.watch !== undefined).length,
          0,
        ),
      ),
    );

  const queuedAndHeldRuns = Effect.gen(function* () {
    const threadIds = yield* projections.getRecoveryThreadIds("queued-runs");
    const held = yield* Effect.forEach(threadIds, (threadId) =>
      projections.getHeldQueuedRuns(threadId),
    );
    return {
      queuedRuns: threadIds.length,
      heldRuns: held.reduce((sum, runs) => sum + runs.length, 0),
    };
  });

  const protectedWork = Effect.gen(function* () {
    const runningParts = yield* readRunningParts;
    const workingThreads = yield* readWorkingThreads;
    const { queuedRuns, heldRuns } = yield* queuedAndHeldRuns;
    const owedWakes = yield* countOwedWakes;
    const scheduledTasksDue = yield* countScheduledTasksDue;
    const pullRequestWatches = yield* countPullRequestWatches;
    return {
      workingThreads,
      runningParts,
      queuedRuns,
      owedWakes,
      scheduledTasksDue,
      pullRequestWatches,
      heldRuns,
      unreadable: false,
    } satisfies ProtectedWork;
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not read protected work before a restart", { cause }).pipe(
        Effect.as({ ...noProtectedWork, unreadable: true }),
      ),
    ),
  );

  return RestartGuard.of({ workInProgress, protectedWork });
});

export const layer = Layer.effect(RestartGuard, make);
