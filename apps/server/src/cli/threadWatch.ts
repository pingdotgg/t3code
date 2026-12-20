import {
  idleCompactionOf,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  type MessageId,
  type NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
  type TurnItemId,
  WsRpcGroup,
} from "@t3tools/contracts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  joinSocketFrameParts,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@t3tools/shared/socketFrameParts";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Runtime from "effect/Runtime";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

export class ThreadWatchError extends Schema.TaggedError<ThreadWatchError>()("ThreadWatchError", {
  threadId: Schema.String,
  reason: Schema.Literals(["load_failed", "stream_failed", "unauthorized"]),
  detail: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    switch (this.reason) {
      case "unauthorized":
        return `The running T3 Code server refused access to thread ${this.threadId}.`;
      case "stream_failed":
        return `The watch stream for thread ${this.threadId} failed${this.detail === undefined ? "." : `: ${this.detail}`}`;
      case "load_failed":
        return `Could not watch thread ${this.threadId}. Check that the thread exists on this server.`;
    }
  }
}

export type ThreadWatchActiveRunStatus = "preparing" | "starting" | "running" | "waiting";
export type ThreadWatchTerminalRunStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "rolled_back";

export type ThreadWatchEvent =
  | {
      readonly type: "run_started";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly status: ThreadWatchActiveRunStatus;
      readonly providerInstanceId: ProviderInstanceId;
      readonly model: string;
      readonly occurredAt: string;
    }
  | {
      readonly type: "run_finished";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly status: ThreadWatchTerminalRunStatus;
      readonly error: string | null;
      readonly output?: Schema.Json;
      readonly occurredAt: string;
    }
  | {
      readonly type: "message_added";
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly messageId: MessageId;
      readonly role: "user" | "assistant" | "system";
      readonly text: string;
      readonly occurredAt: string;
    }
  | {
      readonly type: "waiting_for_input";
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly requestId: string;
      readonly kind: "user_input" | "approval";
      readonly requestKind: string;
      readonly occurredAt: string;
    };

type ErrorTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;

type InteractiveCardItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" | "link_request" | "handoff_request" | "feedback_request" }
>;

const isActiveRunStatus = (
  status: OrchestrationV2Run["status"],
): status is ThreadWatchActiveRunStatus =>
  status === "preparing" || status === "starting" || status === "running" || status === "waiting";

const isTerminalRunStatus = (
  status: OrchestrationV2Run["status"],
): status is ThreadWatchTerminalRunStatus =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const waitingInputKind = (
  kind: OrchestrationV2RuntimeRequest["kind"],
): "user_input" | "approval" | null => {
  switch (kind) {
    case "user_input":
    case "mcp-elicitation":
      return "user_input";
    case "command":
    case "file-read":
    case "file-change":
    case "permission":
      return "approval";
    case "dynamic_tool_call":
    case "auth_refresh":
      return null;
  }
};

const isInteractiveCardType = (item: OrchestrationV2TurnItem): item is InteractiveCardItem =>
  item.type === "secret_request" ||
  item.type === "link_request" ||
  item.type === "handoff_request" ||
  item.type === "feedback_request";

const isPendingInteractiveCard = (item: OrchestrationV2TurnItem): item is InteractiveCardItem => {
  if (item.status !== "waiting") return false;
  switch (item.type) {
    case "secret_request":
      return item.secretStatus === "pending";
    case "link_request":
      return item.linkStatus === "pending";
    case "handoff_request":
      return item.handoffStatus === "pending";
    case "feedback_request":
      return item.feedbackStatus === "pending";
    default:
      return false;
  }
};

const maxDateTime = (left: DateTime.Utc | null, right: DateTime.Utc): DateTime.Utc =>
  left === null || DateTime.isGreaterThan(right, left) ? right : left;

const linkCardStillAsks = (item: InteractiveCardItem, movedOnAt: DateTime.Utc | null) =>
  movedOnAt === null || !DateTime.isGreaterThan(movedOnAt, item.startedAt ?? item.updatedAt);

