import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ComposerContextId,
  ContextTransferId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";

const layerTest = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "agentvela-handoff-" })),
  Layer.provide(NodeServices.layer),
);

function importedItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:legacy-context"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it.layer(layerTest)("ContextHandoffService legacy import", (it) => {
  it.effect("prepares imported history for the first native v2 turn", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "one", text: "What did we decide?", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "two",
            text: "We decided to keep the migration lightweight.",
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.equal(handoff.strategy, "manual_context");
      assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
      assert.include(handoff.summaryText, "What did we decide?");
      assert.include(handoff.summaryText, "keep the migration lightweight");
    }),
  );

  it.effect("preserves role attribution when truncating imported history", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "user",
            id: "long",
            text: `${"x".repeat(35_000)} retained final words`,
            ordinal: 1,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... retained final words");
      assert.notMatch(handoff.summaryText, /\n+x+ retained final words/);
    }),
  );

  it.effect("retains the newest oversized import even when it has no whitespace", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "assistant",
            id: "older",
            text: "older message",
            ordinal: 1,
          }),
          importedItem({
            role: "user",
            id: "long-single-token",
            text: `${"🧪".repeat(20_000)}LATEST_SINGLE_TOKEN`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(
        handoff.history?.omittedItemIds ?? [],
        TurnItemId.make("turn-item:long-single-token"),
      );
      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... ");
      assert.include(handoff.summaryText, "LATEST_SINGLE_TOKEN");
      assert.notInclude(handoff.summaryText, "\ufffd");
    }),
  );
});

