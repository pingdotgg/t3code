import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  OrchestrationV2ContextHandoff,
  ProviderDriverKind,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  historicalMessage,
  historyCost,
  historyResponseItems,
  renderHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import type { ProviderAdapterV2HistoricalContext } from "@t3tools/provider-core/server/ProviderAdapter";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";

const layerTest = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));
// A 16 KB history budget, which the command-history sizes below are chosen around.
const layerSmallBudget = layerTest.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { T3CODE_CONTEXT_HANDOFF_TOKEN_CAP: "4000" } }),
    ),
  ),
);
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const threadId = ThreadId.make("thread:legacy-context");
const targetProviderThreadId = ProviderThreadId.make("provider-thread:target");

function commandItem(
  id: string,
  output: string,
  options: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  const base = importedItem({ role: "assistant", id, text: "", ordinal: 2 });
  return {
    ...base,
    type: "command_execution",
    input: "cat <<'EOF'\nExit code: 77\nCommand: preserve this input\nEOF",
    output,
    exitCode: 0,
    ...options,
    providerThreadId: options.providerThreadId ?? base.providerThreadId ?? null,
  };
}

function prepareHandoff(
  service: ContextHandoffService.ContextHandoffServiceV2Shape,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  mode: "legacy" | "fork" | "provider" = "provider",
) {
  const input = {
    threadId,
    targetRunId: RunId.make("run:target"),
    toProviderThreadId: targetProviderThreadId,
    toProviderInstanceId: ProviderInstanceId.make("codex"),
    items,
    createdAt: now,
  };
  if (mode === "legacy") return service.prepareLegacyImport(input);
  const transfer = {
    ...input,
    transferId: null,
    fromProviderThreadIds: [],
    fromProviderInstanceId: ProviderInstanceId.make("claude"),
    coveredRunOrdinals: { from: 1, to: 1 },
  };
  return mode === "fork"
    ? service.prepareForkDelta({
        ...transfer,
        sourceThreadId: threadId,
        targetThreadId: ThreadId.make("thread:fork-target"),
        deltaItems: items,
      })
    : service.prepareProviderHandoff({ ...transfer, strategy: "full_thread_summary" });
}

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

