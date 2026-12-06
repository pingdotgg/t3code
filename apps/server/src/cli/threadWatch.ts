import {
  idleCompactionOf,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  type MessageId,
  type NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
  WsRpcGroup,
} from "@t3tools/contracts";
import {
  joinSocketFrameParts,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@t3tools/shared/socketFrameParts";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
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
  reason: Schema.Literals(["load_failed", "unauthorized"]),
  cause: Schema.Defect(),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.reason === "unauthorized"
      ? `The running T3 Code server refused access to thread ${this.threadId}.`
      : `Could not watch thread ${this.threadId}. Check that the thread exists on this server.`;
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
  const startedRuns = new Set<RunId>();
  const finishedRuns = new Set<RunId>();
  const emittedMessages = new Set<MessageId>();
  const emittedWaitIds = new Set<string>();
  const nodeRunIds = new Map<NodeId, RunId>();
  const runErrors = new Map<RunId, string>();
  const runOutputs = new Map<RunId, Schema.Json>();

  return (item) => {
    if (item.kind === "snapshot") {
      lastSequence = Math.max(lastSequence, item.snapshotSequence);
      const { projection } = item;
      const events: Array<ThreadWatchEvent> = [];
      const activeRunIds = new Set<RunId>();

      const failedCompactionRunIds = new Set<RunId>();
      const idleCompactionMessageIds = new Set<MessageId>();
      let latestUserAuthoredMessageAt: DateTime.Utc | null = null;
      let latestCompletedRunRequestedAt: DateTime.Utc | null = null;

      for (const node of projection.nodes) {
        if (node.runId !== null) nodeRunIds.set(node.id, node.runId);
      }
      for (const turnItem of projection.turnItems) {
        if (
          turnItem.type === "error" &&
          turnItem.status !== "cancelled" &&
          turnItem.runId !== null
        ) {
          runErrors.set(turnItem.runId, turnItem.failure.message);
        } else if (
          turnItem.type === "compaction" &&
          turnItem.status === "failed" &&
          turnItem.runId !== null
        ) {
          failedCompactionRunIds.add(turnItem.runId);
        }
      }
      for (const message of projection.messages) {
        if (!message.streaming) emittedMessages.add(message.id);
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
          startedRuns.add(run.id);
          finishedRuns.add(run.id);
          runErrors.delete(run.id);
          runOutputs.delete(run.id);
          continue;
        }
        if (isActiveRunStatus(run.status)) {
          activeRunIds.add(run.id);
          if (finishedRuns.has(run.id)) {
            finishedRuns.delete(run.id);
            startedRuns.delete(run.id);
          }
          if (!startedRuns.has(run.id)) {
            startedRuns.add(run.id);
            events.push({
              type: "run_started",
              threadId,
              runId: run.id,
              status: run.status,
              providerInstanceId: run.providerInstanceId,
              model: run.modelSelection.model,
              occurredAt: DateTime.formatIso(run.startedAt ?? run.requestedAt),
            });
          }
        }
      }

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
            : card.runId !== null && activeRunIds.has(card.runId));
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
            runErrors.delete(run.id);
            runOutputs.delete(run.id);
          }
          if (run.output !== undefined) {
            runOutputs.set(run.id, run.output.value);
          }
          if (!startedRuns.has(run.id)) {
            startedRuns.add(run.id);
            events.push({
              type: "run_started",
              threadId,
              runId: run.id,
              status: run.status,
              providerInstanceId: run.providerInstanceId,
              model: run.modelSelection.model,
              occurredAt: DateTime.formatIso(event.occurredAt),
            });
          }
        } else if (isTerminalRunStatus(run.status) && !finishedRuns.has(run.id)) {
          startedRuns.add(run.id);
          finishedRuns.add(run.id);
          const error = run.status === "completed" ? null : (runErrors.get(run.id) ?? null);
          const output = run.output?.value ?? runOutputs.get(run.id);
          runErrors.delete(run.id);
          runOutputs.delete(run.id);
          events.push({
            type: "run_finished",
            threadId,
            runId: run.id,
            status: run.status,
            error,
            ...(output === undefined ? {} : { output }),
            occurredAt: DateTime.formatIso(run.completedAt ?? event.occurredAt),
          });
        } else if (!finishedRuns.has(run.id) && run.output !== undefined) {
          runOutputs.set(run.id, run.output.value);
        }
        break;
      }
      case "message.updated": {
        const message = event.payload;
        if (
          !message.streaming &&
          !emittedMessages.has(message.id) &&
          (message.text.length > 0 || message.attachments.length > 0)
        ) {
          emittedMessages.add(message.id);
          events.push({
            type: "message_added",
            threadId,
            runId: message.runId,
            messageId: message.id,
            role: messageRole(message),
            text: message.text,
            occurredAt: DateTime.formatIso(event.occurredAt),
          });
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
        if (turnItem.type === "error" && turnItem.runId !== null) {
          if (turnItem.status === "cancelled") {
            runErrors.delete(turnItem.runId);
          } else {
            runErrors.set(turnItem.runId, turnItem.failure.message);
          }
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

export function openThreadStream(input: {
  readonly origin: string;
  readonly token: string;
  readonly threadId: ThreadId;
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

  return Stream.unwrap(
    Effect.gen(function* () {
      const protocolContext = yield* Layer.build(layerProtocol);
      const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocolContext));
      return client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
        threadId: input.threadId,
        acceptBoundedSnapshot: true,
        acceptDeferredWork: true,
        acceptDeferredTurns: true,
        acceptCompactItemBodies: true,
        acceptPrunedOffWindowMessages: true,
      });
    }),
  ).pipe(
    Stream.scoped,
    Stream.catchTags({
      OrchestrationV2GetThreadProjectionError: (cause) =>
        Stream.fail(
          new ThreadWatchError({ threadId: input.threadId, reason: "load_failed", cause }),
        ),
      EnvironmentAuthorizationError: (cause) =>
        Stream.fail(
          new ThreadWatchError({ threadId: input.threadId, reason: "unauthorized", cause }),
        ),
    }),
  );
}