it.layer(layerTest)("ContextHandoffService token cap", (it) => {
  it.effect("keeps a long answer and its Reply link within the token cap", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const replyText = "Detailed plan.\n".repeat(1_400);
      const answer = importedItem({
        role: "assistant",
        id: "long-reply",
        text: replyText,
        ordinal: 2,
      });
      const reply = importedItem({
        role: "user",
        id: "reply",
        text: "[Plan](t3-context://v1/response/plan) Use that.",
        ordinal: 3,
      });
      if (reply.type !== "user_message") return assert.fail("Expected a user message");
      const response = {
        version: 1,
        kind: "response",
        contextId: ComposerContextId.make("plan"),
        label: "Plan",
        itemId: answer.id,
        citation: {
          version: 1,
          environmentId: EnvironmentId.make("local"),
          threadId: answer.threadId,
          messageId: MessageId.make("message:long-reply"),
          text: "Detailed plan.",
          start: 0,
          end: 14,
          prefix: "",
          suffix: "",
        },
      } as const;
      const removed = { ...response, contextId: ComposerContextId.make("removed") };
      const items = [
        importedItem({ role: "user", id: "request", text: "Write a plan", ordinal: 1 }),
        answer,
        { ...reply, context: { version: 1, records: [response, removed] } as const },
      ];
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:handoff"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("claude"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        strategy: "full_thread_summary",
        items,
      });
      const mergeBack = yield* service.prepareForkDelta({
        sourceThreadId: ThreadId.make("thread:legacy-context"),
        targetThreadId: ThreadId.make("thread:parent"),
        targetRunId: RunId.make("run:merge-back"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        deltaItems: items,
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });
      const expected = [
        "Write a plan",
        replyText,
        reply.text +
          '\n[Reply plan: t3_thread_read({"threadId":"thread:legacy-context","environmentId":"local","itemId":"turn-item:long-reply"})]',
      ];
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        expected,
      );
      assert.deepEqual(
        mergeBack.history?.messages.map((message) => message.text),
        expected,
      );
      assert.equal(handoff.history?.omittedItems, 0);
    }),
  );

  it.effect(
    "preserves attached Thread context sources across provider handoff and fork delta",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const attachedThreadId = ThreadId.make(
          "mcp:launch:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        );
        const contextId = ComposerContextId.make(
          "thread_mcp-launch-0123456789abcdef0123456789abcd-1a2b3c4d5e6f7890",
        );
        const followUp = importedItem({
          role: "user",
          id: "attached-thread",
          text: `Coordinate with [Example attached thread](t3-context://v1/thread/${contextId}).`,
          ordinal: 1,
        });
        if (followUp.type !== "user_message") return assert.fail("Expected a user message");
        const attached = {
          version: 1,
          kind: "thread",
          contextId,
          label: "Example attached thread",
          environmentId: EnvironmentId.make("env-remote"),
          threadId: attachedThreadId,
          title: "Example attached thread",
        } as const;
        const unreferenced = {
          ...attached,
          contextId: ComposerContextId.make("thread_removed"),
          threadId: ThreadId.make("thread:removed"),
        } as const;
        const items = [
          {
            ...followUp,
            context: { version: 1, records: [attached, attached, unreferenced] } as const,
          },
        ];
        const handoff = yield* service.prepareProviderHandoff({
          threadId: ThreadId.make("thread:legacy-context"),
          targetRunId: RunId.make("run:handoff-thread-context"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
          toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("antigravity"),
          coveredRunOrdinals: { from: 1, to: 1 },
          createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
          strategy: "full_thread_summary",
          items,
        });
        const mergeBack = yield* service.prepareForkDelta({
          sourceThreadId: ThreadId.make("thread:legacy-context"),
          targetThreadId: ThreadId.make("thread:parent"),
          targetRunId: RunId.make("run:merge-back-thread-context"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
          toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("codex"),
          coveredRunOrdinals: { from: 1, to: 1 },
          deltaItems: items,
          createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        });
        const expected = [
          followUp.text +
            `\n[Thread ${contextId}: t3_thread_read({"threadId":"${attachedThreadId}","environmentId":"env-remote"})]`,
        ];
        assert.deepEqual(
          handoff.history?.messages.map((message) => message.text),
          expected,
        );
        assert.deepEqual(
          mergeBack.history?.messages.map((message) => message.text),
          expected,
        );
        assert.include(handoff.summaryText, expected[0]!);
      }),
  );

  it.effect("keeps the file path of pasted text across a provider handoff and fork delta", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const pasted = importedItem({
        role: "user",
        id: "pasted-text",
        text: "Summarize the attached log.",
        ordinal: 1,
      });
      if (pasted.type !== "user_message") return assert.fail("Expected a user message");
      const attachment = {
        type: "file",
        id: "thread-legacy-context-00000000-0000-4000-8000-000000000001",
        name: "pasted-text.txt",
        mimeType: "text/plain",
        sizeBytes: 12,
      } as const;
      const items = [
        {
          ...pasted,
          attachments: [
            { ...attachment, source: { _tag: "pasted-text" } } as const,
            { ...attachment, id: "thread-legacy-context-00000000-0000-4000-8000-000000000002" },
          ],
        },
      ];
      const shared = {
        targetRunId: RunId.make("run:handoff-pasted-text"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("antigravity"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      };
      const handoff = yield* service.prepareProviderHandoff({
        ...shared,
        threadId: ThreadId.make("thread:legacy-context"),
        strategy: "full_thread_summary",
        items,
      });
      const mergeBack = yield* service.prepareForkDelta({
        ...shared,
        sourceThreadId: ThreadId.make("thread:legacy-context"),
        targetThreadId: ThreadId.make("thread:parent"),
        deltaItems: items,
      });
      for (const prepared of [handoff, mergeBack]) {
        const text = prepared.history?.messages[0]?.text ?? "";
        assert.match(
          text,
          /^Summarize the attached log\.\n\[Pasted text: \{"path":"[^"]*\/attachments\/[^"]*000000000001\.txt"\}\]$/,
        );
      }
    }),
  );
});

