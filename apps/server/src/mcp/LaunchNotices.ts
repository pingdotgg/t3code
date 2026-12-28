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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";

const NOTICE_WAIT = Duration.hours(24);
/** A notice that expired while the server was down still gets one look at its run. */
const MIN_WAIT = Duration.minutes(1);
const REMOTE_WAIT_MS = 45_000;
const retryBackoff = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
  Schedule.upTo({ duration: NOTICE_WAIT }),
);

export interface LaunchNotice {
  readonly callerId: ThreadId;
  /** The linked environment the thread runs in; null when it runs here. */
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  /** Read only for a thread here; a send to a linked environment does not learn it. */
  readonly projectId: ProjectId | null;
  readonly runId: RunId;
  /** The `t3_thread_send` message the caller asked about; absent for a launch. */
  readonly messageId?: MessageId | null;
  readonly link: string | null;
}

interface StoredNotice extends LaunchNotice {
  readonly expiresAt: string;
}

/**
 * For `notifyOnCompletion`: sends one message to the caller once the launch's first run, or the run
 * that took a sent message, and the work it delegated end. Pending notices are stored, so a restart
 * waits for them again. A failed read or write is retried until the notice expires; a refusal drops
 * it.
 */
export class LaunchNotices extends Context.Service<
  LaunchNotices,
  {
    /** Returns once the notice is stored. Asking again for the same run sends no second message. */
    readonly watch: (notice: LaunchNotice) => Effect.Effect<void>;
  }
>()("t3/mcp/LaunchNotices") {}