const messageRole = (
  message: OrchestrationV2ConversationMessage,
): "user" | "assistant" | "system" => {
  if (message.role === "assistant") return "assistant";
  if (
    message.role === "system" ||
    message.createdBy === "system" ||
    idleCompactionOf(message) !== undefined
  ) {
    return "system";
  }
  return "user";
};

export function makeThreadWatchReducer(threadId: ThreadId): (
  item: OrchestrationV2ThreadStreamItem,
) => {
  readonly events: ReadonlyArray<ThreadWatchEvent>;
  readonly done: boolean;
} {
  let lastSequence = -1;
  // What the first snapshot showed, so a resnapshot can tell outage activity from older history.
  let initialMaxRunOrdinal = 0;
  let initialMaxMessageAt: DateTime.Utc | null = null;
  const initialRunIds = new Set<RunId>();
  const startedRuns = new Set<RunId>();
  const finishedRuns = new Map<RunId, DateTime.Utc>();
  const announcedRunIds = new Set<RunId>();
  const emittedMessages = new Set<MessageId>();
  const emittedWaitIds = new Set<string>();
  const nodeRunIds = new Map<NodeId, RunId>();
  const runErrorItems = new Map<RunId, Map<TurnItemId, ErrorTurnItem>>();
  const runOutputs = new Map<RunId, Schema.Json>();

  const trackErrorItem = (item: ErrorTurnItem) => {
    if (item.runId === null) return;
    if (item.status !== "failed") {
      runErrorItems.get(item.runId)?.delete(item.id);
      return;
    }
    const items = runErrorItems.get(item.runId) ?? new Map<TurnItemId, ErrorTurnItem>();
    items.set(item.id, item);
    runErrorItems.set(item.runId, items);
  };

  const forgetRun = (runId: RunId) => {
    runErrorItems.delete(runId);
    runOutputs.delete(runId);
  };

  // Only runs this watch announced get run_finished; queued-then-cancelled or off-window runs stay silent.
  const finishRun = (
    run: OrchestrationV2Run,
    occurredAt: DateTime.Utc,
  ): ThreadWatchEvent | null => {
    if (!isTerminalRunStatus(run.status)) return null;
    const announced = startedRuns.has(run.id) && !finishedRuns.has(run.id);
    const error =
      latestRootProviderFailure(run, [...(runErrorItems.get(run.id)?.values() ?? [])])?.message ??
      null;
    const output = run.output?.value ?? runOutputs.get(run.id);
    finishedRuns.set(run.id, maxDateTime(run.startedAt, occurredAt));
    forgetRun(run.id);
    if (!announced) return null;
    return {
      type: "run_finished",
      threadId,
      runId: run.id,
      status: run.status,
      error,
      ...(output === undefined ? {} : { output }),
      occurredAt: DateTime.formatIso(occurredAt),
    };
  };

  const startRun = (
    run: OrchestrationV2Run,
    status: ThreadWatchActiveRunStatus,
    occurredAt: DateTime.Utc,
  ): ThreadWatchEvent => {
    startedRuns.add(run.id);
    announcedRunIds.add(run.id);
    return {
      type: "run_started",
      threadId,
      runId: run.id,
      status,
      providerInstanceId: run.providerInstanceId,
      model: run.modelSelection.model,
      occurredAt: DateTime.formatIso(occurredAt),
    };
  };

  const messageAdded = (
    message: OrchestrationV2ConversationMessage,
    occurredAt: DateTime.Utc,
  ): ThreadWatchEvent => {
    emittedMessages.add(message.id);
    return {
      type: "message_added",
      threadId,
      runId: message.runId,
      messageId: message.id,
      role: messageRole(message),
      text: message.text,
      occurredAt: DateTime.formatIso(occurredAt),
    };
  };

  const isCompletedMessage = (message: OrchestrationV2ConversationMessage) =>
    !message.streaming && (message.text.length > 0 || message.attachments.length > 0);

  const backgroundTaskWaits = (
    providerThread: OrchestrationV2ProviderThread,
    fallbackAt: DateTime.Utc,
  ): Array<ThreadWatchEvent> => {
    const events: Array<ThreadWatchEvent> = [];
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.needsUserAction !== true) continue;
      const waitKey = `background_task:${task.taskId}:${task.needsUserActionAt ?? ""}`;
      if (emittedWaitIds.has(waitKey)) continue;
      emittedWaitIds.add(waitKey);
      events.push({
        type: "waiting_for_input",
        threadId,
        runId: task.runId ?? null,
        requestId: task.taskId,
        kind: "user_input",
        requestKind: "background_task",
        occurredAt: task.needsUserActionAt ?? DateTime.formatIso(fallbackAt),
      });
    }
    return events;
  };

  return (item) => {
    if (item.kind === "snapshot") {
      const isResnapshot = lastSequence >= 0;
      // The server tails from the snapshot's sequence, even when that is below the resumed cursor.
      lastSequence = item.snapshotSequence;
      const { projection } = item;
      const events: Array<ThreadWatchEvent> = [];
      const finishedEvents: Array<ThreadWatchEvent> = [];
      const outageMessages: Array<OrchestrationV2ConversationMessage> = [];
      const activeRunIds = new Set<RunId>();

      const failedCompactionRunIds = new Set<RunId>();
      const idleCompactionMessageIds = new Set<MessageId>();
      let latestUserAuthoredMessageAt: DateTime.Utc | null = null;
      let latestCompletedRunRequestedAt: DateTime.Utc | null = null;

      for (const node of projection.nodes) {
        if (node.runId !== null) nodeRunIds.set(node.id, node.runId);
      }
      for (const turnItem of projection.turnItems) {
        if (turnItem.type === "error") {
          trackErrorItem(turnItem);
        } else if (
          turnItem.type === "compaction" &&
          turnItem.status === "failed" &&
          turnItem.runId !== null
        ) {
          failedCompactionRunIds.add(turnItem.runId);
        }
      }
      for (const message of projection.messages) {
        if (!isResnapshot) {
          initialMaxMessageAt = maxDateTime(initialMaxMessageAt, message.createdAt);
        }
        if (!message.streaming && !emittedMessages.has(message.id)) {
          if (isResnapshot && isCompletedMessage(message)) outageMessages.push(message);
          else emittedMessages.add(message.id);
        }
        if (idleCompactionOf(message) !== undefined) {
          idleCompactionMessageIds.add(message.id);
          continue;
        }
        if (
          message.role === "user" &&
          message.createdBy === "user" &&
          message.scheduledTaskId === undefined
        ) {
          latestUserAuthoredMessageAt = maxDateTime(latestUserAuthoredMessageAt, message.updatedAt);
        }
      }

      const runs = projection.runs.toSorted((left, right) => left.ordinal - right.ordinal);
      for (const run of runs) {
        if (!isResnapshot) {
          initialRunIds.add(run.id);
          initialMaxRunOrdinal = Math.max(initialMaxRunOrdinal, run.ordinal);
        }
        if (
          run.status === "completed" &&
          !(
            run.userMessageId !== null &&
            idleCompactionMessageIds.has(run.userMessageId) &&
            !failedCompactionRunIds.has(run.id)
          )
        ) {
          latestCompletedRunRequestedAt = maxDateTime(
            latestCompletedRunRequestedAt,
            run.requestedAt,
          );
        }
        if (run.output !== undefined) {
          runOutputs.set(run.id, run.output.value);
        }
        if (isTerminalRunStatus(run.status)) {
          // A retry reuses the run id, so a start after the recorded finish is a new execution.
          const finishedAt = finishedRuns.get(run.id);
          if (
            finishedAt !== undefined &&
            run.startedAt !== null &&
            DateTime.isGreaterThan(run.startedAt, finishedAt)
          ) {
            finishedRuns.delete(run.id);
            startedRuns.delete(run.id);
          }
          // On the first snapshot nothing is announced yet, so history stays silent; a resnapshot
          // after a reconnect finishes the runs that ended while the stream was down. A run that
          // both started and ended in the outage is newer than the first snapshot, or was queued in it.
          if (
            isResnapshot &&
            run.startedAt !== null &&
            !startedRuns.has(run.id) &&
            !finishedRuns.has(run.id) &&
            (run.ordinal > initialMaxRunOrdinal || initialRunIds.has(run.id))
          ) {
            events.push(startRun(run, "running", run.startedAt));
          }
          const finished = finishRun(run, run.completedAt ?? run.requestedAt);
          if (finished !== null) finishedEvents.push(finished);
          continue;
        }
        if (isActiveRunStatus(run.status)) {
          activeRunIds.add(run.id);
          if (finishedRuns.has(run.id)) {
            finishedRuns.delete(run.id);
            startedRuns.delete(run.id);
          }
          if (!startedRuns.has(run.id)) {
            events.push(startRun(run, run.status, run.startedAt ?? run.requestedAt));
          }
        }
      }

      // Messages from an outage are newer than the first snapshot or belong to a run this watch announced.
      for (const message of outageMessages) {
        if (
          initialMaxMessageAt === null ||
          DateTime.isGreaterThan(message.createdAt, initialMaxMessageAt) ||
          (message.runId !== null && announcedRunIds.has(message.runId))
        ) {
          events.push(messageAdded(message, message.updatedAt));
        } else {
          emittedMessages.add(message.id);
        }
      }
      events.push(...finishedEvents);
      // The sort is stable, so on a tie a run still starts, then speaks, then finishes.
      events.sort((left, right) => Date.parse(left.occurredAt) - Date.parse(right.occurredAt));

      const requests = projection.runtimeRequests.toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
      );
      for (const request of requests) {
        const kind = waitingInputKind(request.kind);
        if (kind === null) continue;
        if (request.status === "pending") {
          if (!emittedWaitIds.has(request.id)) {
            emittedWaitIds.add(request.id);
            events.push({
              type: "waiting_for_input",
              threadId,
              runId: nodeRunIds.get(request.nodeId) ?? null,
              requestId: request.id,
              kind,
              requestKind: request.kind,
              occurredAt: DateTime.formatIso(request.createdAt),
            });
          }
        } else {
          emittedWaitIds.add(request.id);
        }
      }

      const cards = projection.turnItems
        .filter(isInteractiveCardType)
        .toSorted((left, right) => left.ordinal - right.ordinal);
      for (const card of cards) {
        const cardWaitsOnUser =
          isPendingInteractiveCard(card) &&
          (card.type === "link_request"
            ? linkCardStillAsks(card, latestUserAuthoredMessageAt) &&
              linkCardStillAsks(card, latestCompletedRunRequestedAt)
            : // A feedback card stays answerable after its run ends.
              card.type === "feedback_request" ||
              (card.runId !== null && activeRunIds.has(card.runId)));
        if (cardWaitsOnUser && !emittedWaitIds.has(card.id)) {
          emittedWaitIds.add(card.id);
          events.push({
            type: "waiting_for_input",
            threadId,
            runId: card.runId,
            requestId: card.id,
            kind: "user_input",
            requestKind: card.type,
            occurredAt: DateTime.formatIso(card.startedAt ?? card.updatedAt),
          });
        } else {
          // Stale or already-settled interactive cards stay marked seen so snapshots avoid old prompts.
          emittedWaitIds.add(card.id);
        }
      }

      for (const providerThread of projection.providerThreads) {
        events.push(...backgroundTaskWaits(providerThread, projection.updatedAt));
      }

      return { events, done: false };
    }

    if (item.kind === "unknown-event") {
      lastSequence = Math.max(lastSequence, item.sequence);
      return { events: [], done: false };
    }

    if (item.kind === "synchronized" || item.kind === "text-delta") {
      return { events: [], done: false };
    }

    if (item.sequence <= lastSequence || item.event.threadId !== threadId) {
      return { events: [], done: false };
    }
    lastSequence = item.sequence;

    const { event } = item;
    const events: Array<ThreadWatchEvent> = [];
    let done = false;

    switch (event.type) {
      case "node.updated": {
        if (event.payload.runId !== null) {
          nodeRunIds.set(event.payload.id, event.payload.runId);
        }
        break;
      }
      case "run.output-submitted": {
        runOutputs.set(event.payload.runId, event.payload.output.value);
        break;
      }
      case "run.created":
      case "run.updated": {
        const run = event.payload;
        if (isActiveRunStatus(run.status)) {
          if (finishedRuns.has(run.id)) {
            finishedRuns.delete(run.id);
            startedRuns.delete(run.id);
            forgetRun(run.id);
          }
          if (run.output !== undefined) {
            runOutputs.set(run.id, run.output.value);
          }
          if (!startedRuns.has(run.id)) {
            events.push(startRun(run, run.status, event.occurredAt));
          }
        } else if (isTerminalRunStatus(run.status) && !finishedRuns.has(run.id)) {
          const finished = finishRun(run, run.completedAt ?? event.occurredAt);
          if (finished !== null) events.push(finished);
        } else if (!finishedRuns.has(run.id) && run.output !== undefined) {
          runOutputs.set(run.id, run.output.value);
        }
        break;
      }
      case "message.updated": {
        const message = event.payload;
        if (isCompletedMessage(message) && !emittedMessages.has(message.id)) {
          events.push(messageAdded(message, event.occurredAt));
        }
        break;
      }
      case "runtime-request.updated": {
        const request = event.payload;
        const kind = waitingInputKind(request.kind);
        if (kind !== null) {
          if (request.status === "pending") {
            if (!emittedWaitIds.has(request.id)) {
              emittedWaitIds.add(request.id);
              events.push({
                type: "waiting_for_input",
                threadId,
                runId: event.runId ?? nodeRunIds.get(request.nodeId) ?? null,
                requestId: request.id,
                kind,
                requestKind: request.kind,
                occurredAt: DateTime.formatIso(event.occurredAt),
              });
            }
          } else {
            emittedWaitIds.add(request.id);
          }
        }
        break;
      }
      case "turn-item.updated": {
        const turnItem = event.payload;
        if (turnItem.type === "error") {
          trackErrorItem(turnItem);
        } else if (isPendingInteractiveCard(turnItem) && !emittedWaitIds.has(turnItem.id)) {
          emittedWaitIds.add(turnItem.id);
          events.push({
            type: "waiting_for_input",
            threadId,
            runId: turnItem.runId,
            requestId: turnItem.id,
            kind: "user_input",
            requestKind: turnItem.type,
            occurredAt: DateTime.formatIso(event.occurredAt),
          });
        }
        break;
      }
      case "provider-thread.updated": {
        events.push(...backgroundTaskWaits(event.payload, event.occurredAt));
        break;
      }
      case "thread.deleted": {
        done = true;
        break;
      }
      default:
        break;
    }

    return { events, done };
  };
}