it.effect("caps the side chat context block without summarizing discarded parent history", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:side-chat-parent");
    let summarizedItems = 0;
    const parentItems = Array.from({ length: 60 }, (_, index) => ({
      ...importedItem({
        role: index % 2 === 0 ? "user" : "assistant",
        id: `parent-${index}`,
        text: `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`,
        ordinal: index,
      }),
      get text() {
        summarizedItems++;
        return `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`;
      },
    }));
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const handoff = yield* service.prepareSideChatContext({
      parentThreadId,
      threadId: ThreadId.make("thread:side-chat"),
      targetRunId: RunId.make("run:side-chat"),
      transferId: ContextTransferId.make("transfer:side-chat"),
      toProviderThreadId: ProviderThreadId.make("provider-thread:side-chat"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      coveredRunOrdinals: { from: 1, to: 1 },
      parentItems,
      createdAt: DateTime.makeUnsafe(0),
    });
    const context = handoff.summaryText;
    assert.isBelow(summarizedItems, parentItems.length);

    assert.include(context, "- Earlier items truncated.");
    assert.notInclude(context, "item-0 ");
    assert.include(context, "- Assistant: item-59 ");
    assert.isAtMost(context.length, 8_000);
    assert.isTrue(context.isWellFormed());
    assert.isTrue(
      context.endsWith(
        `Use t3_thread_read on thread ${parentThreadId} to see the main thread's live state.`,
      ),
    );

    const framingOnly = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [],
    });
    assert.isTrue(framingOnly.startsWith("You are in a side chat beside the main thread."));
    assert.notInclude(framingOnly, "Main thread activity");

    const multiFilePatch = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [
        {
          id: TurnItemId.make("turn-item:patch"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 60,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          type: "file_change",
          fileName: "src/a.ts",
          changes: [
            { operation: "update", path: "src/a.ts" },
            { operation: "add", path: "src/b.ts" },
            { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
          ],
        },
      ],
    });
    assert.include(multiFilePatch, "- File change: src/a.ts, src/b.ts, src/new.ts");
  }).pipe(Effect.provide(layerTest)),
);

it("covers the run range of a very long delta", () => {
  const runs = [
    { id: RunId.make("run:long-delta-early"), ordinal: 2 },
    { id: RunId.make("run:long-delta-late"), ordinal: 5 },
  ];
  const items = Array.from({ length: 150_000 }, (_, index) => ({
    runId: runs[index % 2]!.id,
  }));

  assert.deepEqual(
    ContextHandoffService.visibleDeltaRunOrdinals({ runs }, [...items, { runId: null }]),
    { from: 2, to: 5 },
  );
});

it.effect("inherited history stops at a missing fork ancestor", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const threadId = ThreadId.make("thread:fork-of-missing");
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:fork-of-missing"),
      title: "Fork of a missing thread",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: {
        type: "run",
        threadId: ThreadId.make("thread:missing-ancestor"),
        runId: RunId.make("run:missing-ancestor"),
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      deletedAt: null,
    };
    const items = yield* ContextHandoffService.readInheritedHandoffItems(
      {
        getBoundedHandoffItems: () => Effect.succeed([]),
        getForkSourceRunIds: () => Effect.succeed([]),
        getThreadRecords: (missing) =>
          Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: missing })),
      },
      thread,
    );
    assert.deepEqual(items, []);
  }),
);

const clearNow = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const clearAncestorId = ThreadId.make("thread:ancestor-before-clear");
const clearSourceId = ThreadId.make("thread:source-with-clear");
const clearAncestorRunId = RunId.make("run:ancestor-1");

function clearRun(id: RunId, threadId: ThreadId, ordinal: number, freshContext?: boolean) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providerThreadId: ProviderThreadId.make(`pt:${id}`),
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: null as never,
    activeAttemptId: null,
    status: "completed" as const,
    queuePosition: null,
    requestedAt: clearNow,
    startedAt: clearNow,
    completedAt: clearNow,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext ? { freshContext: true } : {}),
  };
}

function clearUserItem(
  id: string,
  threadId: ThreadId,
  runId: RunId,
  text: string,
  ordinal: number,
  scheduledTaskId?: string,
) {
  return {
    ...importedItem({ role: "user", id, text, ordinal }),
    threadId,
    runId,
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
  } as OrchestrationV2TurnItem;
}

function clearThread(
  id: ThreadId,
  forkedFrom: OrchestrationV2AppThread["forkedFrom"],
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:clear-fork"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: clearAncestorId },
    forkedFrom,
    createdAt: clearNow,
    updatedAt: clearNow,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    deletedAt: null,
  };
}

