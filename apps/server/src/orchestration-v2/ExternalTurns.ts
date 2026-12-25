import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { IdAllocatorV2Derive } from "@t3tools/provider-core/server/IdAllocator";
import type { ExternalProviderTurn } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";

type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

// Store ordinary, already settled runs. They participate in the timeline and handoff cursor,
// but never schedule execution, replay tools, or claim a T3 checkpoint for external work.
export function externalTurnEvents(input: {
  readonly derive: IdAllocatorV2Derive;
  readonly provider: OrchestrationV2ProviderThread;
  readonly previous: OrchestrationV2Run;
  readonly turns: ReadonlyArray<ExternalProviderTurn>;
  readonly runOrdinal: number;
  readonly providerOrdinal: number;
  readonly itemOrdinal: number;
  readonly now: DateTime.Utc;
}) {
  const { derive, provider, previous, now } = input;
  const events: Array<WithoutId<OrchestrationV2DomainEvent>> = [];
  const { threadId, modelSelection } = previous;
  const { driver, providerInstanceId, nativeThreadRef } = provider;
  if (!nativeThreadRef?.nativeId) return events;
  const providerThreadId = provider.id;
  let ordinal = input.runOrdinal;
  let itemOrdinal = input.itemOrdinal;
  let providerOrdinal = input.providerOrdinal;
  // Native timestamps have second precision. Keep a tie with the previous run ordered by
  // ordinal, even when its millisecond completion would otherwise look newer on the next sync.
  let floor = DateTime.toEpochMillis(previous.completedAt ?? previous.requestedAt);
  const ceiling = DateTime.toEpochMillis(now);
  for (const turn of input.turns) {
    const runId = derive.run({ threadId, ordinal });
    const nodeId = derive.rootNode({ runId });
    const attemptId = derive.runAttempt({ runId, attemptOrdinal: 1 });
    // Native item ids may be local to one turn and may repeat across forked threads.
    const key = JSON.stringify([threadId, providerThreadId, turn.id]);
    const providerTurnId = derive.providerTurn({ driver, nativeTurnId: key });
    const end = Math.max(floor, Math.min(ceiling, turn.completedAt ?? ceiling));
    const completedAt = DateTime.makeUnsafe(end);
    const startedAt = DateTime.makeUnsafe(Math.max(floor, Math.min(end, turn.startedAt ?? end)));
    floor = end;
    const settled = { startedAt, completedAt, status: "completed" as const };
    const base = { threadId, runId, nodeId, providerInstanceId, occurredAt: completedAt };
    const messages = turn.messages.map((message, index) => {
      const ref = { driver, nativeItemId: JSON.stringify([key, index, message.id]) };
      return {
        ...message,
        messageId: derive.messageFromProviderItem(ref),
        itemId: derive.turnItemFromProviderItem(ref),
      };
    });
    const first = messages[0];
    if (first?.role !== "user") continue;
    events.push(
      {
        ...base,
        type: "run.created",
        payload: {
          ...settled,
          id: runId,
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: first.messageId,
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          requestedAt: startedAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        ...base,
        type: "run-attempt.created",
        payload: {
          ...settled,
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId,
          nativeThreadId: nativeThreadRef.nativeId,
          reason: "initial",
        },
      },
      {
        ...base,
        type: "node.updated",
        payload: {
          ...settled,
          id: nodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "root_turn",
          countsForRun: true,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
        },
      },
      {
        ...base,
        type: "provider-turn.updated",
        payload: {
          ...settled,
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeThreadRef,
          nativeTurnRef: { driver, nativeId: turn.id, strength: "strong" },
          ordinal: providerOrdinal++,
        },
      },
    );
    for (const message of messages) {
      const { messageId, role, text } = message;
      const at = message === first ? startedAt : completedAt;
      const common = { threadId, runId, nodeId, text, updatedAt: at };
      const item = {
        ...common,
        id: message.itemId,
        messageId,
        providerThreadId,
        providerTurnId,
        parentItemId: null,
        nativeItemRef: { driver, nativeId: message.id, strength: "strong" as const },
        ordinal: itemOrdinal++,
        status: "completed" as const,
        title: null,
        startedAt: at,
        completedAt: at,
      };
      events.push(
        {
          ...base,
          type: "message.updated",
          payload: {
            ...common,
            createdBy: role === "user" ? "user" : "agent",
            creationSource: "provider",
            id: messageId,
            role,
            attachments: [],
            streaming: false,
            createdAt: at,
          },
        },
        {
          ...base,
          type: "turn-item.updated",
          payload:
            role === "user"
              ? {
                  ...item,
                  type: "user_message",
                  createdBy: "user",
                  creationSource: "provider",
                  inputIntent: message === first ? "turn_start" : "steer",
                  attachments: [],
                }
              : { ...item, type: "assistant_message", streaming: false },
        },
      );
    }
    ordinal++;
  }
  if (events.length > 0)
    events.push({
      type: "provider-thread.updated",
      threadId,
      providerInstanceId,
      occurredAt: now,
      payload: { ...provider, lastRunOrdinal: ordinal - 1, updatedAt: now },
    });
  return events;
}
