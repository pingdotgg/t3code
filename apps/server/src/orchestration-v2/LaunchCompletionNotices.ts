import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;
const REMOTE_MAX_BACKOFF = Duration.seconds(30);

/** Refusals retrying cannot change; transient transport failures retry until expiry. */
const isFinalRemoteFailure = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found" ||
  error.code === "invalid_request";

/** How cross-environment waits retry transient transport failures; tests can override it. */
export const RemoteRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/orchestration-v2/LaunchCompletionNotices/RemoteRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, REMOTE_MAX_BACKOFF)),
        ),
      ),
  },
);

export interface LaunchCompletionWatch {
  readonly callerId: ThreadId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly link: string | undefined;
  readonly environmentId?: EnvironmentId | undefined;
}

interface PendingLaunchNotice extends LaunchCompletionWatch {
  readonly key: string;
  readonly expiresAt: DateTime.Utc;
}

interface PendingLaunchNoticeRow {
  readonly noticeKey: string;
  readonly callerThreadId: string;
  readonly launchedThreadId: string;
  readonly launchedProjectId: string;
  readonly launchedRunId: string;
  readonly environmentId: string | null;
  readonly link: string | null;
  readonly expiresAt: string;
}

const noticeKeyOf = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly environmentId?: EnvironmentId | undefined;
}) => `${input.environmentId ?? "here"}:${input.threadId}:${input.runId}`;

/**
 * Tracks `notifyOnCompletion` watches for launched threads in SQLite so a server restart still
 * wakes the caller once the launched run (including restart continuations and delegated work) ends.
 */