it.layer(layerSmallBudget)("ContextHandoffService command history", (it) => {
  it.effect.each(["legacy", "fork", "provider"] as const)(
    "preserves complete command output without pressure in %s preparation",
    (mode) =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const output = "HEAD\n" + "界🧪".repeat(400) + "\nTAIL";
        const older = commandItem("older", output);
        const newest = commandItem("newest", "Latest result");
        const handoff = yield* prepareHandoff(service, [older, newest], mode);
        assert.deepEqual(
          handoff.history?.messages.map((message) => message.text),
          [
            `Command: ${older.input}\nExit code: 0\n${output}`,
            `Command: ${newest.input}\nExit code: 0\nLatest result`,
          ],
        );
        assert.equal(handoff.history?.omittedItems, 0);
      }),
  );

  it.effect.each(["legacy", "fork", "provider"] as const)(
    "abbreviates older successful logs before omission in %s preparation",
    (mode) =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const output = "HEAD\n" + '界🧪\u0000\\"🧪'.repeat(5_000) + "\nTAIL";
        const older = commandItem("older", output);
        const newest = commandItem("newest", "Latest result");
        const items = [
          importedItem({
            role: "user",
            id: "constraints",
            text: "Preserve my constraints exactly.\n  Indentation too.",
            ordinal: 1,
          }),
          older,
          newest,
          importedItem({
            role: "assistant",
            id: "answer",
            text: "Latest partial answer.",
            ordinal: 4,
          }),
        ];
        const before = JSON.stringify(items);
        const handoff = yield* prepareHandoff(service, items, mode);
        const prepared = handoff.history!.messages;
        assert.deepEqual(
          prepared.map((message) => message.itemId),
          items.map((item) => item.id),
        );
        const command = prepared[1]!;
        assert.include(command.text, `Command: ${older.input}\nExit code: 0\nHEAD\n`);
        assert.match(command.text, /\[Command output abbreviated: \d+ UTF-8 bytes omitted\./);
        assert.include(
          command.text,
          't3_thread_read({"threadId":"thread:legacy-context","view":"activity","itemId":"turn-item:older","textOffset":0})',
        );
        assert.isTrue(command.text.endsWith("\nTAIL"));
        assert.notInclude(command.text, "\ufffd");
        const outputPreview = command.text.slice(`Command: ${older.input}\nExit code: 0\n`.length);
        const [head, tail] = outputPreview.split(/\n\[Command output abbreviated:[^\n]*\]\n/);
        assert.isAtMost(Buffer.byteLength(head!), 1_024);
        assert.isAtMost(Buffer.byteLength(tail!), 1_024);
        assert.isTrue(output.startsWith(head!));
        assert.isTrue(output.endsWith(tail!));
        assert.isBelow(Buffer.byteLength(command.text), 3_000);
        assert.equal(prepared[0]!.text, items[0]!.type === "user_message" ? items[0]!.text : "");
        assert.equal(prepared[3]!.text, "Latest partial answer.");
        assert.equal(handoff.history!.omittedItems, 0);
        assert.isAtMost(historyCost(prepared, handoff.history!.coverage), 16_000);
        assert.equal(JSON.stringify(items), before);
        assert.include(historicalMessage(older)!.text, output);
        const repeated = yield* prepareHandoff(service, items, mode);
        assert.deepEqual(repeated.history, handoff.history);
      }),
  );

  it.effect.each([
    { status: "completed", exitCode: 1 },
    { status: "completed", exitCode: undefined },
    { status: "failed", exitCode: 0 },
    { status: "running", exitCode: 0 },
    { status: "interrupted", exitCode: 0 },
    { status: "cancelled", exitCode: 0 },
    { status: "completed", exitCode: 0, outputIndicatesFailure: true },
  ] as const)(
    "keeps guarded command outcome $status/$exitCode complete under pressure",
    (options) =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const protectedOutput = "Guarded output\n" + "g".repeat(3_000);
        const guarded = commandItem("guarded", protectedOutput, options);
        const handoff = yield* prepareHandoff(service, [
          commandItem("older", "HEAD" + "x".repeat(30_000) + "TAIL"),
          guarded,
          commandItem("newest", "Newest output"),
        ]);
        const command = handoff.history!.messages.find((message) => message.itemId === guarded.id)!;
        assert.equal(
          command.text,
          `Command: ${guarded.input}\nExit code: ${guarded.exitCode ?? "unknown"}\n${protectedOutput}`,
        );
        assert.notInclude(command.text, "abbreviated");
        assert.equal(handoff.history!.omittedItems, 0);
      }),
  );

  it.effect("omits the newest oversized command whole while retaining older abbreviated work", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const newest = commandItem("newest", "newest".repeat(10_000));
      const handoff = yield* prepareHandoff(service, [
        commandItem("older", "HEAD" + "older".repeat(10_000) + "TAIL"),
        newest,
      ]);
      assert.deepEqual(
        handoff.history!.messages.map((message) => message.itemId),
        [TurnItemId.make("turn-item:older")],
      );
      assert.deepEqual(handoff.history!.omittedItemIds, [newest.id]);
      assert.equal(handoff.history!.omittedItems, 1);
    }),
  );

  it.effect("keeps near-limit output complete when excerpts and their marker would be larger", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const short = commandItem("short", "s".repeat(2_048));
      const nearLimit = commandItem("near-limit", "n".repeat(2_100));
      const nearJsonLimit = commandItem("near-json-limit", "n".repeat(2_294));
      const handoff = yield* prepareHandoff(service, [
        commandItem("older", "x".repeat(30_000)),
        short,
        nearLimit,
        nearJsonLimit,
        commandItem("newest", "Newest output"),
      ]);
      assert.equal(
        handoff.history!.messages[1]!.text,
        `Command: ${short.input}\nExit code: 0\n${short.output}`,
      );
      assert.equal(
        handoff.history!.messages[2]!.text,
        `Command: ${nearLimit.input}\nExit code: 0\n${nearLimit.output}`,
      );
      assert.equal(
        handoff.history!.messages[3]!.text,
        `Command: ${nearJsonLimit.input}\nExit code: 0\n${nearJsonLimit.output}`,
      );
      assert.equal(handoff.history!.omittedItems, 0);
    }),
  );

  it.effect.each([true, false])(
    "delivers prepared abbreviated text once with native injection=%s",
    (native) =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const older = commandItem("older", "HEAD" + "界🧪".repeat(5_000) + "TAIL");
        let durable = yield* prepareHandoff(service, [
          older,
          commandItem("newest", "Newest output"),
        ]);
        const prepared = durable.history!.messages;
        const providerThread = {
          id: targetProviderThreadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("codex"),
            strength: "strong" as const,
            nativeId: "native:target",
          },
          nativeConversationHeadRef: null,
          status: "idle" as const,
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        let injections = 0;
        const input = {
          providerThread,
          budget: 4_500,
          alreadyDeliveredItemIds: new Set<string>(),
          ...(native
            ? {
                inject: (history: ProviderAdapterV2HistoricalContext) =>
                  Effect.sync(() => {
                    injections++;
                    assert.deepEqual(history.messages, prepared);
                    assert.isAtMost(
                      Buffer.byteLength(
                        JSON.stringify(historyResponseItems(history.messages, history.context)),
                      ) + 256,
                      4_500,
                    );
                    assert.isAtMost(
                      Buffer.byteLength(
                        JSON.stringify(renderHistory(history.messages, history.context)),
                      ) + 256,
                      4_500,
                    );
                    return true;
                  }),
              }
            : {}),
          persist: (value: OrchestrationV2ContextHandoff) =>
            Effect.sync(() => {
              durable = value;
            }),
        };
        const delivery = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
        if (!native) {
          assert.include(delivery.context, prepared[0]!.text);
          assert.isAtMost(Buffer.byteLength(JSON.stringify(delivery.context)) + 256, 4_500);
        }
        yield* delivery.delivered;
        assert.equal(durable.delivery!.status, native ? "injected" : "inline");
        assert.deepEqual(
          durable.delivery!.itemIds,
          prepared.map((message) => message.itemId),
        );
        assert.deepEqual(durable.delivery!.omittedItemIds, []);
        assert.deepEqual(durable.history!.messages, prepared);
        const retry = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
        assert.equal(retry.context, "");
        assert.equal(injections, native ? 1 : 0);
        assert.include(historicalMessage(older)!.text, older.output!);
      }),
  );
});

it.layer(layerTest)("ContextHandoffService token cap", (it) => {
  it.effect("retains a long reply within the configured token cap", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const replyText = "Detailed plan.\n".repeat(1_400);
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
        items: [
          importedItem({ role: "user", id: "request", text: "Write a plan", ordinal: 1 }),
          importedItem({ role: "assistant", id: "long-reply", text: replyText, ordinal: 2 }),
        ],
      });
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        ["Write a plan", replyText],
      );
      assert.equal(handoff.history?.omittedItems, 0);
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
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed(
        (threadId === clearAncestorId
          ? {
              thread: clearThread(clearAncestorId, null),
              runs: [clearRun(clearAncestorRunId, clearAncestorId, 1)],
              attempts: [],
              turnItems: [
                clearUserItem("anc", clearAncestorId, clearAncestorRunId, "ancestor history", 1),
              ],
            }
          : {
              thread: sourceThread,
              runs: sourceRuns,
              attempts: [],
              turnItems: sourceItems,
            }) as never,
      ),
  };
  const items = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
    { thread: sourceThread, runs: sourceRuns, attempts: [] } as never,
    sourceRuns.at(-1)!,
    fork,
  );
  return items.map((item) => (item.type === "user_message" ? item.text : ""));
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
