import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { handoffBudget } from "@t3tools/provider-core/server/handoffBudget";
import { makeProviderThread } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";

const makeLayerTest = (env: Record<string, string> = {}) =>
  Layer.fresh(ContextHandoffService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-" }),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
    Layer.provide(NodeCrypto.layerSecureRandom),
    Layer.provide(NodeServices.layer),
  );

const layerTest = makeLayerTest();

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

  it.effect("drops older turns once a newer turn is truncated", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "older", text: "OLDER_TURN", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "truncated",
            text: `${"x".repeat(35_000)} final words`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(handoff.summaryText, "Assistant:\n... final words");
      assert.notInclude(handoff.summaryText, "OLDER_TURN");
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
    "retains an 80 KB reply and keeps per-message excerpts deliverable when the token cap is raised",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
        const threadId = ThreadId.make("thread:legacy-context");
        const targetThread = makeProviderThread(
          threadId,
          ProviderThreadId.make("provider-thread:target"),
          now,
        );
        const raisedLayer = makeLayerTest({ T3CODE_CONTEXT_HANDOFF_TOKEN_CAP: "32000" });
        const prepare = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
          Effect.gen(function* () {
            const service = yield* ContextHandoffService.ContextHandoffServiceV2;
            return yield* service.prepareProviderHandoff({
              threadId,
              targetRunId: RunId.make("run:handoff-large-cap"),
              transferId: null,
              fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
              toProviderThreadId: targetThread.id,
              fromProviderInstanceId: ProviderInstanceId.make("codex"),
              toProviderInstanceId: ProviderInstanceId.make("claude"),
              coveredRunOrdinals: { from: 1, to: 1 },
              createdAt: now,
              strategy: "full_thread_summary",
              items,
            });
          });

        const replyText = "Detailed plan.\n".repeat(5_500);
        const longReplyItems = [
          importedItem({ role: "user", id: "request", text: "Write a plan", ordinal: 1 }),
          importedItem({ role: "assistant", id: "oversized-reply", text: replyText, ordinal: 2 }),
        ];

        const defaultHandoff = yield* prepare(longReplyItems);
        assert.deepEqual(
          defaultHandoff.history?.messages.map((message) => message.itemId),
          [longReplyItems[0]!.id],
        );
        assert.equal(defaultHandoff.history?.omittedItems, 1);

        const raisedHandoff = yield* prepare(longReplyItems).pipe(Effect.provide(raisedLayer));
        assert.deepEqual(
          raisedHandoff.history?.messages.map((message) => message.itemId),
          longReplyItems.map((item) => item.id),
        );
        assert.equal(raisedHandoff.history?.omittedItems, 0);

        const terminalPrompt = importedItem({
          role: "user",
          id: "terminal-excerpt",
          text: "[Terminal](t3-context://v1/terminal/term) Fix the failure.",
          ordinal: 1,
        });
        if (terminalPrompt.type !== "user_message") return assert.fail("Expected a user message");
        const excerptHandoff = yield* prepare([
          {
            ...terminalPrompt,
            context: {
              version: 1,
              records: [
                {
                  version: 1,
                  kind: "terminal",
                  contextId: ComposerContextId.make("term"),
                  label: "Terminal",
                  terminalId: "term-1",
                  terminalLabel: "zsh",
                  lineStart: 1,
                  lineEnd: 1_200,
                  text: "FAIL cart.test.ts\n".repeat(1_200),
                },
              ],
            },
          },
        ]).pipe(Effect.provide(raisedLayer));

        const preparedExcerpt = excerptHandoff.history?.messages[0]?.attachedExcerpts ?? "";
        assert.isBelow(preparedExcerpt.length, 8_100);
        assert.isTrue(preparedExcerpt.endsWith("\n[truncated]"));
        const delivered = yield* deliverContextHandoffs({
          handoffs: [excerptHandoff],
          providerThread: targetThread,
          budget: handoffBudget({
            tokenCap: 32_000,
            userText: "Continue",
            attachments: [],
            providerThread: targetThread,
            nativeContextEstimate: 0,
            modelContextWindow: 32_768,
          }),
          alreadyDeliveredItemIds: new Set(),
          persist: () => Effect.void,
        });
        assert.include(delivered.context, "FAIL cart.test.ts");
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

  it.effect("carries comments and excerpts the user attached, apart from the message text", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const element = {
        pageUrl: "http://localhost:5173/cart",
        pageTitle: "Cart",
        tagName: "button",
        selector: "#checkout",
        htmlPreview: "<button id='checkout'>Pay</button>",
        componentName: "CheckoutButton",
        source: null,
        styles: "color: rgb(1, 2, 3);",
      };
      const records = [
        {
          version: 1,
          kind: "review-comment",
          contextId: ComposerContextId.make("comment"),
          label: "cart.ts L4",
          sectionId: "section",
          sectionTitle: "Working tree",
          filePath: "src/cart.ts",
          startIndex: 4,
          endIndex: 4,
          rangeLabel: "L4",
          text: "Please rename this to grandTotal73",
          diff: `+const total = 1;\n${"+x\n".repeat(4_000)}`,
        },
        {
          version: 1,
          kind: "preview-annotation",
          contextId: ComposerContextId.make("annotation"),
          label: "Cart",
          annotationId: "annotation",
          pageUrl: element.pageUrl,
          pageTitle: element.pageTitle,
          comment: "Make this button wider",
          targetSummary: "button#checkout",
          styleChanges: ["width: 240px"],
          elements: [element],
        },
        {
          version: 1,
          kind: "element",
          contextId: ComposerContextId.make("picked"),
          label: "button",
          ...element,
        },
        {
          version: 1,
          kind: "terminal",
          contextId: ComposerContextId.make("terminal"),
          label: "zsh 1-2",
          terminalId: "terminal",
          terminalLabel: "zsh",
          lineStart: 1,
          lineEnd: 2,
          text: "$ vp test\nFAIL cart.test.ts",
        },
        {
          version: 1,
          kind: "terminal",
          contextId: ComposerContextId.make("removed"),
          label: "zsh 9",
          terminalId: "terminal",
          terminalLabel: "zsh",
          lineStart: 9,
          lineEnd: 9,
          text: "removed from the message",
        },
      ] as const;
      const commented = importedItem({
        role: "user",
        id: "commented",
        text: "Fix [cart.ts L4](t3-context://v1/review-comment/comment) [Cart](t3-context://v1/preview-annotation/annotation) [button](t3-context://v1/element/picked) [zsh 1-2](t3-context://v1/terminal/terminal)",
        ordinal: 1,
      });
      if (commented.type !== "user_message") return assert.fail("Expected a user message");
      const items = [{ ...commented, context: { version: 1, records } as const }];
      const createdAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const route = {
        targetRunId: RunId.make("run:handoff-comments"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("claude"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt,
      };
      const handoffs = [
        yield* service.prepareProviderHandoff({
          ...route,
          threadId: commented.threadId,
          strategy: "full_thread_summary",
          items,
        }),
        yield* service.prepareForkDelta({
          ...route,
          sourceThreadId: commented.threadId,
          targetThreadId: ThreadId.make("thread:parent"),
          deltaItems: items,
        }),
        yield* service.prepareLegacyImport({ ...route, threadId: commented.threadId, items }),
      ];
      for (const handoff of handoffs) {
        const message = handoff.history?.messages[0];
        assert.equal(message?.text, commented.text);
        assert.equal(
          message?.attachedComments,
          [
            "[Review comment comment]",
            "file: src/cart.ts",
            "range: L4 (4-4)",
            "section: Working tree",
            "comment:",
            "  Please rename this to grandTotal73",
            "[Preview annotation annotation]",
            "page: Cart",
            "url: http://localhost:5173/cart",
            "comment: Make this button wider",
            "targets: button#checkout",
            "requested visual changes:",
            "- width: 240px",
            "element 1:",
            "  url: http://localhost:5173/cart",
            "  tag: button",
            "  title: Cart",
            "  selector: #checkout",
            "  component: CheckoutButton",
            "[Element picked]",
            "url: http://localhost:5173/cart",
            "tag: button",
            "title: Cart",
            "selector: #checkout",
            "component: CheckoutButton",
          ].join("\n"),
        );
        const excerpts = message?.attachedExcerpts ?? "";
        assert.include(excerpts, "[Review comment comment diff]\n+const total = 1;\n+x");
        // The diff takes the whole allowance, so the later captures are left out, not the message.
        assert.isTrue(excerpts.endsWith("\n[truncated]"));
        assert.isBelow(excerpts.length, 8_100);
        assert.notInclude(excerpts, "FAIL cart.test.ts");
        assert.notInclude(`${message?.attachedComments}${excerpts}`, "removed from the message");
      }
      assert.include(handoffs[0]!.summaryText, "Please rename this to grandTotal73");
      assert.deepEqual(
        ContextHandoffService.attachedContext(
          { ...commented, context: { version: 1, records: records.slice(3) } },
          8_000,
        ),
        { attachedExcerpts: "[Terminal terminal zsh lines 1-2]\n$ vp test\nFAIL cart.test.ts" },
      );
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
  const { items } = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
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
