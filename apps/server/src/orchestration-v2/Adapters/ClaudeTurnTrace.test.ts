import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import { MessageId, NodeId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import { ClaudeSdkFrames as F, makeFakeClaudeQueryRunner } from "./ClaudeQueryFake.ts";
import { claudeRunsCommands } from "./ClaudeTurnTrace.ts";

const SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const modelSelection: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
};
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const threadId = ThreadId.make("thread-correction");
const aborted = F.result({
  result: "",
  subtype: "error_during_execution",
  errors: ["Error: Request was aborted."],
  terminalReason: "aborted_tools",
});

/** One thread whose first turn is about to be interrupted, with what Claude sends on the interrupt. */
const openThread = Effect.fn("ClaudeTurnTrace.test.openThread")(function* (
  options: {
    readonly onInterrupt?: ReadonlyArray<SDKMessage>;
    readonly tableShowsNothing?: boolean;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const fake = yield* makeFakeClaudeQueryRunner({
    manual: true,
    onInterrupt: (claude) => claude.emitAll(options.onInterrupt ?? [aborted]),
  });
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: SETTINGS,
    environment: {},
    attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-trace-" }),
    fileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator,
    queryRunner: {
      ...fake.runner,
      open: (input) =>
        fake.runner.open(input).pipe(
          Effect.map((session) => ({
            ...session,
            keepAfterInterrupt: Effect.succeed(options.tableShowsNothing ?? true),
          })),
        ),
    },
    resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
    continuationRequests: { offer: () => Effect.void },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-correction"),
    modelSelection,
    runtimePolicy,
    promptSuggestions: Effect.succeed(false),
    backgroundCompaction: Effect.succeed(false),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: "Correction",
    modelSelection,
    runtimePolicy,
  });

  let ordinal = 0;
  const startTurn = Effect.fnUntraced(function* (text: string) {
    ordinal += 1;
    const attemptId = RunAttemptId.make(`attempt-${ordinal}`);
    yield* harness.session.startTurn({
      appThread: thread.appThread,
      threadId,
      runId: RunId.make(`run-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId,
      rootNodeId: NodeId.make(`node-${ordinal}`),
      providerThread: thread.currentProviderThread(),
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message-${ordinal}`),
        text,
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });
    return idAllocator.derive.providerTurn({
      driver: ClaudeAdapter.CLAUDE_PROVIDER,
      nativeTurnId: `turn:${attemptId}`,
    });
  });
  const first = yield* startTurn("Check the weather in Denver");
  const interrupt = (keepProcess = true) =>
    harness.session.interruptTurn({
      providerThread: thread.currentProviderThread(),
      providerTurnId: first,
      ...(keepProcess ? { keepProcess } : {}),
    });
  const awaitTerminals = (count: number) =>
    harness.awaitMatchingEvent(() => harness.terminals().length >= count, `terminal #${count}`);
  return { claude: fake.controller, harness, startTurn, interrupt, awaitTerminals };
});

const layer = AdapterHarness.testLayer();