const noticeKey = (notice: LaunchNotice) =>
  `${notice.environmentId ?? "here"}:${notice.threadId}:${notice.messageId ?? notice.runId}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Waits end with this service, before the services they read, so a shutdown keeps their rows.
  const waits = yield* Scope.Scope;

  const readCaller = (callerId: ThreadId) =>
    threads
      .getThreadShell(callerId)
      .pipe(
        Effect.map((caller) =>
          caller === null || caller.deletedAt !== null || caller.archivedAt !== null
            ? undefined
            : caller,
        ),
      );

  /** The run that ended the wait and how, or undefined when the work outlasted it. */
  const awaitEnd = Effect.fn("LaunchNotices.awaitEnd")(function* (notice: StoredNotice) {
    const remaining = Duration.max(
      MIN_WAIT,
      DateTime.distance(yield* DateTime.now, DateTime.makeUnsafe(notice.expiresAt)),
    );
    const wait = {
      threadId: notice.threadId,
      runId: notice.runId,
      untilDelegatedWorkSettled: true,
    };
    if (notice.environmentId === null) {
      if (notice.projectId === null) return undefined;
      const result = yield* threads.waitForThread({
        ...wait,
        ...(notice.messageId == null ? {} : { messageId: notice.messageId }),
        projectId: notice.projectId,
        timeoutMs: Duration.toMillis(remaining),
      });
      return result.timedOut || result.run === null
        ? undefined
        : { runId: result.run.id, status: runOutcome(result.resultRun ?? result.run) };
    }
    const caller = yield* readCaller(notice.callerId);
    if (caller === undefined) return undefined;
    const result = yield* forwarding
      .waitForThread(
        {
          environmentId: hereId,
          requestNamespace: `launch-notice:${notice.callerId}`,
          thread: {
            threadId: notice.callerId,
            providerSessionId: `launch-notice:${notice.threadId}`,
            providerInstanceId: caller.providerInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        notice.environmentId,
        {
          ...wait,
          ...(notice.messageId == null ? {} : { messageId: notice.messageId }),
          timeoutMs: REMOTE_WAIT_MS,
        },
      )
      .pipe(
        Effect.repeat({
          while: (waited) => waited.timedOut,
          schedule: Schedule.spaced("1 second"),
        }),
        // Every other code is a refusal no retry changes. This one is also how a machine that is
        // restarting or out of reach reads.
        Effect.retry({
          schedule: retryBackoff,
          while: (error) => error.code === "orchestration_error",
        }),
        Effect.timeoutOption(remaining),
      );
    return Option.match(result, {
      onNone: () => undefined,
      onSome: (waited) => ({
        runId: waited.runId ?? notice.runId,
        status: waited.resultRun?.status ?? waited.status,
      }),
    });
  });

  const deliver = Effect.fn("LaunchNotices.deliver")(function* (notice: StoredNotice) {
    const ended = yield* awaitEnd(notice);
    if (ended === undefined || (yield* readCaller(notice.callerId)) === undefined) return;
    const { status } = ended;
    const { callerId, environmentId, threadId } = notice;
    // Legacy rows must keep their old command id so a restart after receipt does not replay them.
    // Message notices use the run that actually ended the wait, allowing retries to coalesce.
    const key =
      notice.messageId == null
        ? noticeKey(notice)
        : `${callerId}:${environmentId ?? "here"}:${threadId}:${ended.runId}`;
    const [asked, label] =
      notice.messageId == null ? ["launched", "Launched"] : ["messaged", "Messaged"];
    const where = environmentId === null ? "" : ` environmentId ${environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you ${asked}, ${notice.link ?? threadId}, ended: ${status}. Read it with t3_thread_read threadId ${threadId}${where}.`,
      notification: {
        source: { kind: "system", launchedThreadId: threadId },
        threads: [{ threadId, ...(environmentId === null ? {} : { environmentId }) }],
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `${label} thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const follow = (notice: StoredNotice) =>
    deliver(notice).pipe(
      Effect.retry({
        schedule: retryBackoff,
        // A recorded rejection comes back as OrchestratorCommandPreviouslyRejectedError and ends this.
        while: (error) =>
          error._tag === "ThreadManagementProjectionLoadError" ||
          error._tag === "OrchestratorProjectionError" ||
          error._tag === "OrchestratorDispatchError"
            ? Effect.map(DateTime.now, DateTime.isLessThan(DateTime.makeUnsafe(notice.expiresAt)))
            : false,
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("A launch notice was dropped", {
              threadId: notice.threadId,
              cause,
            }),
      ),
      Effect.andThen(sql`DELETE FROM launch_notices WHERE notice_key = ${noticeKey(notice)}`),
      Effect.ignoreCause({ log: true }),
      withoutParentSpan,
      Effect.forkIn(waits),
      Effect.asVoid,
    );

  const watch: LaunchNotices["Service"]["watch"] = Effect.fn("LaunchNotices.watch")(
    function* (notice) {
      const expiresAt = DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, NOTICE_WAIT));
      yield* sql`
        INSERT INTO launch_notices (
          notice_key, caller_thread_id, environment_id, thread_id, project_id, run_id,
          message_id, link, expires_at
        ) VALUES (
          ${noticeKey(notice)}, ${notice.callerId}, ${notice.environmentId}, ${notice.threadId},
          ${notice.projectId ?? ""}, ${notice.runId}, ${notice.messageId ?? null}, ${notice.link},
          ${expiresAt}
        )
        ON CONFLICT (notice_key) DO NOTHING
      `.pipe(
        // The launch already happened, so it is not failed for this; only a restart loses the notice.
        Effect.ignoreCause({ log: true }),
      );
      yield* follow({ ...notice, expiresAt });
    },
  );

  yield* forkParked(
    sql<StoredNotice>`
      SELECT caller_thread_id AS "callerId", environment_id AS "environmentId",
        thread_id AS "threadId", NULLIF(project_id, '') AS "projectId", run_id AS "runId",
        message_id AS "messageId", link, expires_at AS "expiresAt"
      FROM launch_notices
    `.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Reading the pending launch notices failed; retrying", { cause }),
      ),
      Effect.retry(retryBackoff),
      Effect.flatMap((pending) => Effect.forEach(pending, follow, { discard: true })),
      Effect.ignoreCause({ log: true }),
    ),
  );

  return LaunchNotices.of({ watch });
});

export const layer = Layer.effect(LaunchNotices, make);
