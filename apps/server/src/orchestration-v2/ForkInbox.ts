import {
  forkInboxRequestId,
  NodeId,
  TurnItemId,
  type ForkInboxSnooze,
  type ForkInboxCommand,
  type ForkInboxQuestion,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

// Answers are keyed by question id. Changing it on revision rejects stale submissions
// even on clients that predate the Inbox.
function question(input: typeof ForkInboxQuestion.Type, revision: number) {
  const { context, signInInstanceId, ...fields } = input;
  return {
    ...fields,
    ...(signInInstanceId ? { forkSignInInstanceId: signInInstanceId } : {}),
    id: `decision-${revision}`,
    forkContext: context,
    forkRevision: revision,
  };
}

// Snoozing changes presentation only. The original request and its revision stay answerable.
export const snoozeInbox = Effect.fn("ForkInbox.snooze")(function* (
  command: ForkInboxSnooze,
  store: Pick<ProjectionStoreV2Shape, "getRuntimeResponseContext">,
) {
  const { threadId, requestId, revision, snoozedUntil } = command;
  const { node, item, request } = yield* store.getRuntimeResponseContext(threadId, requestId);
  if (
    !node ||
    node.threadId !== threadId ||
    request?.status !== "pending" ||
    request.responseCapability.type !== "message" ||
    item?.type !== "user_input_request" ||
    item.threadId !== threadId ||
    item.requestId !== requestId ||
    !requestId.startsWith("fork:inbox:") ||
    item.questions.length !== 1 ||
    item.questions[0]?.forkRevision !== revision
  )
    return yield* Effect.fail("This question changed or closed. Check the current revision.");
  const now = yield* DateTime.now;
  return {
    type: "turn-item.updated" as const,
    threadId,
    nodeId: node.id,
    ...(node.runId ? { runId: node.runId } : {}),
    occurredAt: now,
    payload: {
      ...item,
      questions: [{ ...item.questions[0], forkSnoozedUntil: snoozedUntil }],
      updatedAt: now,
    },
  };
});

export const recordInbox = Effect.fn("ForkInbox.record")(function* (
  command: ForkInboxCommand,
  store: Pick<
    ProjectionStoreV2Shape,
    "getRunningTurnContext" | "getRuntimeResponseContext" | "getNextTurnItemOrdinal"
  >,
) {
  const { threadId, change } = command;
  const { run, providerThread, providerTurn } = yield* store.getRunningTurnContext(threadId);
  if (
    !run?.rootNodeId ||
    !providerTurn ||
    !providerThread ||
    providerThread.providerSessionId !== command.session
  ) {
    return yield* Effect.fail("The requesting session is no longer running.");
  }
  const now = yield* DateTime.now;
  const events: Omit<OrchestrationV2DomainEvent, "id">[] = [];
  function record(
    node: OrchestrationV2ExecutionNode,
    request: OrchestrationV2RuntimeRequest,
    item: OrchestrationV2TurnItem,
  ) {
    const base = {
      threadId,
      nodeId: node.id,
      ...(node.runId ? { runId: node.runId } : {}),
      occurredAt: now,
    };
    events.push(
      { ...base, type: "node.updated", payload: node },
      { ...base, type: "turn-item.updated", payload: item },
      { ...base, type: "runtime-request.updated", payload: request },
    );
  }
  if (change.type === "update") {
    const { request, node, item } = yield* store.getRuntimeResponseContext(
      threadId,
      change.requestId,
    );
    if (
      !node ||
      node.threadId !== threadId ||
      request?.status !== "pending" ||
      request.responseCapability.type !== "message" ||
      item?.type !== "user_input_request" ||
      item.requestId !== change.requestId ||
      !item.requestId.startsWith("fork:inbox:") ||
      item.questions[0]?.forkRevision !== change.revision
    ) {
      return yield* Effect.fail("Question changed or closed. List open requests before updating.");
    }
    if (change.replacement && !change.withdrawReason) {
      events.push({
        type: "turn-item.updated",
        threadId,
        nodeId: node.id,
        ...(node.runId ? { runId: node.runId } : {}),
        occurredAt: now,
        payload: {
          ...item,
          forkPriorQuestions: [...(item.forkPriorQuestions ?? []), item.questions[0]],
          questions: [question(change.replacement, change.revision + 1)],
          updatedAt: now,
        },
      });
    } else if (change.withdrawReason && !change.replacement) {
      record(
        { ...node, status: "cancelled", completedAt: now },
        { ...request, status: "cancelled", resolvedAt: now },
        {
          ...item,
          status: "cancelled",
          title: change.withdrawReason,
          updatedAt: now,
          completedAt: now,
        },
      );
    } else return yield* Effect.fail("Supply a replacement or withdrawal reason.");
    return events;
  }

  const ordinal = yield* store.getNextTurnItemOrdinal(threadId);
  for (const [index, input] of change.questions.entries()) {
    const requestId = forkInboxRequestId(command.commandId, index);
    const nodeId = NodeId.make(`node:${requestId}`);
    const shared = {
      threadId,
      runId: run.id,
      providerThreadId: providerThread.id,
      providerTurnId: providerTurn.id,
      nativeItemRef: null,
      startedAt: now,
      completedAt: null,
      status: "waiting" as const,
    };
    record(
      {
        ...shared,
        id: nodeId,
        parentNodeId: run.rootNodeId,
        rootNodeId: run.rootNodeId,
        kind: "user_input_request",
        countsForRun: false,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
      },
      {
        id: requestId,
        nodeId,
        providerTurnId: providerTurn.id,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
      },
      {
        ...shared,
        id: TurnItemId.make(`item:${requestId}`),
        nodeId,
        parentItemId: null,
        ordinal: ordinal + index,
        title: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [question(input, 1)],
        responseMode: "message",
      },
    );
  }
  return events;
});