const collapseLineBreaks = (value: string) => value.replaceAll(/\r?\n/g, " ").trim();

export function formatThreadWatchEvent(event: ThreadWatchEvent): string {
  switch (event.type) {
    case "run_started":
      return `${event.occurredAt}  run_started  ${event.runId}  ${event.providerInstanceId}/${event.model}`;
    case "run_finished": {
      const detail = event.error === null ? "" : `  ${collapseLineBreaks(event.error)}`;
      return `${event.occurredAt}  run_finished  ${event.runId}  ${event.status}${detail}`;
    }
    case "message_added": {
      const text = collapseLineBreaks(event.text);
      const detail = text.length === 0 ? "" : `  ${text}`;
      return `${event.occurredAt}  message_added  ${event.role}${detail}`;
    }
    case "waiting_for_input":
      return `${event.occurredAt}  waiting_for_input  ${event.kind}  ${event.requestKind}  ${event.requestId}`;
  }
}

// Node's `ws` client can emit an unhandled error event if interrupted mid-handshake.
const watchWebSocketConstructor = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));

const RESUME_DELAYS = [Duration.millis(250), Duration.millis(500), Duration.seconds(1)] as const;

/**
 * Reopens a dropped stream from the last sequence it delivered. A stream that never delivered
 * a sequence is not reopened, so a bad thread id or a stopped server fails at once.
 */
