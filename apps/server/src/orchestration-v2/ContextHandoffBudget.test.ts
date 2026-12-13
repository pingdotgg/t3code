import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import {
  ContextHandoffId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  contextUsageForHandoff,
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffBudget,
  handoffByteCap,
  handoffCoverage,
  historyCost,
  historyResponseItems,
  limitCommandOutput,
  selectHistory,
  historicalMessage,
} from "@t3tools/provider-core/server/handoffBudget";
import { projectContextHandoffForWire } from "./WireProjection.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeHandoff = Schema.decodeUnknownSync(OrchestrationV2ContextHandoff);

const now = DateTime.makeUnsafe("2026-09-17T00:00:00Z");
const threadId = ThreadId.make("thread:handoff");
const providerThread: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("provider-thread:target"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    strength: "strong",
    nativeId: "native:target",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};
const message = (
  id: string,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2HistoricalMessage => ({
  itemId: TurnItemId.make(id),
  role,
  text,
  threadId,
  runId: RunId.make("run:source"),
  providerThreadId: ProviderThreadId.make("provider-thread:source"),
  status: "interrupted",
  kind: role === "user" ? "user_message" : "assistant_message",
});
const messages = [
  message("item:one", "user", "Preserve every line.\n\n  And this indentation.\n"),
  message("item:two", "assistant", "Partial work: 日本語 🧪 مرحبا\n" + "x".repeat(600)),
];
const handoff: OrchestrationV2ContextHandoff = {
  id: ContextHandoffId.make("handoff:one"),
  threadId,
  targetRunId: RunId.make("run:target"),
  fromProviderThreadIds: [],
  toProviderThreadId: providerThread.id,
  coveredRunOrdinals: { from: 1, to: 2 },
  strategy: "full_thread_summary",
  status: "ready",
  summaryMessageId: null,
  summaryText: "",
  history: {
    messages,
    coverage: "Historical context; retrieve thread:handoff with t3_thread_read.",
    omittedItems: 0,
  },
  createdByProviderInstanceId: null,
  createdAt: now,
  updatedAt: now,
};

describe("handoff budget", () => {
  it("keeps old preview handoffs readable and delivery history off the wire", () => {
    const projected = projectContextHandoffForWire({
      ...handoff,
      summaryText: "private transcript and command output",
      delivery: {
        nativeThreadId: "native:target",
        status: "injected",
        itemIds: [messages[0]!.itemId],
      },
    });
    assert.equal(projected.summaryText, "");
    assert.isUndefined(projected.history);
    assert.deepEqual(projected.delivery, {
      nativeThreadId: "native:target",
      status: "injected",
      itemIds: [],
    });
    assert.equal(decodeHandoff(projected).id, handoff.id);
    assert.deepEqual(handoff.history?.messages, messages);
  });
  it("carries command outcomes as attributed activity and excludes reasoning", () => {
    const base = {
      id: TurnItemId.make("item:command"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "failed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const command = historicalMessage({
      ...base,
      type: "command_execution",
      input: "vp test",
      output: "Failure near the end: " + "界".repeat(300),
      exitCode: 1,
    });
    assert.equal(command?.role, "assistant");
    assert.equal(command?.kind, "command_execution");
    assert.include(command!.text, "Exit code: 1");
    assert.include(command!.text, "界".repeat(300));
    assert.equal(
      historicalMessage({
        ...base,
        type: "file_change",
        fileName: "src/a.ts",
        changes: [
          { operation: "update", path: "src/a.ts" },
          { operation: "add", path: "src/b.ts" },
          { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
        ],
      })?.text,
      "File change: src/a.ts, src/b.ts, src/new.ts",
    );
    assert.equal(
      historicalMessage({ ...base, type: "file_change", fileName: "src/a.ts", changes: [] })?.text,
      "File change: src/a.ts",
    );
    assert.isNull(
      historicalMessage({
        ...base,
        type: "reasoning",
        text: "private reasoning",
        streaming: false,
      }),
    );
    assert.equal(historyResponseItems([command!], "Activity")[1]?.type, "message");
  });

  it("omits oversized multilingual items whole, preserves original constraints and recent work", () => {
    const candidates = [
      messages[0]!,
      message("huge", "assistant", "界🧪".repeat(20_000)),
      message("old", "assistant", "a".repeat(4_000)),
      messages[1]!,
    ];
    const selected = selectHistory({
      messages: candidates,
      coverage: "thread:handoff runs 1-4",
      budget: 3_000,
    });
    assert.deepEqual(selected.messages, messages);
    assert.equal(selected.omittedItems, 2);
    assert.isAtMost(historyCost(selected.messages, selected.context), 3_000);
  });

  describe("verbose command output at the default budget", () => {
    const item = (id: string, run: number) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: RunId.make(`run:${run}`),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const turn = (
      id: string,
      run: number,
      role: "user" | "assistant",
      text: string,
    ): OrchestrationV2HistoricalMessage => ({
      itemId: TurnItemId.make(id),
      role,
      text,
      threadId,
      runId: RunId.make(`run:${run}`),
      providerThreadId: providerThread.id,
      status: "completed",
      kind: role === "user" ? "user_message" : "assistant_message",
    });
    const user = (run: number, text: string) => turn(`u${run}`, run, "user", text);
    const assistant = (run: number, text: string) => turn(`a${run}`, run, "assistant", text);
    const command = (run: number, n: number, output: string) =>
      historicalMessage(
        limitCommandOutput({
          ...item(`c${run}-${n}`, run),
          type: "command_execution",
          input: `step ${n}`,
          output,
          exitCode: 0,
        }),
      )!;
    const budget = handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP);
    const conversationIds = (candidates: ReadonlyArray<OrchestrationV2HistoricalMessage>) =>
      candidates
        .filter((m) => m.kind === "user_message" || m.kind === "assistant_message")
        .map((m) => m.itemId);
    it("keeps every plan ahead of capped command output, and the latest command outcome", () => {
      const candidates = [1, 2, 3, 4, 5, 6].flatMap((run) => [
        user(run, `Write plan ${run}, run the command, then reply DONE_${run}.`),
        assistant(run, `1. Plan ${run} starts here.\n` + "word ".repeat(1_800)),
        command(run, 1, "X".repeat(8_500)),
        turn(`done${run}`, run, "assistant", `DONE_${run}`),
      ]);
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-6", budget });
      const ids = selected.messages.map((m) => m.itemId);
      assert.deepEqual(conversationIds(selected.messages), conversationIds(candidates));
      assert.include(ids, TurnItemId.make("c6-1"));
    });
  });

  describe("task state after conversation fills the budget", () => {
    const base = (id: string, run: number) => ({
      id: TurnItemId.make(id),
      threadId,
      runId: RunId.make(`run:${run}`),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const userItem = (
      id: string,
      run: number,
      text: string,
      createdBy: "user" | "agent" = "user",
      creationSource: "web" | "server" = "web",
    ) =>
      historicalMessage({
        ...base(id, run),
        type: "user_message",
        createdBy,
        creationSource,
        messageId: MessageId.make(`message:${id}`),
        inputIntent: "turn_start",
        text,
        attachments: [],
      })!;
    const assistantItem = (id: string, run: number, text: string) =>
      historicalMessage({
        ...base(id, run),
        type: "assistant_message",
        messageId: MessageId.make(`message:${id}`),
        streaming: false,
        text,
      })!;
    const fileChange = (id: string, run: number, path: string) =>
      historicalMessage({
        ...base(id, run),
        type: "file_change",
        fileName: path,
        changes: [{ operation: "update", path }],
      })!;
    const usageLimitError = (id: string, run: number) =>
      historicalMessage({
        ...base(id, run),
        status: "failed",
        type: "error",
        failure: {
          class: "usage_limit",
          message: "You've hit your usage limit. Try again later.",
          code: null,
          retryable: true,
        },
      })!;
    const command = (id: string, run: number) =>
      historicalMessage({
        ...base(id, run),
        type: "command_execution",
        input: "vp test",
        output: "ok",
        exitCode: 0,
      })!;
    const narrative = (run: number, n: number) =>
      assistantItem(`a${run}-${n}`, run, `Run ${run} step ${n}: ` + "detail ".repeat(200));
    const budget = 12_000;

    it("keeps the changed file path when assistant messages alone overflow the budget", () => {
      const candidates = [
        userItem("u1", 1, "Refactor the parser."),
        fileChange("f1", 1, "src/parser.ts"),
        ...Array.from({ length: 60 }, (_, n) => assistantItem(`s${n}`, 1, `Checked ${n}.`)),
        command("c1", 1),
        assistantItem("a-last", 1, "Done."),
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-1", budget });
      assert.include(
        selected.messages.map((m) => m.itemId),
        TurnItemId.make("f1"),
      );
    });

    it("keeps the latest human instruction ahead of a usage-limit continuation", () => {
      const candidates = [
        userItem("u1", 1, "Build the importer."),
        narrative(1, 0),
        userItem(
          "u2",
          2,
          "From now on delegate implementation to the other model and keep verification here. " +
            "Rule: ".repeat(300),
        ),
        ...Array.from({ length: 40 }, (_, n) => narrative(2, n)),
        userItem("u3", 3, "Continue where you left off.", "agent", "server"),
        narrative(3, 0),
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-3", budget });
      assert.include(
        selected.messages.map((m) => m.itemId),
        TurnItemId.make("u2"),
      );
    });

    it("does not let repeated usage-limit errors outrank a file change", () => {
      const candidates = [
        userItem("u1", 1, "Fix the build."),
        fileChange("f1", 1, "src/build.ts"),
        ...Array.from({ length: 30 }, (_, n) => narrative(1, n)),
        ...Array.from({ length: 10 }, (_, n) => usageLimitError(`e${n}`, 2 + n)),
        assistantItem("a-last", 12, "Resumed."),
      ];
      const selected = selectHistory({ messages: candidates, coverage: "runs 1-12", budget });
      const ids = selected.messages.map((m) => m.itemId);
      assert.include(ids, TurnItemId.make("f1"));
      assert.isAtMost(selected.messages.filter((m) => m.kind === "error").length, 1);
    });

    it("keeps the changed file path over a usage-limit error when only one fits", () => {
      const candidates = [
        userItem("u1", 1, "Fix the build."),
        fileChange("f1", 1, "src/build.ts"),
        assistantItem("a1", 1, "a".repeat(2_200)),
        usageLimitError("e1", 1),
        usageLimitError("e2", 1),
      ];
      const selected = selectHistory({
        messages: candidates,
        coverage: handoffCoverage({
          threadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          items: candidates.map((message) => ({ id: message.itemId })),
        }),
        budget: 4_096,
      });
      assert.deepStrictEqual(
        selected.messages.map((m) => m.itemId),
        ["u1", "f1", "a1"].map((id) => TurnItemId.make(id)),
      );
    });

    it("gives the latest-user slot to the human instruction, not the continuation after it", () => {
      const candidates = [
        userItem("u1", 1, "Fix the build."),
        userItem("u2", 2, "Delegate and verify. ".repeat(50)),
        fileChange("f1", 2, "src/build.ts"),
        assistantItem("a1", 2, "a".repeat(900)),
        usageLimitError("e1", 2),
        userItem("u3", 3, "Continue where you left off.", "agent", "server"),
      ];
      const selected = selectHistory({
        messages: candidates,
        coverage: handoffCoverage({
          threadId,
          coveredRunOrdinals: { from: 1, to: 3 },
          items: candidates.map((message) => ({ id: message.itemId })),
        }),
        budget: 4_096,
      });
      const ids = selected.messages.map((m) => m.itemId);
      assert.includeMembers(
        ids,
        ["u1", "u2", "f1", "a1"].map((id) => TurnItemId.make(id)),
      );
    });

    it("keeps a run's only failure reason ahead of older narration", () => {
      const candidates = [
        userItem("u1", 1, "Fix the build."),
        ...Array.from({ length: 12 }, (_, n) => assistantItem(`m${n}`, 1, `Inspecting file ${n}`)),
        userItem("u2", 2, "Apply it."),
        assistantItem("a1", 2, "a".repeat(1_800)),
        historicalMessage({
          ...base("e1", 2),
          status: "failed",
          type: "error",
          failure: {
            class: "unknown",
            message: "Workspace write failed: no space left on device.",
            code: null,
            retryable: false,
          },
        })!,
      ];
      const selected = selectHistory({
        messages: candidates,
        coverage: handoffCoverage({
          threadId,
          coveredRunOrdinals: { from: 1, to: 2 },
          items: candidates.map((message) => ({ id: message.itemId })),
        }),
        budget: 4_096,
      });
      assert.include(
        selected.messages.map((m) => m.itemId),
        TurnItemId.make("e1"),
      );
    });

    it("keeps earlier human instructions in a thread with many file changes", () => {
      const candidates = [
        userItem("u1", 1, "Build the importer."),
        userItem("u-rule", 2, "GOVERNING WORKFLOW: " + "verify every step. ".repeat(40)),
        ...Array.from({ length: 25 }, (_, run) => [
          assistantItem(`a${run}`, run + 3, "Progress. ".repeat(88)),
          ...Array.from({ length: 8 }, (_, n) =>
            fileChange(`f${run}-${n}`, run + 3, `src/module-${run}/file-${n}.ts`),
          ),
          userItem(`u${run}`, run + 3, `Next step ${run}.`),
        ]).flat(),
        assistantItem("a-last", 28, "Done."),
      ];
      const selected = selectHistory({
        messages: candidates,
        coverage: "runs 1-28",
        budget: 64_000,
      });
      assert.include(
        selected.messages.map((m) => m.itemId),
        TurnItemId.make("u-rule"),
      );
    });
  });

  it("points history recovery at the omitted items instead of a read from the thread's start", () => {
    const omitted = message("item:omitted", "assistant", "o".repeat(4_000));
    const selected = selectHistory({
      messages: [
        messages[0]!,
        omitted,
        ...Array.from({ length: 3 }, (_, i) => message(`item:recent-${i}`, "assistant", "recent")),
      ],
      coverage: handoffCoverage({ threadId, coveredRunOrdinals: { from: 1, to: 46 }, items: [] }),
      budget: 3_000,
    });
    assert.deepEqual(selected.omittedItemIds, [omitted.itemId]);
    assert.include(selected.context, omitted.itemId);
  });

  it("names only the source runs and how to find unlisted omissions", () => {
    const selected = selectHistory({
      messages: [
        messages[0]!,
        ...Array.from({ length: 40 }, (_, i) =>
          message(`item:old-${i}`, "assistant", "o".repeat(400)),
        ),
        message("item:recent", "assistant", "recent"),
      ],
      coverage: handoffCoverage({ threadId, coveredRunOrdinals: { from: 1, to: 46 }, items: [] }),
      budget: 3_000,
    });
    assert.isAbove(selected.omittedItems, 20);
    assert.include(selected.context, "not listed");
    assert.include(selected.context, "Source app runs: 1-46, not all included.");
    assert.include(selected.context, "afterPosition=-1 then nextPosition");
  });

  it("counts JSON escaping and UTF-8 bytes across many messages", () => {
    const candidates = Array.from({ length: 500 }, (_, i) =>
      message(`item:${i}`, i % 2 ? "assistant" : "user", '\u0000\\"🧪界'.repeat(15)),
    );
    for (const budget of [1_024, 4_000, 16_000]) {
      const selected = selectHistory({
        messages: candidates,
        coverage: "Retrieve omitted history",
        budget,
      });
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
      assert.isAbove(selected.omittedItems, 0);
    }
  });

  it("subtracts native usage, input, attachments, instructions and space for work", () => {
    const base = {
      tokenCap: 16_000,
      userText: "Continue",
      attachments: [],
      providerThread,
      nativeContextEstimate: 0,
      modelContextWindow: 32_000,
    };
    assert.isBelow(handoffBudget(base), 16_000);
    assert.isBelow(handoffBudget({ ...base, nativeContextEstimate: 8_000 }), handoffBudget(base));
    assert.equal(handoffBudget({ ...base, userText: "界".repeat(30_000) }), 0);
    assert.equal(
      handoffBudget({
        ...base,
        providerThread: {
          ...providerThread,
          contextUsage: { usedTokens: 23_000, maxTokens: 24_000 },
        },
      }),
      0,
    );
    for (const sizeBytes of [100_000, 10 * 1024 * 1024]) {
      const attachments = [
        {
          type: "image",
          id: "attachment",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes,
        },
      ];
      const withImage = handoffBudget({ ...base, attachments });
      assert.isAbove(withImage, 4_000);
      assert.isBelow(withImage, handoffBudget(base));
      assert.equal(handoffBudget({ ...base, attachments: [...attachments, ...attachments] }), 0);
      assert.equal(
        handoffBudget({
          ...base,
          tokenCap: 64_000,
          modelContextWindow: 1_000_000,
          userText: "x".repeat(70_000),
          attachments,
          providerThread: {
            ...providerThread,
            contextUsage: { usedTokens: 0, maxTokens: 1_000_000 },
          },
        }),
        64_000,
      );
    }
    assert.equal(handoffBudget({ ...base, tokenCap: 2_000 }), 8_000);
    // The work reserve never takes more than half of a small local window.
    for (const [modelContextWindow, nativeContextEstimate, expected] of [
      [8_192, 0, 4_086],
      [32_768, 0, 16_758],
      [131_072, 50_000, 48_294],
    ] as const) {
      assert.equal(
        handoffBudget({ ...base, tokenCap: 64_000, modelContextWindow, nativeContextEstimate }),
        expected,
      );
    }
  });

  it("keeps measured occupancy across a model change", () => {
    const previous = {
      usedTokens: 37_321,
      maxTokens: 258_400,
      autoCompactThreshold: 32_000,
    };
    assert.isNull(
      contextUsageForHandoff({
        sameNativeThread: false,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: previous,
      }),
    );
    assert.equal(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: true,
        reuseTelemetry: true,
        previousUsage: previous,
      }),
      previous,
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: true,
        previousUsage: previous,
      }),
      { usedTokens: 37_321, maxTokens: 258_400 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: previous,
      }),
      { usedTokens: 37_321, maxTokens: 258_400 },
    );
    assert.deepEqual(
      contextUsageForHandoff({
        sameNativeThread: true,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: { usedTokens: 30_000, maxTokens: 32_000, autoCompactThreshold: 31_000 },
        knownModelWindow: 1_000_000,
      }),
      { usedTokens: 30_000, maxTokens: 1_000_000 },
    );

    const preserved = contextUsageForHandoff({
      sameNativeThread: true,
      sameSelection: false,
      reuseTelemetry: false,
      previousUsage: previous,
    });
    assert.equal(
      handoffBudget({
        tokenCap: 16_000,
        userText: "Continue work",
        attachments: [
          {
            type: "image",
            id: "screenshot-a",
            name: "a.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          },
          {
            type: "image",
            id: "screenshot-b",
            name: "b.png",
            mimeType: "image/png",
            sizeBytes: 100_000,
          },
        ],
        providerThread: { ...providerThread, contextUsage: preserved },
        nativeContextEstimate: 0,
        modelContextWindow: preserved?.maxTokens,
      }),
      64_000,
    );
    assert.equal(
      handoffBudget({
        tokenCap: 16_000,
        userText: "Continue work",
        attachments: [],
        providerThread,
        nativeContextEstimate: 120_000,
      }),
      0,
    );
  });
});

describe("handoff delivery", () => {
  it.effect.each([{ native: true, label: "injected" }])(
    "records omitted recovery coverage separately from $label text",
    ({ native }) =>
      Effect.gen(function* () {
        const omittedBeforeDelivery = TurnItemId.make("item:omitted-during-preparation");
        const oversized = message("item:oversized", "user", "x".repeat(20_000));
        let durable: OrchestrationV2ContextHandoff = {
          ...handoff,
          history: {
            ...handoff.history!,
            messages: [...messages, oversized],
            omittedItems: 1,
            omittedItemIds: [omittedBeforeDelivery],
          },
        };
        const result = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: (value) => {
            assert.include(value.context, "omitted 2 items");
            assert.notInclude(
              value.messages.map((item) => item.itemId),
              oversized.itemId,
            );
            return Effect.succeed(native);
          },
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        assert.equal(durable.delivery?.status, native ? "injected" : "pending");
        yield* result.delivered;
        assert.equal(durable.delivery?.status, native ? "injected" : "inline");
        assert.deepEqual(
          durable.delivery?.itemIds,
          messages.map((item) => item.itemId),
        );
        assert.deepEqual(durable.delivery?.omittedItemIds, [
          omittedBeforeDelivery,
          oversized.itemId,
        ]);
        assert.deepEqual(decodeHandoff(durable).delivery, durable.delivery);
      }),
  );

  it.effect("persists successful injection before turn start and skips it on retry", () =>
    Effect.gen(function* () {
      let durable = handoff;
      const history: unknown[] = [];
      const statuses: string[] = [];
      const input = {
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set<string>(),
        inject: (value: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
          Effect.sync(() => {
            history.push(...historyResponseItems(value.messages, value.context));
            return true;
          }),
        persist: (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
            statuses.push(value.delivery!.status);
          }),
      };
      const first = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
      assert.equal(first.context, "");
      assert.deepEqual(statuses, ["pending", "injected"]);
      assert.lengthOf(history, 3);
      const second = yield* deliverContextHandoffs({ ...input, handoffs: [durable] });
      assert.equal(second.context, "");
      assert.lengthOf(history, 3);
    }),
  );

  it.effect(
    "uses the same selection on explicit native fallback, marking only accepted input",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const result = yield* deliverContextHandoffs({
          handoffs: [handoff],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        assert.include(result.context, messages[0]!.text);
        assert.include(result.context, messages[1]!.text);
        assert.equal(durable.delivery?.status, "pending");
        yield* result.delivered;
        assert.equal(durable.delivery?.status, "inline");
      }),
  );

  it.effect(
    "defers unsupported compaction history until a normal turn without marking delivery uncertain",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const persist = (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          });
        const compact = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          deferInline: true,
          inject: () => Effect.succeed(false),
          persist,
        });
        yield* compact.delivered;
        assert.equal(compact.context, "");
        assert.isUndefined((() => durable.delivery)());
        const next = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist,
        });
        assert.include(next.context, messages[0]!.text);
        yield* next.delivered;
        assert.equal(durable.delivery?.status, "inline");
      }),
  );

  it.effect("does not redeliver after ambiguous injection failure", () =>
    Effect.gen(function* () {
      let durable = handoff;
      let calls = 0;
      const input = {
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set<string>(),
        inject: () =>
          Effect.sync(() => {
            calls++;
          }).pipe(Effect.andThen(Effect.fail("connection lost"))),
        persist: (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          }),
      };
      yield* deliverContextHandoffs({ ...input, handoffs: [durable] }).pipe(Effect.result);
      assert.equal(durable.delivery?.status, "pending");
      const retry = yield* deliverContextHandoffs({ ...input, handoffs: [durable] }).pipe(
        Effect.result,
      );
      assert.equal(retry._tag, "Failure");
      assert.equal(calls, 1);
    }),
  );

  it.effect("budgets multiple handoffs together and skips previously delivered items", () =>
    Effect.gen(function* () {
      const extra = {
        ...handoff,
        id: ContextHandoffId.make("handoff:two"),
        history: {
          ...handoff.history!,
          messages: [
            ...messages,
            message("item:three", "assistant", "Latest result"),
            { ...message("item:four", "user", "Continue"), runId: RunId.make("run:next") },
          ],
        },
      };
      let delivered: ReadonlyArray<unknown> = [];
      yield* deliverContextHandoffs({
        handoffs: [handoff, extra],
        providerThread,
        budget: 2_500,
        alreadyDeliveredItemIds: new Set(["item:one"]),
        inject: (value) =>
          Effect.sync(() => {
            delivered = historyResponseItems(value.messages, value.context);
            return true;
          }),
        persist: () => Effect.void,
      });
      const serialized = yield* encodeJson(delivered);
      assert.isAtMost(Buffer.byteLength(serialized), 2_500);
      assert.notInclude(serialized, "Preserve every line");
      assert.equal(serialized.split("Partial work").length - 1, 1);
      assert.include(serialized, "Latest result");
      assert.equal(serialized.split("run=run:source").length - 1, 1);
      assert.include(serialized, "item=item:three");
      assert.include(serialized, "run=run:next");
    }),
  );

  // https://github.com/pingdotgg/t3code/issues/48600
  it.effect("fits a short retry handoff into a large window that has not reached compaction", () =>
    Effect.gen(function* () {
      const resumed: OrchestrationV2ProviderThread = {
        ...providerThread,
        contextUsage: { usedTokens: 789_161, maxTokens: 1_000_000 },
      };
      const budget = handoffBudget({
        tokenCap: 16_000,
        userText: "Continue",
        attachments: [],
        providerThread: resumed,
        nativeContextEstimate: 0,
        modelContextWindow: 1_000_000,
      });
      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread: resumed,
        budget,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Success");
    }),
  );

  it.effect("fails before delivery when even the coverage marker cannot fit", () =>
    Effect.gen(function* () {
      let calls = 0;
      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread,
        budget: 0,
        alreadyDeliveredItemIds: new Set(),
        inject: () =>
          Effect.sync(() => {
            calls++;
            return true;
          }),
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.equal(calls, 0);
    }),
  );

  // regression: #48992 Antigravity ran `/teamwork` and `/goal` quoted in inline handoff history as user commands.
  it.effect("keeps slash commands quoted in inline history from reading as commands", () =>
    Effect.gen(function* () {
      const line = "Goals /goal Swarms /swarm Agent teams /teamwork";
      const result = yield* deliverContextHandoffs({
        handoffs: [
          {
            ...handoff,
            history: {
              ...handoff.history!,
              messages: [
                message("item:ask", "user", `Reply with exactly: ${line}`),
                message("item:reply", "assistant", line),
              ],
            },
          },
        ],
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      });
      assert.include(result.context, "Agent teams");
      assert.notMatch(result.context, /(?:^|\s)\/(?:goal|swarm|teamwork)\b/u);
    }),
  );
});
