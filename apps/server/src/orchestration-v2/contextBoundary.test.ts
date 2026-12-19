import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  contextBoundaryOrdinal,
  scheduledRunTaskId,
  turnItemsSinceContextBoundary,
} from "./contextBoundary.ts";

const now = DateTime.makeUnsafe("2026-12-16T00:00:00.000Z");
const instanceId = ProviderInstanceId.make("claude");

function run(
  ordinal: number,
  status: OrchestrationV2Run["status"],
  freshContext?: boolean,
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    threadId: ThreadId.make("thread-1"),
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "claude-haiku-5-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext === undefined ? {} : { freshContext }),
  };
}

describe("contextBoundaryOrdinal", () => {
  it("ignores a /clear run that Edit from here rolled back", () => {
    const projection = {
      runs: [run(1, "rolled_back"), run(2, "rolled_back", true), run(3, "running")],
      turnItems: [],
    };

    assert.strictEqual(contextBoundaryOrdinal(projection), 0);
    assert.strictEqual(turnItemsSinceContextBoundary(projection).boundary, 0);
  });
});

function prompt(
  ordinal: number,
  runId: string | null,
  messageId: string,
  scheduledTaskId: string,
): OrchestrationV2TurnItem {
  return {
    createdBy: "user",
    creationSource: "web",
    id: TurnItemId.make(`item-${ordinal}`),
    threadId: ThreadId.make("thread-1"),
    runId: runId === null ? null : RunId.make(runId),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "user_message",
    messageId: MessageId.make(messageId),
    scheduledTaskId: ScheduledTaskId.make(scheduledTaskId),
    inputIntent: "turn_start",
    text: "",
    attachments: [],
  };
}

describe("scheduledRunTaskId", () => {
  it("prefers the run's earliest prompt over a later steering prompt and its userMessageId row", () => {
    const steered = run(2, "running");
    const turnItems = [
      prompt(1, null, "message-2", "task-by-message"),
      prompt(5, "run-2", "message-2", "task-steering"),
      prompt(3, "run-2", "message-original", "task-original"),
    ];

    assert.strictEqual(scheduledRunTaskId(steered, turnItems), "task-original");
    assert.strictEqual(scheduledRunTaskId(run(3, "running"), turnItems), undefined);
    assert.strictEqual(
      scheduledRunTaskId(run(2, "running"), [prompt(1, null, "message-2", "task-by-message")]),
      "task-by-message",
    );
  });
});