/** Portable fork history of a source forked from an ancestor, through its last run. */
const readClearFork = Effect.fn(function* (
  sourceRuns: ReadonlyArray<ReturnType<typeof clearRun>>,
  sourceItems: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const sourceThread = clearThread(clearSourceId, {
    type: "run",
    threadId: clearAncestorId,
    runId: clearAncestorRunId,
  });
  const fork = clearThread(ThreadId.make("thread:clear-fork"), {
    type: "run",
    threadId: clearSourceId,
    runId: sourceRuns.at(-1)!.id,
  });
  const store = {
    getForkSourceRunIds: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearSourceId ? [clearAncestorRunId] : sourceRuns.map((run) => run.id),
      ),
    getBoundedHandoffItems: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearAncestorId
          ? [clearUserItem("anc", clearAncestorId, clearAncestorRunId, "ancestor history", 1)]
          : sourceItems,
      ),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed(
        (threadId === clearAncestorId
          ? {
              thread: clearThread(clearAncestorId, null),
              runs: [clearRun(clearAncestorRunId, clearAncestorId, 1)],
              attempts: [],
            }
          : {
              thread: sourceThread,
              runs: sourceRuns,
              attempts: [],
            }) as never,
      ),
  };
  const items = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
    { thread: sourceThread, runs: sourceRuns, attempts: [] } as never,
    sourceRuns.at(-1)!,
    fork,
  );
  return items.map((item) => ("type" in item && item.type === "user_message" ? item.text : ""));
});

it.effect("portable fork history stops at /clear (freshContext) and drops ancestor history", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const clear = RunId.make("run:source-2-clear");
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), clearRun(clear, clearSourceId, 2, true)],
      [
        clearUserItem("old", clearSourceId, before, "before clear", 1),
        clearUserItem("new", clearSourceId, clear, "after clear", 2),
      ],
    );
    assert.deepEqual(texts, ["after clear"]);
  }),
);

it.effect("portable fork history keeps history past a restarted scheduled fresh run", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const scheduled = RunId.make("run:source-2-scheduled");
    const after = RunId.make("run:source-3");
    // A steering restart points userMessageId at the steer, which carries no scheduledTaskId.
    const scheduledRun = {
      ...clearRun(scheduled, clearSourceId, 2, true),
      userMessageId: MessageId.make("message:steer"),
    };
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), scheduledRun, clearRun(after, clearSourceId, 3)],
      [
        clearUserItem("old", clearSourceId, before, "before schedule", 1),
        clearUserItem("sched", clearSourceId, scheduled, "scheduled prompt", 2, "task-1"),
        clearUserItem("steer", clearSourceId, scheduled, "steer", 3),
        clearUserItem("new", clearSourceId, after, "after schedule", 4),
      ],
    );
    assert.deepEqual(texts, [
      "ancestor history",
      "before schedule",
      "scheduled prompt",
      "steer",
      "after schedule",
    ]);
  }),
);

it.effect(
  "preserves inherited parent history for side chats and forks promoted from side chats even after parent rewind",
  () =>
    Effect.gen(function* () {
      const parentId = ThreadId.make("thread:side-chat-parent-history");
      const sideId = ThreadId.make("thread:side-chat-child-history");
      const promotedId = ThreadId.make("thread:side-chat-promoted-history");
      const parentRun1 = RunId.make("run:parent-1");
      const parentRun2 = RunId.make("run:parent-2-rewound");
      const sideRun1 = RunId.make("run:side-1");

      const parentThread = clearThread(parentId, null);
      const sideThread: OrchestrationV2AppThread = {
        ...clearThread(sideId, {
          type: "run",
          threadId: parentId,
          runId: parentRun2,
        }),
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "fork",
          rootThreadId: parentId,
          sideChat: true,
        },
      };
      const promotedThread = clearThread(promotedId, {
        type: "run",
        threadId: sideId,
        runId: sideRun1,
      });

      const parentRuns = [
        clearRun(parentRun1, parentId, 1),
        {
          ...clearRun(parentRun2, parentId, 2),
          status: "rolled_back" as const,
        },
      ];
      const sideRuns = [clearRun(sideRun1, sideId, 1)];
      const store = {
        getForkSourceRunIds: (threadId: ThreadId) =>
          Effect.succeed(
            threadId === sideId
              ? [parentRun1, parentRun2]
              : threadId === promotedId
                ? [sideRun1]
                : [],
          ),
        getBoundedHandoffItems: (threadId: ThreadId) =>
          Effect.succeed(
            threadId === parentId
              ? [
                  clearUserItem("p1", parentId, parentRun1, "PARENT_DECISION_ALPHA", 1),
                  clearUserItem("p2", parentId, parentRun2, "PARENT_TURN_TWO", 2),
                ]
              : threadId === sideId
                ? [clearUserItem("s1", sideId, sideRun1, "SIDE_ANSWER_BETA", 1)]
                : [],
          ),
        getThreadRecords: (threadId: ThreadId) =>
          Effect.succeed(
            (threadId === parentId
              ? { thread: parentThread, runs: parentRuns, attempts: [] }
              : { thread: sideThread, runs: sideRuns, attempts: [] }) as never,
          ),
      };

      const sideInherited = yield* ContextHandoffService.readInheritedHandoffItems(
        store as never,
        sideThread,
      );
      assert.deepEqual(
        sideInherited.map((item) =>
          "type" in item && item.type === "user_message" ? item.text : "",
        ),
        ["PARENT_DECISION_ALPHA", "PARENT_TURN_TWO"],
      );

      const promotedInherited = yield* ContextHandoffService.readInheritedHandoffItems(
        store as never,
        promotedThread,
      );
      assert.deepEqual(
        promotedInherited.map((item) =>
          "type" in item && item.type === "user_message" ? item.text : "",
        ),
        ["PARENT_DECISION_ALPHA", "PARENT_TURN_TWO", "SIDE_ANSWER_BETA"],
      );

      const promotedForkItems = yield* ContextHandoffService.readForkHistoryItems(
        store as never,
        { thread: sideThread, runs: sideRuns, attempts: [] } as never,
        sideRuns[0]!,
        promotedThread,
      );
      assert.deepEqual(
        promotedForkItems.map((item) =>
          "type" in item && item.type === "user_message" ? item.text : "",
        ),
        ["PARENT_DECISION_ALPHA", "PARENT_TURN_TWO", "SIDE_ANSWER_BETA"],
      );
    }),
);

