import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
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

describe("providerThreadsRetiredByCompaction", () => {
  const threadId = ThreadId.make("thread-1");
  const codexInstance = ProviderInstanceId.make("codex");
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project-1"),
    title: "Switch compaction",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "claude-haiku-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const makeProviderThread = (
    id: string,
    provider: ProviderInstanceId,
    lastRunOrdinal: number | null,
    nativeThreadRef: OrchestrationV2ProviderThread["nativeThreadRef"] = null,
  ): OrchestrationV2ProviderThread => ({
    id: ProviderThreadId.make(id),
    driver: ProviderDriverKind.make(provider === codexInstance ? "codex" : "claudeAgent"),
    providerInstanceId: provider,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: lastRunOrdinal === null ? null : 1,
    lastRunOrdinal,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  });
  const compaction = (
    id: string,
    runOrdinal: number,
    providerThreadId: string,
  ): OrchestrationV2TurnItem => ({
    id: TurnItemId.make(id),
    threadId,
    runId: RunId.make(`run-${runOrdinal}`),
    nodeId: null,
    providerThreadId: ProviderThreadId.make(providerThreadId),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: runOrdinal,
    status: "completed",
    title: "Context compacted",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "compaction",
    driver: ProviderDriverKind.make("claudeCode"),
  });

  it("retires an older root provider thread once another provider compacts past it", () => {
    const codexThread = makeProviderThread("pt-codex", codexInstance, 1);
    const claudeThread = makeProviderThread("pt-claude", instanceId, 2);
    const retired = providerThreadsRetiredByCompaction(
      {
        thread,
        providerThreads: [codexThread, claudeThread],
        runs: [run(1, "completed"), run(2, "completed")],
        turnItems: [],
      },
      [compaction("compact-2", 2, "pt-claude")],
    );
    assert.deepEqual([...retired], [codexThread.id]);

    // Scheduled fresh-context runs compact their own side conversation, not the thread's.
    const scheduled = providerThreadsRetiredByCompaction(
      {
        thread,
        providerThreads: [codexThread, claudeThread],
        runs: [run(1, "completed"), run(2, "completed", true)],
        turnItems: [prompt(2, "run-2", "message-2", "task-1")],
      },
      [compaction("compact-2", 2, "pt-claude")],
    );
    assert.deepEqual([...scheduled], []);
  });

  const importedRef = {
    driver: ProviderDriverKind.make("codex"),
    nativeId: "native-imported",
    strength: "strong",
  } as const;

  it("retires imported, forked, or turn-0-rewound roots while leaving pending reservations", () => {
    const imported = makeProviderThread("pt-imported", codexInstance, null, importedRef);
    const pending = makeProviderThread("pt-pending", codexInstance, null);
    const active = makeProviderThread("pt-active", instanceId, 1);
    const retired = providerThreadsRetiredByCompaction(
      {
        thread,
        providerThreads: [imported, pending, active],
        runs: [run(1, "completed")],
        turnItems: [],
      },
      [compaction("compact-1", 1, "pt-active")],
    );
    assert.deepEqual([...retired], [imported.id]);
  });

  it("keeps imported or forked roots when the compaction was rolled back or in a scheduled fresh run", () => {
    const retired = providerThreadsRetiredByCompaction(
      {
        thread,
        providerThreads: [
          makeProviderThread("pt-imported", codexInstance, null, importedRef),
          makeProviderThread("pt-active", instanceId, 2),
        ],
        runs: [run(1, "rolled_back"), run(2, "completed", true)],
        turnItems: [prompt(2, "run-2", "message-2", "task-build")],
      },
      [compaction("compact-1", 1, "pt-active"), compaction("compact-2", 2, "pt-active")],
    );
    assert.deepEqual([...retired], []);
  });
});
