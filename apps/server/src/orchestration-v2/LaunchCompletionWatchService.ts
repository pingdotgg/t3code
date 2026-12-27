import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { runOutcome } from "./RestartBackgroundNote.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;

export interface LaunchCompletionWatch {
  readonly callerId: ThreadId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly link: string | undefined;
}

interface PersistedWatch extends LaunchCompletionWatch {
  readonly expiresAtMs: number;
}

interface WatchRow {
  readonly thread_id: ThreadId;
  readonly run_id: RunId;
  readonly caller_thread_id: ThreadId;
  readonly project_id: ProjectId;
  readonly link: string | null;
  readonly expires_at: string;
}

export function launchNoticeCommand(input: {
  readonly callerId: ThreadId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly link: string | undefined;
  readonly status: string;
  readonly environmentId?: EnvironmentId;
}) {
  const key = `${input.environmentId ?? "here"}:${input.threadId}:${input.runId}`;
  const where = input.environmentId === undefined ? "" : ` environmentId ${input.environmentId}`;
  const outcome: "cancelled" | "completed" | "failed" | "unknown" =
    input.status === "completed" || input.status === "failed"
      ? input.status
      : input.status === "cancelled" || input.status === "interrupted"
        ? "cancelled"
        : "unknown";
  return {
    type: "message.dispatch" as const,
    commandId: CommandId.make(`server:launch-notice:${key}`),
    threadId: input.callerId,
    messageId: MessageId.make(`message:launch-notice:${key}`),
    text: `The thread you launched, ${input.link ?? input.threadId}, ended: ${input.status}. Read it with t3_thread_read threadId ${input.threadId}${where}.`,
    notification: {
      source: { kind: "system" as const, launchedThreadId: input.threadId },
      threads: [
        {
          threadId: input.threadId,
          ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
        },
      ],
      outcome,
      summary: `Launched thread ${input.status}`,
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" as const },
    createdBy: "agent" as const,
    creationSource: "server" as const,
  };
}

export class LaunchCompletionWatchService extends Context.Service<
  LaunchCompletionWatchService,
  {
    readonly watch: (input: LaunchCompletionWatch) => Effect.Effect<void>;
    readonly restorePending: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/LaunchCompletionWatchService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const serviceScope = yield* Scope.Scope;
  const active = new Set<string>();
  let restoreRetryActive = false;

  const deleteWatch = Effect.fn("LaunchCompletionWatchService.delete")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    yield* sql`
      DELETE FROM orchestration_v2_launch_completion_watches
      WHERE thread_id = ${threadId} AND run_id = ${runId}
    `;
  });

  const callerCanReceiveNotice = Effect.fn("LaunchCompletionWatchService.callerCanReceiveNotice")(
    function* (callerId: ThreadId) {
      const caller = yield* threads.getThreadShell(callerId);
      return caller !== null && caller.deletedAt === null && caller.archivedAt === null;
    },
  );

  const awaitAndNotify = Effect.fn("LaunchCompletionWatchService.awaitAndNotify")(function* (
    record: PersistedWatch,
  ) {
    const remainingMs = record.expiresAtMs - DateTime.toEpochMillis(yield* DateTime.now);
    if (remainingMs <= 0) {
      yield* deleteWatch(record.threadId, record.runId);
      return;
    }
    const status = yield* threads
      .waitForThread({
        threadId: record.threadId,
        runId: record.runId,
        projectId: record.projectId,
        timeoutMs: remainingMs,
        untilDelegatedWorkSettled: true,
      })
      .pipe(
        Effect.map((result) => {
          const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
          return run == null ? undefined : runOutcome(run);
        }),
        Effect.catchTags({
          ThreadManagementRunNotFoundError: () => Effect.undefined,
          ThreadManagementThreadNotFoundError: () => Effect.undefined,
        }),
      );
    if (status === undefined || !(yield* callerCanReceiveNotice(record.callerId))) {
      yield* deleteWatch(record.threadId, record.runId);
      return;
    }
    const dispatched = yield* threads
      .dispatch(
        launchNoticeCommand({
          callerId: record.callerId,
          threadId: record.threadId,
          runId: record.runId,
          link: record.link,
          status,
        }),
      )
      .pipe(
        Effect.as(true),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            callerCanReceiveNotice(record.callerId).pipe(
              Effect.orElseSucceed(() => true),
              Effect.flatMap((canReceive) => {
                if (!canReceive) return Effect.succeed(true);
                return Effect.logWarning("Failed to dispatch launch completion notice", {
                  threadId: record.threadId,
                  runId: record.runId,
                  callerId: record.callerId,
                  cause,
                }).pipe(Effect.as(false));
              }),
            ),
        ),
      );
    // Keep the row on shutdown interruption or transient dispatch errors so the next boot retries.
    if (dispatched) {
      yield* deleteWatch(record.threadId, record.runId);
    }
  });

  const startWatch = (record: PersistedWatch) => {
    const key = `${record.threadId}:${record.runId}`;
    if (active.has(key)) return Effect.void;
    active.add(key);
    return awaitAndNotify(record).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          active.delete(key);
        }),
      ),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Launch completion watch failed", {
            threadId: record.threadId,
            runId: record.runId,
            callerId: record.callerId,
            cause,
          }),
      ),
      Effect.forkIn(serviceScope),
      Effect.asVoid,
    );
  };

  const watch = Effect.fn("LaunchCompletionWatchService.watch")(function* (
    input: LaunchCompletionWatch,
  ) {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const defaultExpiresAtMs = nowMs + NOTICE_WAIT_MS;
    const expiresAtMs = yield* Effect.gen(function* () {
      yield* sql`
        INSERT OR IGNORE INTO orchestration_v2_launch_completion_watches (
          thread_id, run_id, caller_thread_id, project_id, link, expires_at, created_at
        ) VALUES (
          ${input.threadId},
          ${input.runId},
          ${input.callerId},
          ${input.projectId},
          ${input.link ?? null},
          ${DateTime.formatIso(DateTime.makeUnsafe(defaultExpiresAtMs))},
          ${DateTime.formatIso(now)}
        )
      `;
      const [row] = yield* sql<{ readonly expires_at: string }>`
        SELECT expires_at
        FROM orchestration_v2_launch_completion_watches
        WHERE thread_id = ${input.threadId} AND run_id = ${input.runId}
      `;
      const parsed = row === undefined ? NaN : Date.parse(row.expires_at);
      return Number.isNaN(parsed) ? defaultExpiresAtMs : parsed;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to persist launch completion watch; watching in memory only", {
          threadId: input.threadId,
          runId: input.runId,
          callerId: input.callerId,
          cause,
        }).pipe(Effect.as(defaultExpiresAtMs)),
      ),
    );
    yield* startWatch({ ...input, expiresAtMs });
  });

  const restoreOnce = Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const rows = yield* sql<WatchRow>`
      SELECT thread_id, run_id, caller_thread_id, project_id, link, expires_at
      FROM orchestration_v2_launch_completion_watches
    `;
    for (const row of rows) {
      const expiresAtMs = Date.parse(row.expires_at);
      if (Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs) {
        yield* deleteWatch(row.thread_id, row.run_id).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to delete expired launch completion watch", {
              threadId: row.thread_id,
              runId: row.run_id,
              cause,
            }),
          ),
        );
        continue;
      }
      yield* startWatch({
        threadId: row.thread_id,
        runId: row.run_id,
        callerId: row.caller_thread_id,
        projectId: row.project_id,
        link: row.link ?? undefined,
        expiresAtMs,
      });
    }
  });

  const scheduleRestoreRetry = Effect.suspend(() => {
    if (restoreRetryActive) return Effect.void;
    restoreRetryActive = true;
    return Effect.sleep("5 seconds").pipe(
      Effect.andThen(
        Effect.retry(restoreOnce, { schedule: Schedule.spaced("5 seconds"), times: 60 }),
      ),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("Launch completion watch retry failed unexpectedly", { cause }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          restoreRetryActive = false;
        }),
      ),
      Effect.forkIn(serviceScope),
      Effect.asVoid,
    );
  });

  const restorePending = restoreOnce.pipe(
    Effect.withSpan("LaunchCompletionWatchService.restorePending"),
    Effect.catch((cause) =>
      Effect.logWarning("Failed to restore launch completion watches; will retry", { cause }).pipe(
        Effect.andThen(scheduleRestoreRetry),
      ),
    ),
  );

  return LaunchCompletionWatchService.of({ watch, restorePending });
});

export const layer = Layer.effect(LaunchCompletionWatchService, make);