export function resumingThreadStream<E, R>(
  open: (afterSequence: number | undefined) => Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>,
  canResume: (error: E) => boolean,
): Stream.Stream<OrchestrationV2ThreadStreamItem, E, R> {
  return Stream.suspend(() => {
    let lastSequence: number | undefined;
    let failedResumes = 0;
    const connect = (): Stream.Stream<OrchestrationV2ThreadStreamItem, E, R> =>
      open(lastSequence).pipe(
        Stream.tap((item) =>
          Effect.sync(() => {
            const sequence =
              item.kind === "snapshot"
                ? item.snapshotSequence
                : item.kind === "event" || item.kind === "unknown-event"
                  ? item.sequence
                  : undefined;
            // Only progress resets the backoff, so a stream that resends its snapshot and fails gives up.
            if (sequence !== undefined && (lastSequence === undefined || sequence > lastSequence)) {
              failedResumes = 0;
            }
            // A snapshot can move the cursor back; events only move it forward.
            if (
              sequence !== undefined &&
              (item.kind === "snapshot" || lastSequence === undefined || sequence > lastSequence)
            ) {
              lastSequence = sequence;
            }
          }),
        ),
        Stream.catch((error) => {
          const delay = RESUME_DELAYS[failedResumes];
          if (lastSequence === undefined || delay === undefined || !canResume(error)) {
            return Stream.fail(error);
          }
          failedResumes += 1;
          return Stream.unwrap(Effect.sleep(delay).pipe(Effect.map(connect)));
        }),
      );
    return connect();
  });
}