export class LaunchCompletionNotices extends Context.Service<
  LaunchCompletionNotices,
  {
    readonly watch: (input: LaunchCompletionWatch) => Effect.Effect<void>;
    readonly recover: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly awaitIdle: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/LaunchCompletionNotices") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const remoteRetry = yield* RemoteRetrySchedule;
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const hereId = Option.isSome(serverEnvironment)
    ? yield* serverEnvironment.value.getEnvironmentId
    : undefined;
  const watchers = yield* FiberMap.make<string, void, never>();

  const remove = Effect.fn("LaunchCompletionNotices.remove")(function* (key: string) {
    yield* sql`DELETE FROM pending_launch_notices WHERE notice_key = ${key}`.pipe(
      Effect.retry({ times: 2 }),
      Effect.ignoreCause({ log: true }),
    );
  });

  const runNotice = Effect.fn("LaunchCompletionNotices.run")(function* (
    notice: PendingLaunchNotice,
  ) {
    const commandId = CommandId.make(`server:launch-notice:${notice.key}`);
    if (yield* threads.hasAcceptedReceipt(commandId)) return;

    const initialCaller = yield* threads.getThreadShell(notice.callerId);
    if (
      initialCaller === null ||
      initialCaller.deletedAt !== null ||
      initialCaller.archivedAt !== null ||
      initialCaller.handoff?.state === "departed"
    ) {
      return;
    }

    const remainingMs =
      DateTime.toEpochMillis(notice.expiresAt) - DateTime.toEpochMillis(yield* DateTime.now);
    const wait = { threadId: notice.threadId, runId: notice.runId };
    let status: string | undefined;
    if (notice.environmentId === undefined) {
      // Even after expiry, a 1ms wait returns right away when the run already settled offline.
      status = yield* threads
        .waitForThread({
          ...wait,
          projectId: notice.projectId,
          timeoutMs: Math.max(1, remainingMs),
          untilDelegatedWorkSettled: true,
        })
        .pipe(
          Effect.map((result) => {
            const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
            return run == null ? undefined : runOutcome(run);
          }),
          Effect.catchTags({
            ThreadManagementThreadNotFoundError: () => Effect.undefined,
            ThreadManagementRunNotFoundError: () => Effect.undefined,
          }),
        );
    } else if (Option.isSome(forwarding) && hereId !== undefined) {
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: hereId,
        requestNamespace: `launch-notice:${initialCaller.id}`,
        thread: {
          threadId: initialCaller.id,
          providerSessionId: `launch-notice:${notice.threadId}`,
          providerInstanceId: initialCaller.providerInstanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const environmentId = notice.environmentId;
      const pollRemoteOnce = Effect.gen(function* () {
        const leftMs =
          DateTime.toEpochMillis(notice.expiresAt) - DateTime.toEpochMillis(yield* DateTime.now);
        return yield* forwarding.value.waitForThread(scope, environmentId, {
          ...wait,
          timeoutMs: Math.min(45_000, Math.max(1, leftMs)),
          untilDelegatedWorkSettled: true,
        });
      });
      status =
        remainingMs <= 0
          ? yield* pollRemoteOnce.pipe(
              Effect.map((result) =>
                result.timedOut ? undefined : (result.resultRun?.status ?? result.status),
              ),
              Effect.catchIf(isFinalRemoteFailure, () => Effect.undefined),
            )
          : yield* pollRemoteOnce.pipe(
              Effect.repeat({
                while: (result) => result.timedOut,
                schedule: Schedule.spaced("1 second"),
              }),
              Effect.timeoutOption(remainingMs),
              Effect.map(
                Option.match({
                  onNone: () => undefined,
                  onSome: (result) => result.resultRun?.status ?? result.status,
                }),
              ),
              Effect.catchIf(isFinalRemoteFailure, () => Effect.undefined),
            );
    }

    if (status === undefined) return;
    // The caller's interrupted turn is already cancelled, so a notice sent now would start in its place.
    yield* outbox.awaitRestartContinuations(notice.callerId);

    // An archived, deleted, or departed caller is not woken.
    const caller = yield* threads.getThreadShell(notice.callerId);
    if (
      caller === null ||
      caller.deletedAt !== null ||
      caller.archivedAt !== null ||
      caller.handoff?.state === "departed"
    ) {
      return;
    }

    const where =
      notice.environmentId === undefined ? "" : ` environmentId ${notice.environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId,
      threadId: notice.callerId,
      messageId: MessageId.make(`message:launch-notice:${notice.key}`),
      text: `The thread you launched, ${notice.link ?? notice.threadId}, ended: ${status}. Read it with t3_thread_read threadId ${notice.threadId}${where}.`,
      notification: {
        source: { kind: "system", launchedThreadId: notice.threadId },
        threads: [
          {
            threadId: notice.threadId,
            ...(notice.environmentId === undefined ? {} : { environmentId: notice.environmentId }),
          },
        ],
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const spawn = (notice: PendingLaunchNotice) =>
    runNotice(notice).pipe(
      Effect.retry({
        while: () =>
          DateTime.now.pipe(
            Effect.map(
              (now) => DateTime.toEpochMillis(notice.expiresAt) > DateTime.toEpochMillis(now),
            ),
          ),
        schedule: remoteRetry,
      }),
      // Only delete the persisted watch once the notice settles (delivered, skipped, or expired);
      // shutdown interruption and unexpired operational failures keep the row for recovery.
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) return remove(notice.key);
        if (Cause.hasInterruptsOnly(exit.cause)) return Effect.void;
        return DateTime.now.pipe(
          Effect.flatMap((now) =>
            DateTime.toEpochMillis(now) >= DateTime.toEpochMillis(notice.expiresAt)
              ? remove(notice.key)
              : Effect.void,
          ),
        );
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Launch completion notice failed", {
              noticeKey: notice.key,
              callerThreadId: notice.callerId,
              launchedThreadId: notice.threadId,
              cause,
            }),
      ),
      withoutParentSpan,
      FiberMap.run(watchers, notice.key, { onlyIfMissing: true }),
      Effect.asVoid,
    );

  const watch: LaunchCompletionNotices["Service"]["watch"] = Effect.fn(
    "LaunchCompletionNotices.watch",
  )(function* (input) {
    const key = noticeKeyOf(input);
    const commandId = CommandId.make(`server:launch-notice:${key}`);
    if (yield* threads.hasAcceptedReceipt(commandId)) return;
    const now = yield* DateTime.now;
    const expiresAt = DateTime.add(now, { milliseconds: NOTICE_WAIT_MS });
    yield* sql`
      INSERT INTO pending_launch_notices (
        notice_key,
        caller_thread_id,
        launched_thread_id,
        launched_project_id,
        launched_run_id,
        environment_id,
        link,
        expires_at,
        created_at
      )
      VALUES (
        ${key},
        ${input.callerId},
        ${input.threadId},
        ${input.projectId},
        ${input.runId},
        ${input.environmentId ?? null},
        ${input.link ?? null},
        ${DateTime.formatIso(expiresAt)},
        ${DateTime.formatIso(now)}
      )
      ON CONFLICT(notice_key) DO NOTHING
    `.pipe(
      Effect.retry({ times: 2 }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to persist launch completion notice", {
          noticeKey: key,
          callerThreadId: input.callerId,
          launchedThreadId: input.threadId,
          cause,
        }),
      ),
    );
    yield* spawn({ ...input, key, expiresAt });
  });

  const recover: LaunchCompletionNotices["Service"]["recover"] = Effect.gen(function* () {
    const rows = yield* sql<PendingLaunchNoticeRow>`
      SELECT
        notice_key AS "noticeKey",
        caller_thread_id AS "callerThreadId",
        launched_thread_id AS "launchedThreadId",
        launched_project_id AS "launchedProjectId",
        launched_run_id AS "launchedRunId",
        environment_id AS "environmentId",
        link,
        expires_at AS "expiresAt"
      FROM pending_launch_notices
      ORDER BY created_at ASC, notice_key ASC
    `;
    for (const row of rows) {
      const parsedExpiry = DateTime.make(row.expiresAt);
      if (Option.isNone(parsedExpiry)) {
        yield* remove(row.noticeKey);
        continue;
      }
      yield* spawn({
        key: row.noticeKey,
        callerId: ThreadId.make(row.callerThreadId),
        threadId: ThreadId.make(row.launchedThreadId),
        projectId: ProjectId.make(row.launchedProjectId),
        runId: RunId.make(row.launchedRunId),
        environmentId:
          row.environmentId === null ? undefined : EnvironmentId.make(row.environmentId),
        link: row.link ?? undefined,
        expiresAt: DateTime.toUtc(parsedExpiry.value),
      });
    }
  }).pipe(Effect.withSpan("LaunchCompletionNotices.recover"), Effect.ignoreCause({ log: true }));

  const start: LaunchCompletionNotices["Service"]["start"] = () => forkParked(recover);

  const awaitIdle: LaunchCompletionNotices["Service"]["awaitIdle"] = FiberMap.awaitEmpty(watchers);

  return LaunchCompletionNotices.of({ watch, recover, start, awaitIdle });
});

export const layer = Layer.effect(LaunchCompletionNotices, make);
