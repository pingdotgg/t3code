import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { normalizeAnswerKeys, queueEntry } from "./handlers.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

const compactClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "thread-compact-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "thread-compact-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

it.effect("t3_thread_compact queues self/busy compaction and starts idle compaction", () =>
  Effect.gen(function* () {
    const callerThreadId = ThreadId.make("thread:compact-caller");
    const idleThreadId = ThreadId.make("thread:compact-idle");
    const busyThreadId = ThreadId.make("thread:compact-busy");
    const shells = new Map([
      [callerThreadId, liveThreadShell(callerThreadId)],
      [idleThreadId, liveThreadShell(idleThreadId, { activeRunId: null })],
      [busyThreadId, liveThreadShell(busyThreadId)],
    ]);
    const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
    const waited: Array<ThreadManagement.ThreadManagementWaitInput> = [];

    const threadsLayer = Layer.succeed(ThreadManagement.ThreadManagementService, {
      getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
      getProjectThreadRecords: (target: { readonly threadId: ThreadId }) =>
        Effect.sync(() => {
          const shell = shells.get(target.threadId)!;
          const base = idleThreadProjection(shell);
          return {
            ...base,
            runs:
              shell.activeRunId === null
                ? []
                : [{ id: shell.activeRunId, status: "running" } as never],
          };
        }),
      sendToThread: (input: ThreadManagement.ThreadManagementSendInput) =>
        Effect.sync(() => {
          sent.push(input);
          const shell = shells.get(input.threadId);
          const isQueued = shell?.activeRunId !== null;
          const runId = RunId.make(`run:compact:${sent.length}`);
          return {
            dispatch: { sequence: sent.length, storedEvents: [] },
            message: { id: input.messageId },
            run: { id: runId, status: isQueued ? "queued" : "running" },
            turnItem: null,
            delivery: isQueued ? "queued" : "started",
          } as unknown as ThreadManagement.ThreadManagementSendResult;
        }),
      waitForThread: (input: ThreadManagement.ThreadManagementWaitInput) =>
        Effect.sync(() => {
          waited.push(input);
          return {
            run: { id: input.runId, status: "completed" },
            timedOut: false,
          } as unknown as ThreadManagement.ThreadManagementWaitResult;
        }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"]);

    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("env:compact-test"),
      requestNamespace: "session:compact-test",
      thread: {
        threadId: callerThreadId,
        providerSessionId: "session:compact-test",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"]),
    };

    const callCompact = (args: Record<string, unknown>) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name: "t3_thread_compact", arguments: args })),
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, compactClient),
      );

    yield* Effect.gen(function* () {
      // Self-compaction (threadId omitted) forces mode: "queue" and ignores wait: true.
      const selfResult = yield* callCompact({ wait: true });
      expect(selfResult.isError).not.toBe(true);
      expect(selfResult.structuredContent).toEqual({
        threadId: callerThreadId,
        runId: RunId.make("run:compact:1"),
        status: "queued",
        delivery: "queued",
        compactsWhenTurnEnds: true,
      });
      expect(sent[0]).toMatchObject({
        threadId: callerThreadId,
        text: IDLE_COMPACTION_TEXT,
        attachments: [],
        mode: "queue",
      });
      expect(waited).toHaveLength(0);

      // Idle target thread starts immediately; wait: true awaits completion.
      const idleResult = yield* callCompact({ threadId: idleThreadId, wait: true });
      expect(idleResult.isError).not.toBe(true);
      expect(idleResult.structuredContent).toEqual({
        threadId: idleThreadId,
        runId: RunId.make("run:compact:2"),
        status: "completed",
        delivery: "started",
        compactsWhenTurnEnds: false,
      });
      expect(sent[1]).toMatchObject({
        threadId: idleThreadId,
        text: IDLE_COMPACTION_TEXT,
        mode: "queue",
      });
      expect(waited).toHaveLength(1);
      expect(waited[0]).toMatchObject({
        threadId: idleThreadId,
        runId: RunId.make("run:compact:2"),
      });

      // Busy target thread forces mode: "queue".
      const busyResult = yield* callCompact({ threadId: busyThreadId });
      expect(busyResult.isError).not.toBe(true);
      expect(busyResult.structuredContent).toEqual({
        threadId: busyThreadId,
        runId: RunId.make("run:compact:3"),
        status: "queued",
        delivery: "queued",
        compactsWhenTurnEnds: true,
      });
      expect(sent[2]).toMatchObject({
        threadId: busyThreadId,
        text: IDLE_COMPACTION_TEXT,
        mode: "queue",
      });
    }).pipe(
      Effect.provide(
        McpHttpServer.layerThreadToolkit.pipe(
          Layer.provide(
            Layer.succeed(ThreadSearch.ThreadSearch, {} as ThreadSearch.ThreadSearch["Service"]),
          ),
          Layer.provide(
            Layer.succeed(
              ScheduledTaskService.ScheduledTaskService,
              {} as ScheduledTaskService.ScheduledTaskService["Service"],
            ),
          ),
          Layer.provide(
            Layer.succeed(
              PeerForwarding.PeerForwarding,
              {} as PeerForwarding.PeerForwarding["Service"],
            ),
          ),
          Layer.provide(
            Layer.succeed(
              PeerLinkRequests.PeerLinkRequests,
              {} as PeerLinkRequests.PeerLinkRequests["Service"],
            ),
          ),
          Layer.provide(Layer.succeed(PeerLinks.PeerLinks, {} as PeerLinks.PeerLinks["Service"])),
          Layer.provide(
            Layer.succeed(ProviderRegistry.ProviderRegistry, {
              getProviders: Effect.succeed([]),
            } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
          ),
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(threadsLayer),
        ),
      ),
    );
  }),
);