it.layer(layerTest)("ContextHandoffService command output truncation", (it) => {
  it.effect(
    "caps oversized command output with [truncated] and strips split leading surrogates",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const now = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
        const runId = RunId.make("run:source");
        // Put a surrogate pair right across the -2000 cut boundary (`🚀` = \uD83D\uDE80).
        const tailBody = "a".repeat(1_999);
        const oversizedOutput = `prefix-that-gets-dropped-🚀${tailBody}`;
        const cmdItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("turn-item:cmd-1"),
          threadId: ThreadId.make("thread:handoff"),
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "command_execution",
          status: "completed",
          title: "run tests",
          input: "vp test run",
          output: oversizedOutput,
          exitCode: 1,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };

        const handoff = yield* service.prepareProviderHandoff({
          threadId: ThreadId.make("thread:handoff"),
          targetRunId: RunId.make("run:target"),
          transferId: ContextTransferId.make("transfer:1"),
          fromProviderThreadIds: [ProviderThreadId.make("pt:from")],
          toProviderThreadId: ProviderThreadId.make("pt:to"),
          fromProviderInstanceId: ProviderInstanceId.make("claude"),
          toProviderInstanceId: ProviderInstanceId.make("codex"),
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
          items: [cmdItem],
          createdAt: now,
        });

        const body = handoff.history?.messages[0]?.text ?? "";
        assert.include(body, "[truncated]\n" + tailBody);
        assert.notInclude(body, "prefix-that-gets-dropped");
        assert.notMatch(body, /[\uDC00-\uDFFF]/u);
      }),
  );

  it.effect("counts history too old to fit by its run instead of listing every item", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const runId = RunId.make("run:source");
      const unread = (id: string, ordinal: number, itemRunId: RunId | null = runId) => ({
        id: TurnItemId.make(id),
        runId: itemRunId,
        ordinal,
        unread: true as const,
      });
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:target"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("pt:from")],
        toProviderThreadId: ProviderThreadId.make("pt:to"),
        fromProviderInstanceId: ProviderInstanceId.make("claude"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "full_thread_summary",
        items: [
          unread("imported", 0, null),
          unread("first", 1),
          unread("second", 2),
          importedItem({ role: "user", id: "kept", text: "KEPT", ordinal: 3 }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        ["KEPT"],
      );
      assert.equal(handoff.history?.omittedItems, 3);
      assert.deepEqual(handoff.history?.omittedRuns, [{ runId, throughOrdinal: 2 }]);
      assert.include(handoff.summaryText, "3");
    }),
  );
});
