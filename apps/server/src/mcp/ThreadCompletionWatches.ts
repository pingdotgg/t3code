import {
  CommandId,
  EnvironmentId,
  MessageId,
  type NodeId,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpFailure,
  OrchestrationV2Notification,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type OrchestrationV2Run,
  type OrchestratorMcpThreadBackgroundTask,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import {
  isPullRequestWatchTask,
  pullRequestWatchTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { readLinkedReply } from "../peer/RemoteDelegation.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import { forkParked } from "../serverActivation.ts";
import { visibleThreadPullRequests } from "../sourceControl/threadPullRequests.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import { assertLiveCaller, readCaller } from "./threadAccess.ts";

/** A thread's requested run, in this environment or a linked one. */
export interface WatchTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

type Terminal = "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back";

/** The watched work settled: its run, the run with its answer, and what the caller is told. */
export interface Settled {
  readonly run: { readonly id: RunId; readonly status: Terminal };
  readonly resultRun: { readonly id: RunId; readonly status: Terminal };
  readonly title: string;
  readonly link: string;
  readonly answer: string | undefined;
  readonly pullRequests: ReadonlyArray<string>;
}

type Look =
  | { readonly state: "running" }
  /** Settled but for pull request checks: look again after `again`. */
  | { readonly state: "held"; readonly again: Effect.Effect<unknown, unknown> }
  | ({ readonly state: "settled" } & Settled)
  | { readonly state: "gone"; readonly link: string; readonly reason: string };

/** What the notice says about one watch, stored once its work settles. */
const Notice = Schema.Struct({
  section: Schema.String,
  outcome: OrchestrationV2Notification.fields.outcome,
  summary: Schema.String,
});
type Notice = typeof Notice.Type;
const NoticeJson = Schema.fromJsonString(Notice);
const encodeNotice = Schema.encodeEffect(NoticeJson);
const decodeNotice = Schema.decodeUnknownEffect(NoticeJson);

interface WatchRow extends WatchTarget {
  readonly callerThreadId: ThreadId;
  /** The caller's run that asked: a Stop that reaches it or a later run ends the watch. */
  readonly callerRunId: RunId;
  /** The caller's event sequence when it asked: an archive after it ends the watch. */
  readonly callerSequence: number;
  readonly notice: Notice | null;
  /** Set once a notice carries it, until that notice lands. */
  readonly deliveryCommandId: CommandId | null;
}

type WatchKey = Pick<WatchRow, "callerThreadId" | "environmentId" | "threadId" | "runId">;
/** One registration of a watch: a late wait that renews it makes another. */
type Registration = WatchKey & Pick<WatchRow, "callerRunId" | "callerSequence">;

/** One wait on the watched thread; a linked environment caps it lower. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
/** A linked thread held only by its pull request checks is read again this often. */
const LINKED_HOLD_RECHECK = Duration.seconds(30);
/** An environment, database or send that fails is retried, backing off to five minutes. */
const FOLLOW_RETRY = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

/** Long enough for an answer to act on, short enough that several fit one message. */
const ANSWER_CHARS = 4_000;

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const notifyFailure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/**
 * Why a `notifyOnCompletion` request cannot be held, or undefined. Checked before the call
 * starts anything, so a refused watch never leaves a started thread behind.
 */
export const notifyRefusal = (
  scope: McpInvocationContext.McpInvocationScope,
  request: { readonly startsWork: boolean; readonly threadId?: ThreadId | undefined },
): OrchestratorMcpFailure | undefined =>
  scope.thread === undefined
    ? notifyFailure("notifyOnCompletion needs a calling thread to message. Wait instead.")
    : !request.startsWork
      ? notifyFailure("notifyOnCompletion needs a message: a thread with no run never settles.")
      : request.threadId === scope.thread.threadId
        ? notifyFailure("A thread cannot watch itself.")
        : undefined;

/**
 * `notifyOnCompletion`: one message to the calling thread once the run it started on another
 * thread settles, held in the caller's environment and never owning the watched thread. Once
 * its turn ends, the caller gets one message for every result ready by then, split only when too
 * long for one. A linked result read after that comes in its own message.
 */
export class ThreadCompletionWatches extends Context.Service<
  ThreadCompletionWatches,
  {
    /**
     * Watches `target` for the calling thread, unless `taskId` or the linked run is the caller's
     * own task ("own"). Watching a run again changes nothing, but a late wait (`again`) renews
     * an unsent one for the caller's current run. False once its notice was sent, cancelled or
     * dropped, or the task's result was delivered.
     */
    readonly watch: (
      scope: McpInvocationContext.McpInvocationScope,
      target: WatchTarget,
      options?: { readonly taskId?: NodeId | undefined; readonly again?: boolean },
    ) => Effect.Effect<boolean | "own", OrchestratorMcpFailure>;
    /** For a late `t3_thread_wait`: the settled work now, or a watch until it settles, as `watch`. */
    readonly watchUnlessSettled: (
      scope: McpInvocationContext.McpInvocationScope,
      target: WatchTarget,
    ) => Effect.Effect<Settled | boolean | "own", OrchestratorMcpFailure>;
    /**
     * Ends the calling thread's watches on a thread, or on one run of it, unless their notice is
     * being sent or was sent. The thread keeps running.
     */
    readonly cancel: (
      scope: McpInvocationContext.McpInvocationScope,
      target: Omit<WatchTarget, "runId"> & { readonly runId?: RunId | undefined },
    ) => Effect.Effect<
      { readonly cancelled: number; readonly sending: number; readonly sent: number },
      OrchestratorMcpFailure
    >;
    /** Follows every stored watch, including after a restart. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/mcp/ThreadCompletionWatches") {}

/** Optional, as PeerForwarding is for routing: a toolkit built without it refuses watches. */
const requireWatches = Effect.serviceOption(ThreadCompletionWatches).pipe(
  Effect.flatMap(Effect.fromOption),
  Effect.mapError(() => notifyFailure("This environment cannot hold completion watches.")),
);

/** Refuses a `notifyOnCompletion` call that cannot be held, before it starts anything. */
export const refuseUnwatchable = (request: Parameters<typeof notifyRefusal>[1]) =>
  Effect.flatMap(McpInvocationContext.McpInvocationContext, (scope) => {
    const refusal = notifyRefusal(scope, request);
    return refusal === undefined ? Effect.asVoid(requireWatches) : Effect.fail(refusal);
  });

/**
 * What a call bound for a linked environment sends: the watch is held here, so the flag stays
 * here, and an older environment never sees a parameter it would refuse.
 */
export const withoutNotify = <P extends { readonly notifyOnCompletion?: unknown }>({
  notifyOnCompletion: _,
  ...params
}: P) => params;

/** The `outgoing` of a call that can start watched work over a link: refused or stripped here. */
export const leaveNotifyHere =
  <P extends { readonly notifyOnCompletion?: unknown }>(
    startsWork: (params: P) => boolean = () => true,
  ) =>
  (params: P) =>
    params.notifyOnCompletion === true
      ? Effect.as(refuseUnwatchable({ startsWork: startsWork(params) }), withoutNotify(params))
      : Effect.succeed(withoutNotify(params));

/** What a started call says when its watch could not be stored: the work runs either way. */
const unwatchedNext = (environmentId: EnvironmentId | undefined) =>
  `Started, but its completion message could not be set up. Do not start it again: to hear back, call t3_thread_wait with ${environmentId === undefined ? "" : `environmentId "${environmentId}", `}its threadId, runId and notifyOnCompletion: true.`;

/**
 * The result of a call that started `runId` on a thread, watched for the caller when it asked.
 * The work already started, so a failed watch keeps the result and says how to watch it later.
 */
export const watchStarted = Effect.fnUntraced(function* <
  A extends {
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly taskId?: NodeId | undefined;
  },
>(notifyOnCompletion: boolean | undefined, environmentId: EnvironmentId | undefined, started: A) {
  const runId = started.runId;
  if (notifyOnCompletion !== true || runId === null) return started;
  const owed = yield* Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const watches = yield* requireWatches;
    return yield* watches.watch(
      scope,
      { environmentId: environmentId ?? scope.environmentId, threadId: started.threadId, runId },
      { taskId: started.taskId },
    );
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("A completion watch for started work was not stored", { error }),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  if (owed === false) return started;
  return {
    ...started,
    next: owed === undefined ? unwatchedNext(environmentId) : ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  };
});

/** A watch reports the run's answer, so it cannot also wait for `output` a later turn submits. */
const refuseUnsupportedWait = (input: OrchestratorMcpThreadWaitInput) =>
  input.notifyOnCompletion === true && input.untilOutput === true
    ? Effect.fail(
        notifyFailure(
          "notifyOnCompletion cannot wait for output. Drop untilOutput, or wait without notifyOnCompletion.",
        ),
      )
    : Effect.void;

/** A `t3_thread_wait` with `notifyOnCompletion: true` asks this instead of blocking. */
const quickWait = <P extends OrchestratorMcpThreadWaitInput>(input: P) =>
  input.notifyOnCompletion === true
    ? { ...withoutNotify(input), timeoutMs: 1, untilDelegatedWorkSettled: true }
    : withoutNotify(input);

/** The `outgoing` of `t3_thread_wait`: a cancel ends a watch held here, so it never goes there. */
export const waitOutgoing = <P extends OrchestratorMcpThreadWaitInput>(input: P) =>
  input.notifyOnCompletion === "cancel"
    ? Effect.succeed(McpToolAccess.answerHere)
    : Effect.as(refuseUnsupportedWait(input), quickWait(input));

/**
 * `notifyOnCompletion: "cancel"`: ends the caller's own watches on the thread, or on `runId`,
 * without reading the thread, which may be gone or on a machine that is offline.
 */
const cancelWait = Effect.fnUntraced(function* (input: OrchestratorMcpThreadWaitInput) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const watches = yield* requireWatches;
  const { cancelled, sending, sent } = yield* watches.cancel(scope, {
    environmentId: PeerForwarding.remoteTarget(scope, input.environmentId) ?? scope.environmentId,
    threadId: input.threadId,
    runId: input.runId,
  });
  const mixed = [
    cancelled > 0 ? `${cancelled} stopped` : [],
    sending > 0 ? `${sending} being sent, which may still arrive` : [],
    sent > 0 ? `${sent} already sent` : [],
  ].flat();
  const outcome =
    mixed.length > 1
      ? `Of its completion messages: ${mixed.join(", ")}.`
      : sending > 0
        ? "Too late: its completion message is being sent and may still arrive."
        : cancelled > 0
          ? "Stopped watching it: no completion message will come."
          : sent > 0
            ? "Too late: its completion message was already sent."
            : "No completion watch was waiting on it.";
  return {
    threadId: input.threadId,
    runId: input.runId ?? null,
    status: "idle",
    timedOut: false,
    next: `${outcome} The thread keeps running. Its status was not read: ignore status here and use t3_thread_read.`,
  } satisfies OrchestratorMcpThreadWaitResult;
});

/** What a local wait reports: `taskId` is the caller's own task carrying the run. */
type LocalWaitResult = OrchestratorMcpThreadWaitResult & { readonly taskId?: NodeId | undefined };

/** The local half of a `t3_thread_wait`, with `notifyOnCompletion` handled here. */
export const waitHere = <E, R>(
  input: OrchestratorMcpThreadWaitInput,
  wait: (input: OrchestratorMcpThreadWaitInput) => Effect.Effect<LocalWaitResult, E, R>,
) =>
  input.notifyOnCompletion === "cancel"
    ? cancelWait(input)
    : refuseUnsupportedWait(input).pipe(
        Effect.andThen(wait(quickWait(input))),
        Effect.flatMap((now) => finishWait(input, undefined, now)),
      );

/**
 * Finishes a `t3_thread_wait` that `quickWait` shaped: the settled result, or a watch the caller
 * hears from once the work settles. An owned task's wait keeps its own `next`, or none while
 * the task waits on an answer: its completion wakes the caller either way.
 */
export const finishWait = Effect.fnUntraced(function* (
  input: OrchestratorMcpThreadWaitInput,
  environmentId: EnvironmentId | undefined,
  { taskId, ...now }: LocalWaitResult,
) {
  if (input.notifyOnCompletion !== true || now.next !== undefined || taskId !== undefined) {
    return now;
  }
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const watches = yield* requireWatches;
  if (now.runId === null) {
    return yield* notifyFailure(
      "Nothing to watch: the thread has no run. Send it a message with notifyOnCompletion instead.",
    );
  }
  // Keyed by the run asked about, so a cancel naming it still matches after a restart moved on.
  const watched = {
    environmentId: environmentId ?? scope.environmentId,
    threadId: input.threadId,
    runId: input.runId ?? now.runId,
  };
  // Unsettled even by its run and delegates: no need to look again before watching.
  const settled = now.timedOut
    ? yield* watches.watch(scope, watched, { again: true })
    : yield* watches.watchUnlessSettled(scope, watched);
  // As a local owned task's wait: none while it waits on an answer.
  if (settled === "own" && now.status === "waiting") return now;
  if (settled === true || settled === "own") {
    return { ...now, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
  }
  // Its one notice was already sent or dropped.
  if (settled === false) return now;
  return {
    ...now,
    runId: settled.run.id,
    status: settled.run.status,
    timedOut: false,
    resultRun: { runId: settled.resultRun.id, status: settled.resultRun.status },
  } satisfies OrchestratorMcpThreadWaitResult;
});

const isTerminal = (status: string): status is Terminal =>
  ThreadManagement.isTerminalRunStatus(status as OrchestrationV2Run["status"]);

/**
 * Whether awaited pull request checks hold the result. A watch that started after the result
 * run completed, on the watched thread's own clock, is a later run's and holds only that run.
 * A watch with no known start still holds.
 */
const heldByPullRequestChecks = (
  tasks: ReadonlyArray<Pick<OrchestratorMcpThreadBackgroundTask, "taskId" | "awaited">> | undefined,
  pullRequests: ReadonlyArray<
    Parameters<typeof pullRequestWatchTaskId>[0] & { readonly startedAt: string | null | undefined }
  >,
  completedAt: number | undefined,
) => {
  const later = new Set(
    pullRequests.flatMap((pr) =>
      completedAt !== undefined && pr.startedAt != null && Date.parse(pr.startedAt) > completedAt
        ? [pullRequestWatchTaskId(pr)]
        : [],
    ),
  );
  return (tasks ?? []).some(
    (task) => isPullRequestWatchTask(task) && task.awaited === true && !later.has(task.taskId),
  );
};

/** Refusals following again cannot change, as RemoteDelegation reads them. */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

/** Withholds webhook tokens first, as t3_thread_read does, then cuts between characters. */
const bounded = (answer: string) => {
  const text = withoutWebhookUrlToken(answer);
  if (text.length <= ANSWER_CHARS) return text;
  const last = text.charCodeAt(ANSWER_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? ANSWER_CHARS - 1 : ANSWER_CHARS;
  return `${text.slice(0, end)}…\n(Cut off. Read the rest with t3_thread_read.)`;
};

const OUTCOME_TEXT: Record<Terminal, string> = {
  completed: "completed",
  failed: "failed",
  interrupted: "was interrupted",
  cancelled: "was cancelled",
  rolled_back: "was rolled back",
};

const noticeOf = (look: Extract<Look, { readonly state: "settled" | "gone" }>): Notice => {
  if (look.state === "gone") {
    return {
      section: `${look.link}: ${withoutWebhookUrlToken(look.reason)}`,
      outcome: "unknown",
      summary: "Stopped watching a thread",
    };
  }
  const lines = [`${look.link} ${OUTCOME_TEXT[look.resultRun.status]}.`];
  if (look.pullRequests.length > 0) lines.push(`Pull requests: ${look.pullRequests.join(", ")}`);
  lines.push(
    look.answer === undefined || look.answer.trim() === ""
      ? "It left no final answer; read it with t3_thread_read."
      : `Final answer:\n${bounded(look.answer)}`,
  );
  return {
    section: lines.join("\n"),
    outcome:
      look.resultRun.status === "completed" || look.resultRun.status === "failed"
        ? look.resultRun.status
        : "cancelled",
    summary: `${look.title.trim() || "Thread"}: ${OUTCOME_TEXT[look.resultRun.status]}`,
  };
};

/** The message one delivery sends: every watch of the caller that settled together. */
const completionNotice = (notices: ReadonlyArray<Notice>) => {
  const outcomes = new Set(notices.map((notice) => notice.outcome));
  const [only] = notices;
  const [outcome] = outcomes;
  return {
    text: [
      notices.length === 1
        ? "Work you asked T3 Code to watch settled."
        : `${notices.length} threads you asked T3 Code to watch settled.`,
      ...notices.map((notice) => notice.section),
    ].join("\n\n"),
    notification: {
      source: { kind: "system" as const, completionWatch: true as const },
      outcome: outcomes.size === 1 && outcome !== undefined ? outcome : ("updated" as const),
      summary:
        notices.length === 1 && only !== undefined
          ? only.summary
          : `${notices.length} watched threads settled`,
    },
  };
};

/** As many notices as one message holds once quotes expand, and always at least one. */
const fitting = (rows: ReadonlyArray<WatchRow>) => {
  const batch: Array<WatchRow> = [];
  for (const row of rows) {
    const text = completionNotice([...batch, row].flatMap((each) => each.notice ?? [])).text;
    if (
      batch.length === 0 ||
      expandAssistantCitationsForProvider(text).length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ) {
      batch.push(row);
    }
  }
  return batch;
};

const noticeMessageId = (commandId: CommandId) => MessageId.make(`message:${commandId}`);

const keyOf = (row: Registration) =>
  `${row.callerThreadId}\n${row.environmentId}\n${row.threadId}\n${row.runId}\n${row.callerRunId}\n${row.callerSequence}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  const followers = yield* FiberMap.make<string>();
  /** Notices whose dispatch is under way: past cancelling until it ends. */
  const sending = new Set<CommandId>();
  // A caller's row changes take turns, so a cancel never races a claim. Only local reads and
  // writes run under it; reading watched threads and sending notices do not.
  const locks = new Map<ThreadId, Semaphore.Semaphore>();
  const lockFor = (callerThreadId: ThreadId) => {
    const lock = locks.get(callerThreadId) ?? Semaphore.makeUnsafe(1);
    locks.set(callerThreadId, lock);
    return lock.withPermits(1);
  };

  /** Fixed text for a failed read or write; its cause goes to the server log, not the agent. */
  const storageFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((cause) =>
        isMcpFailure(cause)
          ? Effect.void
          : Effect.logWarning("A completion watch could not be read or stored", { cause }),
      ),
      Effect.mapError((error) =>
        isMcpFailure(error)
          ? error
          : new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to read or store the completion watch. Try again.",
            }),
      ),
    );

  const toRow = Effect.fnUntraced(function* (row: {
    readonly callerThreadId: string;
    readonly environmentId: string;
    readonly threadId: string;
    readonly runId: string;
    readonly callerRunId: string;
    readonly callerSequence: number;
    readonly noticeJson: string | null;
    readonly deliveryCommandId: string | null;
  }) {
    return {
      callerThreadId: ThreadId.make(row.callerThreadId),
      environmentId: EnvironmentId.make(row.environmentId),
      threadId: ThreadId.make(row.threadId),
      runId: RunId.make(row.runId),
      callerRunId: RunId.make(row.callerRunId),
      callerSequence: row.callerSequence,
      notice: row.noticeJson === null ? null : yield* decodeNotice(row.noticeJson),
      deliveryCommandId:
        row.deliveryCommandId === null ? null : CommandId.make(row.deliveryCommandId),
    } satisfies WatchRow;
  });

  /** Watches not yet delivered that match `where`. */
  const selectRows = (where: Statement.Fragment) =>
    sql<Parameters<typeof toRow>[0]>`
      SELECT
        caller_thread_id AS "callerThreadId",
        environment_id AS "environmentId",
        thread_id AS "threadId",
        run_id AS "runId",
        caller_run_id AS "callerRunId",
        caller_sequence AS "callerSequence",
        notice_json AS "noticeJson",
        delivery_command_id AS "deliveryCommandId"
      FROM thread_completion_watches
      WHERE delivered_at IS NULL AND ${where}
    `.pipe(Effect.flatMap((found) => Effect.forEach(found, toRow)));

  const keyIs = (key: WatchKey) => sql`
    caller_thread_id = ${key.callerThreadId}
    AND environment_id = ${key.environmentId}
    AND thread_id = ${key.threadId}
    AND run_id = ${key.runId}
  `;

  const readRow = (key: WatchKey) =>
    selectRows(keyIs(key)).pipe(Effect.map((found) => Option.fromNullishOr(found[0])));

  /**
   * Ends unsent watches matching `where`, kept as markers so a retried launch or send stays
   * ended. One whose notice `landed` keeps its command id: that marks it sent.
   */
  const closeRows = (where: Statement.Fragment, landed = false) =>
    Effect.flatMap(
      DateTime.now,
      (now) => sql`
        UPDATE thread_completion_watches
        SET delivered_at = ${DateTime.formatIso(now)}, notice_json = NULL
          ${landed ? sql`` : sql`, delivery_command_id = NULL`}
        WHERE delivered_at IS NULL AND ${where}
      `,
    );

  /** Which of these notices landed on the caller: its message exists. */
  const landedNotices = (callerThreadId: ThreadId, commandIds: ReadonlyArray<CommandId | null>) => {
    const messageIds = commandIds.flatMap((id) => (id === null ? [] : [noticeMessageId(id)]));
    return messageIds.length === 0
      ? Effect.succeed(new Set<MessageId>())
      : threads
          .getThreadRecords(callerThreadId, ["messages"], { messageIds })
          .pipe(Effect.map(({ messages }) => new Set(messages.map((message) => message.id))));
  };

  /**
   * Whether the caller still takes notices for `rows`: it exists here, is not archived and was not
   * archived since the row was made, and no Stop reached the run that asked or a later one. The
   * orchestrator checks the same under its lock.
   */
  const callerTakes = Effect.fnUntraced(function* (
    callerThreadId: ThreadId,
    rows: ReadonlyArray<Pick<WatchRow, "callerSequence">>,
  ) {
    const shell = yield* threads.getThreadShell(callerThreadId);
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.handoff?.state === "departed"
    ) {
      return { takes: (_row: Pick<WatchRow, "callerRunId">) => false, ordinal: () => 0 };
    }
    // An archive ends the caller's watches even after an unarchive; a later watch counts.
    const since = Math.min(Number.MAX_SAFE_INTEGER, ...rows.map((row) => row.callerSequence));
    const archived = yield* threads
      .streamStoredEventsFrom({
        threadId: callerThreadId,
        afterSequence: since,
        throughSequence: yield* threads.getThreadEventSequence(callerThreadId),
        eventType: "thread.archived",
      })
      .pipe(Stream.runLast);
    const archivedAt = Option.match(archived, { onNone: () => -1, onSome: (e) => e.sequence });
    const { runs, turnItems } = yield* threads.getThreadRecords(
      callerThreadId,
      ["runs", "turnItems"],
      { turnItemTypes: ["run_interrupt_request"] },
    );
    const ordinals = new Map(runs.map((run) => [run.id, run.ordinal]));
    const ordinal = (row: Pick<WatchRow, "callerRunId">) => ordinals.get(row.callerRunId) ?? 0;
    const stoppedAt = Math.max(
      -1,
      ...turnItems.flatMap((item) =>
        item.type === "run_interrupt_request" && item.status !== "cancelled" && item.runId !== null
          ? [ordinals.get(item.runId) ?? -1]
          : [],
      ),
    );
    return {
      takes: (row: Pick<WatchRow, "callerRunId" | "callerSequence">) =>
        ordinal(row) > stoppedAt && row.callerSequence >= archivedAt,
      ordinal,
    };
  });

  /** How this environment reaches a linked thread: as the caller, which only reads it there. */
  const scopeFor = (
    row: WatchRow,
    providerInstanceId: McpInvocationContext.McpThreadCaller["providerInstanceId"],
  ): McpInvocationContext.McpThreadInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `thread-watch:${row.callerThreadId}`,
    thread: {
      threadId: row.callerThreadId,
      providerSessionId: `thread-watch:${row.threadId}`,
      providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const lookHere = Effect.fnUntraced(function* (
    row: WatchRow,
    timeoutMs: number,
    withAnswer: boolean,
  ) {
    const link = (title?: string) =>
      formatThreadLink({ environmentId: hereId, threadId: row.threadId }, title);
    // Taken first, so news landing during this look still wakes a held watch.
    const sequence = yield* threads.getThreadEventSequence(row.threadId);
    const shell = yield* threads.getThreadShell(row.threadId);
    if (shell === null || shell.deletedAt !== null) {
      return { state: "gone", link: link(), reason: "it was deleted." } satisfies Look;
    }
    const wait = (timeoutMs: number) =>
      threads
        .waitForThread({
          projectId: shell.projectId,
          threadId: row.threadId,
          runId: row.runId,
          timeoutMs,
          untilDelegatedWorkSettled: true,
        })
        .pipe(
          Effect.map(({ run, resultRun, timedOut }) =>
            Option.some(
              run === null || timedOut || resultRun === undefined ? undefined : { run, resultRun },
            ),
          ),
          Effect.catchTags({
            ThreadManagementRunNotFoundError: () => Effect.succeedNone,
            ThreadManagementThreadNotFoundError: () => Effect.succeedNone,
          }),
        );
    const waited = yield* wait(timeoutMs);
    if (Option.isNone(waited)) {
      return {
        state: "gone",
        link: link(shell.title),
        reason:
          "the run you asked about is gone, so nothing will settle. Read it with t3_thread_read.",
      } satisfies Look;
    }
    if (waited.value === undefined) return { state: "running" } as const;
    const after = (yield* threads.getThreadShell(row.threadId)) ?? shell;
    const settledAt = waited.value.resultRun.completedAt;
    const held = heldByPullRequestChecks(
      after.pendingBackgroundTasks,
      (after.pullRequests ?? []).map((pr) => ({ ...pr, startedAt: pr.watch?.startedAt })),
      settledAt === null ? undefined : DateTime.toEpochMillis(settledAt),
    );
    if (held) {
      // Checks end with an event on the thread: the watch's update, with any wake it queues.
      const again = threads
        .streamStoredEventsFrom({ threadId: row.threadId, afterSequence: sequence })
        .pipe(Stream.runHead);
      return { state: "held", again } as const;
    }
    // A checks wake commits with the end of its hold, so it is in the projection by now: a result
    // that moved since the first wait is the wake's work, followed again rather than reported.
    const confirmed = yield* wait(1);
    const { run, resultRun } = waited.value;
    if (Option.isNone(confirmed) || confirmed.value?.resultRun.id !== resultRun.id) {
      return { state: "running" } as const;
    }
    const runStatus = runOutcome(run);
    const resultStatus = runOutcome(resultRun);
    if (!isTerminal(runStatus) || !isTerminal(resultStatus)) return { state: "running" } as const;
    const recordsOf = (runId: RunId) =>
      threads.getThreadRecords(row.threadId, ["messages", "turnItems", "providerTurns"], {
        messageRoles: ["assistant"],
        messageRunIds: [runId],
        turnItemRunIds: [runId],
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
      });
    const records = withAnswer ? yield* recordsOf(resultRun.id) : undefined;
    let result = records && subagentResultForRun(records, resultRun);
    // A silent later run of the watched work, such as a checks wake, reports what the watched
    // run said. Only that run: a send between them is other work.
    if (
      records !== undefined &&
      result?.messageId === null &&
      result.turnItemId === null &&
      resultRun.id !== run.id &&
      resultRun.status === "completed" &&
      run.status === "completed" &&
      subagentStopNotice(records, resultRun) === undefined
    ) {
      const own = subagentResultForRun(yield* recordsOf(run.id), run);
      if (own.messageId !== null || own.turnItemId !== null) result = own;
    }
    return {
      state: "settled",
      run: { id: run.id, status: runStatus },
      resultRun: { id: resultRun.id, status: resultStatus },
      title: after.title,
      link: link(after.title),
      answer: result?.text,
      pullRequests: visibleThreadPullRequests(after.pullRequests ?? [])
        .slice(0, 5)
        .map((pr) => `${pr.url} (${pr.snapshot?.state ?? "open"})`),
    } satisfies Look;
  });

  /** A linked wait's settled runs, or undefined while its work still runs. */
  const settledThere = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    waited: OrchestratorMcpThreadWaitResult,
  ) {
    if (waited.timedOut || waited.runId === null || !isTerminal(waited.status)) return undefined;
    // An older peer names no result run, or the thread's latest, which may be a later unrelated
    // send: its own run is then the answer. A failed lookup is tried again, not read as older.
    const resultRun =
      waited.resultRun === undefined ||
      (waited.resultRun.runId !== waited.runId &&
        (yield* links.resolve(environmentId)).capabilities.runScopedThreadWait !== true)
        ? { runId: waited.runId, status: waited.status }
        : waited.resultRun;
    return isTerminal(resultRun.status)
      ? {
          run: { id: waited.runId, status: waited.status },
          resultRun: { id: resultRun.runId, status: resultRun.status },
        }
      : undefined;
  });

  const lookThere = Effect.fnUntraced(function* (
    row: WatchRow,
    timeoutMs: number,
    withAnswer: boolean,
  ) {
    const caller = yield* threads.getThreadShell(row.callerThreadId);
    if (caller === null) return { state: "running" } as const;
    const scope = scopeFor(row, caller.modelSelection.instanceId);
    const link = formatThreadLink({ environmentId: row.environmentId, threadId: row.threadId });
    const attempt = Effect.gen(function* () {
      const wait = (timeoutMs: number) =>
        forwarding.waitForThread(scope, row.environmentId, {
          threadId: row.threadId,
          runId: row.runId,
          timeoutMs,
          untilDelegatedWorkSettled: true,
        });
      const later = { state: "held", again: Effect.sleep(LINKED_HOLD_RECHECK) } as const;
      const waited = yield* wait(timeoutMs);
      if (waited.timedOut) return { state: "running" } as const;
      // A wait that ended early without a settled run is looked at again later, never in a loop.
      const settled = yield* settledThere(row.environmentId, waited);
      if (settled === undefined) return later;
      const read = yield* forwarding.readThread(scope, row.environmentId, {
        threadId: row.threadId,
        limit: 1,
      });
      const settledAt = read.recentRuns.find(
        (each) => each.runId === settled.resultRun.id,
      )?.completedAt;
      const held = heldByPullRequestChecks(
        read.thread.pendingBackgroundTasks,
        (read.thread.pullRequests ?? []).map((pr) => ({ ...pr, startedAt: pr.watchStartedAt })),
        settledAt == null ? undefined : Date.parse(settledAt),
      );
      if (held) return later;
      // As here: a checks wake queued with the end of its hold moves the result.
      const confirmed = yield* settledThere(row.environmentId, yield* wait(1));
      if (confirmed?.resultRun.id !== settled.resultRun.id) {
        return { state: "running" } as const;
      }
      const reply = withAnswer
        ? yield* readLinkedReply(forwarding, scope, row, settled.resultRun.id, {
            failed: settled.resultRun.status === "failed",
            probeSuccess: settled.resultRun.status === "completed",
            maxChars: ANSWER_CHARS + 1,
            // As here: a silent completed follow-up reports what the watched run said.
            ...(settled.resultRun.status === "completed" &&
            settled.run.status === "completed" &&
            settled.resultRun.id !== settled.run.id
              ? { fallbackRunId: settled.run.id }
              : {}),
          })
        : undefined;
      const pullRequests = (read.thread.pullRequests ?? []).map(
        (pr) => `${pr.url} (${pr.state ?? "open"})`,
      );
      const linked = read.thread.linkedPullRequest?.url;
      return {
        state: "settled",
        ...settled,
        title: read.thread.title,
        link:
          read.thread.link ??
          formatThreadLink(
            { environmentId: row.environmentId, threadId: row.threadId },
            read.thread.title,
          ),
        answer: reply?.text,
        pullRequests:
          linked === undefined || pullRequests.some((pr) => pr.startsWith(`${linked} `))
            ? pullRequests
            : [...pullRequests, linked],
      } satisfies Look;
    });
    return yield* attempt.pipe(
      Effect.catchIf(
        (error) => isMcpFailure(error) && isFinal(error),
        (error) =>
          Effect.succeed({
            state: "gone",
            link,
            reason: `T3 Code stopped watching it: ${error.message}`,
          } satisfies Look),
      ),
      // A link removed here only reads as a bad request there.
      Effect.catchIf(
        (error) => isMcpFailure(error) && error.code === "invalid_request",
        (error) =>
          links.get(row.environmentId).pipe(
            Effect.orElseSucceed(() => Option.some(null)),
            Effect.flatMap((link_) =>
              Option.isSome(link_)
                ? Effect.fail(error)
                : Effect.succeed({
                    state: "gone",
                    link,
                    reason: "T3 Code stopped watching it: its environment is no longer linked.",
                  } satisfies Look),
            ),
          ),
      ),
    );
  });

  /** `withAnswer: false` confirms the outcome only, without reading the answer. */
  const look = Effect.fnUntraced(function* (row: WatchRow, timeoutMs: number, withAnswer = true) {
    return row.environmentId === hereId
      ? yield* lookHere(row, timeoutMs, withAnswer)
      : yield* lookThere(row, timeoutMs, withAnswer);
  });

  const callerBusy = (callerThreadId: ThreadId) =>
    threads
      .getThreadRecords(callerThreadId, ["runs"])
      .pipe(Effect.map((records) => ThreadManagement.latestActiveRun(records) !== undefined));

  /** Ends once the caller has no active run, so a notice never lands mid-turn. */
  const callerIdle = Effect.fnUntraced(function* (callerThreadId: ThreadId) {
    const after = yield* threads.getThreadEventSequence(callerThreadId);
    const busy = callerBusy(callerThreadId);
    if (!(yield* busy)) return;
    yield* threads
      .streamStoredEventsFrom({
        threadId: callerThreadId,
        afterSequence: after,
        eventType: "run.updated",
      })
      .pipe(
        Stream.mapEffect(() => busy),
        Stream.filter((stillBusy) => !stillBusy),
        Stream.runHead,
      );
  });

  /**
   * Claims the caller's settled, unsent watches for one notice, so watches that settled while it
   * was busy share it, as many as fit. Watches its Stop or archive ended are dropped instead.
   */
  const claim = (callerThreadId: ThreadId) =>
    lockFor(callerThreadId)(
      Effect.gen(function* () {
        const ready = sql`
          caller_thread_id = ${callerThreadId}
          AND notice_json IS NOT NULL
          AND delivery_command_id IS NULL
        `;
        const rows = yield* selectRows(ready);
        if (rows.length === 0) return undefined;
        const caller = yield* callerTakes(callerThreadId, rows);
        const batch = fitting(rows.filter(caller.takes));
        const commandId = CommandId.make(
          `server:thread-watch:${callerThreadId}:${yield* random.uuidV4()}`,
        );
        // All or none: a row claimed alone would have no sender until a restart.
        yield* sql.withTransaction(
          Effect.forEach(
            rows,
            (row) =>
              batch.includes(row)
                ? sql`
                    UPDATE thread_completion_watches SET delivery_command_id = ${commandId}
                    WHERE delivered_at IS NULL AND ${keyIs(row)}
                  `
                : caller.takes(row)
                  ? Effect.void
                  : closeRows(keyIs(row)),
            { discard: true },
          ),
        );
        return batch.length === 0 ? undefined : commandId;
      }),
    );

  /**
   * Sends the notice for the watches `commandId` claimed and a cancel left, or false when a turn
   * that started first refused it. Its command id keeps a retry, or a resend after a restart, to
   * one message. The orchestrator drops it if the caller was stopped since the latest run that
   * asked, or archived since the latest watch was made.
   */
  const sendOnce = Effect.fn("ThreadCompletionWatches.send")(function* (
    callerThreadId: ThreadId,
    commandId: CommandId,
  ) {
    const claimed = sql`delivery_command_id = ${commandId}`;
    // Its notice may have landed before a failed write said so, then a Stop came.
    const finish = landedNotices(callerThreadId, [commandId]).pipe(
      Effect.flatMap((landed) => closeRows(claimed, landed.size > 0)),
    );
    const ready = yield* lockFor(callerThreadId)(
      Effect.gen(function* () {
        const rows = yield* selectRows(claimed);
        const caller = yield* callerTakes(callerThreadId, rows);
        if (!rows.some(caller.takes)) {
          yield* finish;
          return undefined;
        }
        sending.add(commandId);
        const latest = rows.toSorted((a, b) => caller.ordinal(b) - caller.ordinal(a))[0]!;
        return {
          rows,
          since: {
            runId: latest.callerRunId,
            sequence: Math.max(...rows.map((row) => row.callerSequence)),
          },
        };
      }),
    );
    if (ready === undefined) return true;
    const { text, notification } = completionNotice(ready.rows.flatMap((row) => row.notice ?? []));
    const dispatched = threads.dispatch({
      type: "message.dispatch",
      commandId,
      threadId: callerThreadId,
      messageId: noticeMessageId(commandId),
      text,
      notification,
      attachments: [],
      unlessStoppedSince: ready.since,
      // Refused, not queued, behind a turn that started since the idle check.
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return yield* dispatched.pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.flatMap(callerBusy(callerThreadId), (busy) =>
          busy ? Effect.succeed(false) : Effect.fail(error),
        ),
      ),
      // Under the lock, so a cancel sees it either sending or sent.
      Effect.tap((done) => (done ? lockFor(callerThreadId)(finish) : Effect.void)),
      Effect.ensuring(Effect.sync(() => sending.delete(commandId))),
    );
  });

  /** Sends once the caller is idle, waiting again for any turn that starts first. */
  const sendWhenIdle = Effect.fnUntraced(function* (
    callerThreadId: ThreadId,
    commandId: CommandId,
  ) {
    do yield* callerIdle(callerThreadId);
    while (!(yield* sendOnce(callerThreadId, commandId)));
  });

  /** Keeps a notice until it lands, its watches are cancelled, or the caller stops taking it. */
  const send = (callerThreadId: ThreadId, commandId: CommandId) =>
    sendWhenIdle(callerThreadId, commandId).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("A completion notice could not be sent yet", { error }),
      ),
      Effect.retry(FOLLOW_RETRY),
      Effect.ignoreCause({ log: true }),
    );

  const storeNotice = Effect.fnUntraced(function* (
    row: WatchKey,
    seen: Extract<Look, { readonly state: "settled" | "gone" }>,
  ) {
    const noticeJson = yield* encodeNotice(noticeOf(seen));
    yield* lockFor(row.callerThreadId)(
      sql`
        UPDATE thread_completion_watches SET notice_json = ${noticeJson}
        WHERE delivered_at IS NULL AND delivery_command_id IS NULL AND ${keyIs(row)}
      `,
    );
  });

  /**
   * Looks once more at the caller's watches here that no follower reported yet, so work that
   * settled together shares the notice. Linked ones wait for their own followers.
   */
  const settleHere = (callerThreadId: ThreadId) =>
    selectRows(
      sql`caller_thread_id = ${callerThreadId} AND environment_id = ${hereId} AND notice_json IS NULL`,
    ).pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) =>
            look(row, 1).pipe(
              Effect.flatMap((seen) =>
                seen.state === "settled" || seen.state === "gone"
                  ? storeNotice(row, seen)
                  : Effect.void,
              ),
              Effect.ignore,
            ),
          { discard: true },
        ),
      ),
    );

  const deliver = Effect.fnUntraced(function* (callerThreadId: ThreadId) {
    yield* settleHere(callerThreadId);
    // Notices too long for one message go as several, each once the last one's turn ends.
    while (true) {
      const commandId = yield* claim(callerThreadId);
      if (commandId === undefined) return;
      yield* send(callerThreadId, commandId);
    }
  });

  const follow = Effect.fn("ThreadCompletionWatches.follow")(
    function* (key: Registration) {
      while (true) {
        const found = yield* readRow(key);
        if (Option.isNone(found)) return;
        const row = found.value;
        // Renewed by a late wait: that registration's follower has it now.
        if (row.callerRunId !== key.callerRunId || row.callerSequence !== key.callerSequence) {
          return;
        }
        // Claimed: the delivery that claimed it, or a restart, sends it.
        if (row.deliveryCommandId !== null) return;
        if (row.notice === null) {
          if (!(yield* callerTakes(row.callerThreadId, [row])).takes(row)) {
            // Only this registration: a renewal since the read keeps its row.
            const unsent = sql`${keyIs(row)} AND delivery_command_id IS NULL
              AND caller_run_id = ${row.callerRunId} AND caller_sequence = ${row.callerSequence}`;
            yield* lockFor(row.callerThreadId)(closeRows(unsent));
            return;
          }
          const seen = yield* look(row, FOLLOW_WAIT_MS);
          if (seen.state === "running") continue;
          if (seen.state === "held") {
            yield* seen.again;
            continue;
          }
          yield* storeNotice(row, seen);
        }
        yield* callerIdle(row.callerThreadId);
        return yield* deliver(row.callerThreadId);
      }
    },
    Effect.tapError((error) => Effect.logDebug("Following a completion watch failed", { error })),
    Effect.retry(FOLLOW_RETRY),
    Effect.ignoreCause({ log: true }),
  );

  // A follower already running for the registration keeps it; a replayed watch never cuts it off.
  // It is the server's, as after a restart: the asking call's mode limit would refuse its notice
  // once the caller's modes are raised. The administrator's ceiling still applies.
  const restart = (row: Registration) =>
    FiberMap.run(followers, keyOf(row), { onlyIfMissing: true })(
      follow(row).pipe(Effect.provideService(DispatchModeLimit, undefined)),
    ).pipe(Effect.asVoid);

  /** The calling thread, live as for a thread write, and the run of its that asks. */
  const callerOf = Effect.fnUntraced(function* (
    scope: McpInvocationContext.McpInvocationScope,
    target: Omit<WatchTarget, "runId">,
  ) {
    const refusal = notifyRefusal(scope, { startsWork: true });
    if (refusal !== undefined || scope.thread === undefined) {
      return yield* refusal ?? notifyFailure("notifyOnCompletion needs a calling thread.");
    }
    const callerThreadId = scope.thread.threadId;
    if (target.environmentId === hereId && target.threadId === callerThreadId) {
      return yield* notifyFailure("A thread cannot watch itself.");
    }
    // Read before the caller is checked live, so an archive after that check is later than it.
    const callerSequence = yield* threads
      .getThreadEventSequence(callerThreadId)
      .pipe(storageFailure);
    const context = yield* readCaller().pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );
    yield* assertLiveCaller(context);
    const callerRunId = context.caller?.activeRunId ?? context.caller?.latestRunId ?? null;
    if (callerRunId === null) {
      return yield* notifyFailure("notifyOnCompletion needs a live calling thread.");
    }
    return { callerThreadId, callerRunId, callerSequence };
  });

  /**
   * Whether a task of the caller's on the target still owes the caller its own completion wake:
   * false once delivered, undefined when no such task holds one (a watch covers it then). With
   * no `taskId`, a linked task is found by the run it launched there; a local wait names its own.
   */
  const ownTaskWake = (callerThreadId: ThreadId, target: WatchTarget, taskId?: NodeId) => {
    const filter = taskId === undefined ? undefined : { subagentIds: [taskId] };
    return threads.getThreadRecords(callerThreadId, ["subagents"], filter).pipe(
      Effect.map(({ subagents }) => {
        const task = subagents.find(
          (task) =>
            (taskId === undefined
              ? task.remoteChild?.runId === target.runId
              : task.id === taskId) &&
            task.threadId === callerThreadId &&
            task.origin === "app_owned" &&
            (target.environmentId === hereId
              ? task.childThreadId === target.threadId
              : task.remoteChild?.environmentId === target.environmentId &&
                task.remoteChild.threadId === target.threadId),
        );
        const state = task?.completionDelivery?.state;
        if (task === undefined || state === "disposed") return undefined;
        return state !== "delivered" && state !== "acknowledged";
      }),
    );
  };

  const watch: ThreadCompletionWatches["Service"]["watch"] = Effect.fn(
    "ThreadCompletionWatches.watch",
  )(function* (scope, target, options) {
    const { callerThreadId, callerRunId, callerSequence } = yield* callerOf(scope, target);
    return yield* Effect.gen(function* () {
      const taskId = options?.taskId;
      const owed =
        taskId === undefined && target.environmentId === hereId
          ? undefined
          : yield* ownTaskWake(callerThreadId, target, taskId);
      if (owed !== undefined) return owed && ("own" as const);
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const key = { ...target, callerThreadId };
      // A retried launch or send names a run already watched, maybe already closed: kept as is. A
      // late wait renews it unless a notice was claimed for it, so a Stop or archive since the
      // first registration no longer ends it.
      const [row] = yield* lockFor(callerThreadId)(
        sql`
          INSERT INTO thread_completion_watches (
            caller_thread_id, environment_id, thread_id, run_id, caller_run_id, caller_sequence,
            created_at
          )
          VALUES (
            ${callerThreadId}, ${target.environmentId}, ${target.threadId}, ${target.runId},
            ${callerRunId}, ${callerSequence}, ${createdAt}
          )
          ON CONFLICT ${
            options?.again === true
              ? sql`(caller_thread_id, environment_id, thread_id, run_id) DO UPDATE
                  SET delivered_at = NULL, caller_run_id = excluded.caller_run_id,
                    caller_sequence = excluded.caller_sequence
                  WHERE delivery_command_id IS NULL`
              : sql`DO NOTHING`
          }
        `.pipe(
          Effect.andThen(
            sql<{
              readonly delivered: number;
              readonly deliveryCommandId: string | null;
              readonly callerRunId: string;
              readonly callerSequence: number;
            }>`
              SELECT delivered_at IS NOT NULL AS "delivered", delivery_command_id AS "deliveryCommandId",
                caller_run_id AS "callerRunId", caller_sequence AS "callerSequence"
              FROM thread_completion_watches WHERE ${keyIs(key)}
            `,
          ),
        ),
      );
      if (row === undefined || row.delivered) return false;
      const commandId =
        row.deliveryCommandId === null ? null : CommandId.make(row.deliveryCommandId);
      // Its notice may have landed before its row says so.
      if ((yield* landedNotices(callerThreadId, [commandId])).size > 0) return false;
      yield* restart({
        ...key,
        callerRunId: RunId.make(row.callerRunId),
        callerSequence: row.callerSequence,
      });
      return true;
    }).pipe(storageFailure);
  });

  const watchUnlessSettled: ThreadCompletionWatches["Service"]["watchUnlessSettled"] = Effect.fn(
    "ThreadCompletionWatches.watchUnlessSettled",
  )(function* (scope, target) {
    const { callerThreadId, callerRunId, callerSequence } = yield* callerOf(scope, target);
    const seen = yield* look(
      {
        ...target,
        callerThreadId,
        callerRunId,
        callerSequence,
        notice: null,
        deliveryCommandId: null,
      },
      1,
      false,
    ).pipe(storageFailure);
    if (seen.state === "settled") return seen;
    if (seen.state === "gone") return yield* notifyFailure(`Nothing to watch: ${seen.reason}`);
    return yield* watch(scope, target, { again: true });
  });

  const cancel: ThreadCompletionWatches["Service"]["cancel"] = Effect.fn(
    "ThreadCompletionWatches.cancel",
  )(function* (scope, target) {
    const { callerThreadId } = yield* callerOf(scope, target);
    const matching = sql`
      caller_thread_id = ${callerThreadId}
      AND environment_id = ${target.environmentId}
      AND thread_id = ${target.threadId}
      ${target.runId === undefined ? sql`` : sql`AND run_id = ${target.runId}`}
    `;
    // Under the lock, so no send starts or claims these meanwhile.
    return yield* lockFor(callerThreadId)(
      Effect.gen(function* () {
        // A notice dropped for a Stop or archive keeps no command id: it was never sent.
        const [delivered] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS "count" FROM thread_completion_watches
          WHERE delivered_at IS NOT NULL AND delivery_command_id IS NOT NULL AND ${matching}
        `;
        const rows = yield* selectRows(matching);
        // A failed send may still have landed before it failed: its message then exists.
        const landed = yield* landedNotices(
          callerThreadId,
          rows.map((row) => row.deliveryCommandId),
        );
        let sent = delivered?.count ?? 0;
        let inFlight = 0;
        let cancelled = 0;
        for (const row of rows) {
          const commandId = row.deliveryCommandId;
          if (commandId !== null && sending.has(commandId)) inFlight += 1;
          else if (commandId !== null && landed.has(noticeMessageId(commandId))) sent += 1;
          else {
            cancelled += 1;
            yield* closeRows(keyIs(row));
            // Only a follower yet to report is stopped: one past that may be sending other notices.
            if (row.notice === null) yield* FiberMap.remove(followers, keyOf(row));
          }
        }
        return { cancelled, sending: inFlight, sent };
      }),
    ).pipe(storageFailure);
  });

  const start: ThreadCompletionWatches["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        const stored = yield* selectRows(sql`1 = 1`).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("Stored completion watches could not be read yet", { error }),
          ),
          Effect.retry(FOLLOW_RETRY),
        );
        // Notices claimed before the restart go again under their command ids, once each.
        const claimed = new Map(
          stored.flatMap((row) =>
            row.deliveryCommandId === null ? [] : [[row.deliveryCommandId, row.callerThreadId]],
          ),
        );
        yield* Effect.forEach(
          claimed,
          ([commandId, callerThreadId]) =>
            FiberMap.run(followers, commandId, { onlyIfMissing: true })(
              send(callerThreadId, commandId),
            ),
          { discard: true },
        );
        yield* Effect.forEach(
          stored.filter((row) => row.deliveryCommandId === null),
          restart,
          { discard: true },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadCompletionWatches.of({ watch, watchUnlessSettled, cancel, start });
});

export const layer = Layer.effect(ThreadCompletionWatches, make);