describe("correcting a Claude turn", () => {
  it.effect("keeps the process, and nothing the old turn still sends reaches the new one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* openThread({
          onInterrupt: [
            F.taskNotification({ taskId: "old-agent", toolUseId: "old-launch", status: "stopped" }),
            aborted,
          ],
        });
        yield* h.claude.emitAndWait(
          F.assistantToolUse([
            { id: "old-tool", name: "mcp__t3-code__desktop_act", input: { action: "click" } },
            { id: "old-launch", name: "Agent", input: { prompt: "look", description: "look" } },
          ]),
        );
        yield* h.claude.emitAndWait(
          F.taskStarted({
            taskId: "old-agent",
            toolUseId: "old-launch",
            taskType: "local_agent",
          }),
        );
        yield* h.interrupt();
        yield* h.awaitTerminals(1);
        assert.equal(h.harness.terminals()[0]?.status, "interrupted");
        assert.equal(h.claude.closeCount(), 0);

        yield* h.startTurn("No, I meant Boulder");
        assert.equal(h.claude.processCount(), 1);
        const settled = h.harness.events().length;
        yield* h.claude.emitAndWait(
          F.toolResult([{ toolUseId: "old-tool", content: "OLD clicked" }]),
        );
        yield* h.claude.emitAndWait(
          F.assistantText("OLD agent words", { parentToolUseId: "old-launch" }),
        );
        yield* h.claude.emitAndWait(
          F.taskNotification({ taskId: "old-agent", toolUseId: "old-launch", summary: "OLD done" }),
        );
        yield* h.claude.emitAndWait(
          F.assistantToolUse([{ id: "new-tool", name: "Bash", input: { command: "date" } }]),
        );
        yield* h.claude.emitAndWait(
          F.toolResult([{ toolUseId: "new-tool", content: "NEW output" }]),
        );
        yield* h.claude.emitAndWait(F.assistantText("NEW answer"));
        yield* h.claude.emitAndWait(F.result({ result: "NEW answer" }));
        yield* h.awaitTerminals(2);
        assert.equal(h.harness.terminals()[1]?.status, "completed");
        const later = JSON.stringify(h.harness.events().slice(settled));
        assert.notInclude(later, "OLD");
        assert.include(later, "NEW output");
        assert.include(later, "NEW answer");
      }),
    ).pipe(Effect.provide(layer)),
  );

  const started = F.taskStarted({
    taskId: "task",
    toolUseId: "call",
    taskType: "local_bash",
    isBackgrounded: true,
  });
  it.effect.each([
    { why: "a background command", before: [started], tableShowsNothing: true },
    {
      why: "a scheduled prompt",
      before: [F.assistantToolUse([{ id: "cron", name: "CronCreate", input: {} }])],
      tableShowsNothing: true,
    },
    {
      why: "a steer Claude has not read",
      before: [F.commandLifecycle("steer", "queued")],
      tableShowsNothing: true,
    },
    { why: "what the process table shows", before: [], tableShowsNothing: false },
  ])("closes the process for $why", ({ before, tableShowsNothing }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* openThread({ tableShowsNothing });
        for (const message of before) yield* h.claude.emitAndWait(message);
        yield* h.interrupt();
        yield* h.awaitTerminals(1);
        assert.equal(h.claude.closeCount(), 1);
        assert.equal(h.harness.terminals()[0]?.status, "interrupted");
        yield* h.startTurn("No, I meant Boulder");
        assert.equal(h.claude.processCount(), 2);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("closes the process when the interrupted turn never reports its end", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* openThread({ onInterrupt: [] });
        const interrupting = yield* h.interrupt().pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(interrupting);
        assert.equal(h.claude.closeCount(), 1);
      }),
    ).pipe(Effect.provide(layer)),
  );

  it.effect("still closes the process for an ordinary Stop", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* openThread();
        yield* h.interrupt(false);
        assert.equal(h.claude.closeCount(), 1);
      }),
    ).pipe(Effect.provide(layer)),
  );
});

describe("claudeRunsCommands", () => {
  const cli = { pid: 100, ppid: 1, pgid: 100 };
  const server = { pid: 101, ppid: 100, pgid: 100 };
  const gateway = { pid: 200, ppid: 50, pgid: 200 };
  const read = (
    tracked: ReadonlyArray<typeof cli>,
    startedSince: ReadonlyArray<typeof cli> = [],
    present = [cli, server, gateway],
  ) =>
    claudeRunsCommands({
      cliPid: 100,
      mcpPids: new Set([200]),
      rows: new Map([...present, ...tracked, ...startedSince].map((row) => [row.pid, row])),
      tracked,
      startedSince,
    });

  it("tells a command from the CLI's own helpers, and says when it cannot", () => {
    assert.isFalse(read([server, { pid: 201, ppid: 200, pgid: 200 }]));
    assert.isTrue(read([{ pid: 300, ppid: 100, pgid: 300 }]));
    assert.isFalse(read([], [{ pid: 400, ppid: 1, pgid: 400 }]));
    assert.isUndefined(read([], [{ pid: 401, ppid: 1, pgid: 399 }]));
    assert.isUndefined(read([], [], []));
  });
});