export function openThreadStream(input: {
  readonly origin: string;
  readonly token: string;
  readonly threadId: ThreadId;
  readonly afterSequence?: number;
}) {
  const socketUrl = new URL("/ws", input.origin);
  socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
  socketUrl.searchParams.set(
    ORCHESTRATION_PROTOCOL_QUERY_PARAM,
    String(ORCHESTRATION_PROTOCOL_VERSION),
  );
  socketUrl.searchParams.set(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");

  const layerSocket = Layer.effect(
    Socket.Socket,
    Effect.gen(function* () {
      return joinSocketFrameParts(yield* Socket.Socket);
    }),
  ).pipe(
    Layer.provide(
      Socket.layerWebSocket(socketUrl.toString(), {
        openTimeout: Duration.seconds(10),
        headers: { authorization: `Bearer ${input.token}` },
      }),
    ),
    Layer.provide(watchWebSocketConstructor),
  );

  const layerProtocol = Layer.effect(
    RpcClient.Protocol,
    RpcClient.makeProtocolSocket({
      pingInterval: Duration.seconds(20),
      pingTimeout: Duration.seconds(15),
      retryTransientErrors: false,
      retryPolicy: Schedule.recurs(0),
    }),
  ).pipe(Layer.provide(Layer.mergeAll(layerSocket, RpcSerialization.layerJson)));

  // A resumed stream already showed the thread, so its failures are stream failures too.
  let delivered = input.afterSequence !== undefined;
  return Stream.unwrap(
    Effect.gen(function* () {
      const protocolContext = yield* Layer.build(layerProtocol);
      const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocolContext));
      return client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
        threadId: input.threadId,
        ...(input.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
        acceptBoundedSnapshot: true,
        // Not acceptDeferredTurns: it leaves out the earlier replies of older runs.
        acceptDeferredWork: true,
        acceptCompactItemBodies: true,
        acceptPrunedOffWindowMessages: true,
      });
    }),
  ).pipe(
    Stream.scoped,
    Stream.tap(() =>
      Effect.sync(() => {
        delivered = true;
      }),
    ),
    Stream.catchTags({
      OrchestrationV2GetThreadProjectionError: (cause) =>
        Stream.fail(
          new ThreadWatchError({
            threadId: input.threadId,
            reason: delivered ? "stream_failed" : "load_failed",
            cause,
          }),
        ),
      EnvironmentAuthorizationError: (cause) =>
        Stream.fail(
          new ThreadWatchError({ threadId: input.threadId, reason: "unauthorized", cause }),
        ),
    }),
    // A server that interrupts the stream (for example on shutdown) sends an interrupt cause.
    // A local interrupt (Ctrl-C, stdout closed) never reaches this handler.
    Stream.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Stream.fail(
            new ThreadWatchError({
              threadId: input.threadId,
              reason: delivered ? "stream_failed" : "load_failed",
              detail: "The server closed the thread stream.",
              cause,
            }),
          )
        : Stream.failCause(cause),
    ),
  );
}
