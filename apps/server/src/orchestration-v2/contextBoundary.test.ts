import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  contextBoundaryOrdinal,
  providerThreadsRetiredByCompaction,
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

const threadId = ThreadId.make("thread-1");
const driver = ProviderDriverKind.make("claudeAgent");

function providerThread(
  id: string,
  lastRunOrdinal: number | null,
  nativeId: string | null,
): OrchestrationV2ProviderThread {
  return {
    id: ProviderThreadId.make(id),
    driver,
    providerInstanceId: instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: nativeId === null ? null : { driver, nativeId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: lastRunOrdinal,
    lastRunOrdinal,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
}

function compaction(ordinal: number, providerThreadId: string): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`compaction-${ordinal}`),
    threadId,
    runId: RunId.make(`run-${ordinal}`),
    nodeId: null,
    providerThreadId: ProviderThreadId.make(providerThreadId),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "compaction",
    driver,
  };
}

describe("providerThreadsRetiredByCompaction", () => {
  it("retires imported, forked, or turn-0-rewound roots while leaving pending reservations", () => {
    const imported = providerThread("imported", null, "native-imported");
    const pending = providerThread("pending", null, null);
    const active = providerThread("active", 1, "native-active");
    const retired = providerThreadsRetiredByCompaction(
      {
        thread: { id: threadId } as OrchestrationV2ThreadProjection["thread"],
        providerThreads: [imported, pending, active],
        runs: [run(1, "completed")],
        turnItems: [],
      },
      [compaction(1, "active")],
    );

    assert.deepStrictEqual([...retired], [imported.id]);
  });

  it("keeps imported or forked roots when the compaction was rolled back or in a scheduled fresh run", () => {
    const imported = providerThread("imported", null, "native-imported");
    const active = providerThread("active", 2, "native-active");
    const retired = providerThreadsRetiredByCompaction(
      {
        thread: { id: threadId } as OrchestrationV2ThreadProjection["thread"],
        providerThreads: [imported, active],
        runs: [run(1, "rolled_back"), run(2, "completed", true)],
        turnItems: [prompt(2, "run-2", "message-2", "task-build")],
      },
      [compaction(1, "active"), compaction(2, "active")],
    );

    assert.strictEqual(retired.size, 0);
  });
});
