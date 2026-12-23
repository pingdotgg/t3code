// @effect-diagnostics nodeBuiltinImport:off -- A loopback fake of Cursor's backend drives the real SDK.
import * as NodeHttp from "node:http";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { InteractionUpdate } from "@cursor/sdk";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as ChildProcess from "effect/process/ChildProcess";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  cursorMcpServers,
  cursorRuntimeAgentPolicy,
  makeCursorAgentOptions,
  makeCursorAdapterV2,
  nestedToolCallFromEnvelope,
} from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorSdk from "./CursorSdk.ts";
import { loadCursorSdk } from "./sdk.ts";
import { cursorWorkspaceMcpServers } from "./workspaceMcpServers.ts";
import { openCursorHarness, cursorRunResult, CURSOR_TEST_LAYER } from "./fakeCursorRunner.ts";
import { PROMPT_OFFERED_FIRST, tryPromptOffer } from "@t3tools/provider-testing/promptOffer";

// The SDK reads CURSOR_BACKEND_URL once when it loads, before any test body runs. The server
// stays bound for the whole file: a released port can be taken by another test process.
const cursorBackendServer = await vi.hoisted(async () => {
  const NodeHttp = await import("node:http");
  const server = NodeHttp.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const address = server.address();
  process.env.CURSOR_BACKEND_URL = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  return server;
});

const { Agent, ConfigurationError } = loadCursorSdk();

type ToolCallPayload = Extract<
  InteractionUpdate,
  { readonly type: "tool-call-completed" }
>["toolCall"];

const toolDelta = (
  type: "partial-tool-call" | "tool-call-started" | "tool-call-completed",
  callId: string,
  toolCall: ToolCallPayload,
  modelCallId = "native-model-call",
): InteractionUpdate => ({ type, modelCallId, callId, toolCall }) as InteractionUpdate;

const toolOk = (callId: string, type: string, args: Record<string, unknown>, value: unknown) =>
  toolDelta("tool-call-completed", callId, {
    type,
    args,
    result: { status: "success", value },
  } as ToolCallPayload);

const toolErr = (callId: string, type: string, args: Record<string, unknown>, error: unknown) =>
  toolDelta("tool-call-completed", callId, {
    type,
    args,
    result: { status: "error", error },
  } as ToolCallPayload);

const readTool = (filePath: string, content?: string) =>
  ({
    type: "read",
    args: { path: filePath },
    ...(content === undefined
      ? {}
      : {
          result: {
            status: "success",
            value: { fileSize: content.length, content, totalLines: 1 },
          },
        }),
  }) as ToolCallPayload;

describe("CursorAdapterV2", () => {
  it.effect.each([
    { status: "finished", model: undefined, lateModel: undefined },
    { status: "cancelled", model: "claude-opus-4-6", lateModel: undefined },
    { status: "error", model: "custom-fable", lateModel: undefined },
    { status: "finished", model: undefined, lateModel: "gpt-6-sol" },
    { status: "finished", model: "gpt-6-sol", lateModel: null },
  ] as const)(
    "projects Cursor tasks and unfinished tools: $status, late model $lateModel",
    ({ status, model, lateModel }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-v2-lifecycle-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-lifecycle-thread");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("cursor-lifecycle-environment"),
          threadId,
          providerSessionId: "cursor-lifecycle-session",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer synthetic-cursor-token",
          browserToolsAvailable: true,
        });
        let sentWithMcpOverride = true;
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "native-cursor-lifecycle",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: (input) =>
                  Effect.gen(function* () {
                    sentWithMcpOverride = Object.hasOwn(input.options ?? {}, "mcpServers");
                    // Recorded tasks stream partial args before start, then end without completion; live runs cannot force this.
                    const taskToolCall = {
                      type: "task" as const,
                      args: {
                        description: "Review",
                        prompt: "Review the code.",
                        subagentType: { kind: "unspecified" },
                        ...(model === undefined ? {} : { model }),
                        agentId: "cursor-task-agent",
                        mode: "unspecified" as const,
                      },
                    };
                    const updates =
                      lateModel !== undefined
                        ? (["tool-call-started", "tool-call-completed"] as const)
                        : (["partial-tool-call", "tool-call-started"] as const);
                    for (const type of updates) {
                      yield* input.onDelta!({
                        type,
                        modelCallId: "model-call",
                        callId: "task-call",
                        toolCall: {
                          ...taskToolCall,
                          args: {
                            ...taskToolCall.args,
                            ...(type === "tool-call-completed"
                              ? { model: lateModel ?? undefined }
                              : {}),
                          },
                        },
                      });
                    }
                    const readUpdates: ReadonlyArray<InteractionUpdate> = [
                      {
                        type: "tool-call-started",
                        modelCallId: "native-model-call",
                        callId: "read-secret",
                        toolCall: { type: "read", args: { path: "secret.txt" } },
                      },
                      ...(["tool-call-started", "tool-call-completed"] as const).map((type) => ({
                        type,
                        modelCallId: "native-model-call",
                        callId: "read-open",
                        toolCall: {
                          type: "read" as const,
                          args: { path: "open.txt" },
                          ...(type === "tool-call-completed"
                            ? {
                                result: {
                                  status: "success" as const,
                                  value: { fileSize: 3, content: "ok\n", totalLines: 1 },
                                },
                              }
                            : {}),
                        },
                      })),
                      {
                        type: "tool-call-completed",
                        modelCallId: "native-model-call",
                        callId: "shell-exit-1",
                        toolCall: {
                          type: "shell",
                          args: { command: "vp test" },
                          result: {
                            status: "success",
                            value: {
                              exitCode: 1,
                              signal: "",
                              stdout: "",
                              stderr: "1 failed",
                              executionTime: 1,
                            },
                          },
                        },
                      },
                    ];
                    for (const update of readUpdates) {
                      yield* input.onDelta!(update);
                    }
                    return {
                      agentId: "native-cursor-lifecycle",
                      runId: "native-cursor-run",
                      wait: Effect.succeed({
                        id: "native-cursor-run",
                        requestId: "native-request",
                        status,
                        model: { id: "composer-2.5" },
                        durationMs: 1,
                      }),
                      cancel: Effect.void,
                    };
                  }).pipe(Effect.orDie),
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-lifecycle-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        assert.equal(providerThread.nativeMetadata?.cursorStoreCwd, workspace);
        const now = yield* DateTime.now;
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          runId: RunId.make("cursor-lifecycle-run"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("cursor-lifecycle-attempt"),
          rootNodeId: NodeId.make("cursor-lifecycle-root"),
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-lifecycle-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor lifecycle",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          message: {
            messageId: MessageId.make("cursor-lifecycle-message"),
            createdBy: "user",
            creationSource: "web",
            text: "Review the code.",
            attachments: [],
          },
        });
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        assert.isTrue(sentWithMcpOverride);
        const rows = events.filter((event) => event.type === "subagent.updated");
        assert.equal(rows[0]?.subagent.status, "running");
        assert.equal(rows[0]?.subagent.model, model ?? null);
        assert.equal(rows.at(-1)?.subagent.model, lateModel ?? model ?? null);
        assert.equal(
          rows.at(-1)?.subagent.status,
          lateModel !== undefined
            ? "completed"
            : status === "finished"
              ? "idle"
              : status === "cancelled"
                ? "cancelled"
                : "failed",
        );
        assert.isNotNull(rows.at(-1)?.subagent.completedAt);
        const unfinished =
          status === "finished" ? "interrupted" : status === "error" ? "failed" : "cancelled";
        const finalReads = new Map<string, { status: string; output: unknown; done: boolean }>();
        for (const event of events) {
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "dynamic_tool" &&
            event.turnItem.toolName === "Read"
          ) {
            finalReads.set(String(event.turnItem.title), {
              status: event.turnItem.status,
              output: event.turnItem.output,
              done: event.turnItem.completedAt !== null,
            });
          }
        }
        const finalNodes = new Map<string, string>();
        for (const event of events) {
          if (event.type === "node.updated" && event.node.kind === "tool_call") {
            finalNodes.set(String(event.node.nativeItemRef?.nativeId), event.node.status);
          }
        }
        assert.deepEqual(Object.fromEntries(finalReads), {
          "Read secret.txt": { status: unfinished, output: undefined, done: true },
          "Read open.txt": {
            status: "completed",
            output: { fileSize: 3, content: "ok\n", totalLines: 1 },
            done: true,
          },
        });
        assert.deepEqual(Object.fromEntries(finalNodes), {
          "read-secret": unfinished,
          "read-open": "completed",
          "shell-exit-1": "failed",
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect.each([
    {
      reason: "the SDK's detailed plan usage limit code",
      wait: Effect.succeed({
        id: "native-cursor-run",
        status: "error" as const,
        error: { message: "You've hit your usage limit", code: "PRO_USER_USAGE_LIMIT" },
      }),
      failure: { class: "usage_limit", message: "You've hit your usage limit" },
    },
    {
      reason: "the error Cursor's run ended with",
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "error" as const,
        error: {
          message: "Model Blocked Please ask your admin to enable access to Claude Fable 5.",
        },
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: {
        class: "provider_error",
        message: "Model Blocked Please ask your admin to enable access to Claude Fable 5.",
      },
    },
    {
      reason: "the SDK rate limit that broke the run",
      wait: Effect.fail(
        new CursorAgentSdk.CursorAgentSdkRunnerError({
          method: "run.wait",
          cause: Object.assign(new Error("Too many requests"), {
            code: "resource_exhausted",
            status: 429,
          }),
        }),
      ),
      failure: {
        class: "usage_limit",
        message:
          "Cursor Agent SDK run.wait failed: Too many requests (resource_exhausted, HTTP 429)",
      },
    },
    {
      reason: "a transport dump sent after earlier commentary",
      updates: [
        { type: "text-delta", text: "Checking the build first." },
        { type: "step-completed", stepId: 1, stepDurationMs: 1 },
        { type: "text-delta", text: "Error: RetriableError: WritableIterable is closed" },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "finished" as const,
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: {
        class: "transport_error",
        message: "Error: RetriableError: WritableIterable is closed",
      },
    },
    {
      reason: "no failure when Cursor's resume after the turn ended made no progress",
      // Cursor's SDK resumed from an older checkpoint after the answer was
      // delivered, regenerated the closing, then gave up on the run.
      updates: [
        { type: "text-delta", text: "The answer." },
        { type: "turn-ended" },
        { type: "text-delta", text: "A regenerated closing." },
        { type: "turn-ended" },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "error" as const,
        error: { message: "Agent turn stopped after repeated resume attempts made no progress" },
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: null,
    },
    {
      reason: "the error a continuation after the turn ended stopped with",
      updates: [
        { type: "text-delta", text: "The answer." },
        { type: "turn-ended" },
        { type: "text-delta", text: "Following up on the stop hook." },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "error" as const,
        error: { message: "Agent turn stopped after repeated resume attempts made no progress" },
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: {
        class: "provider_error",
        message: "Agent turn stopped after repeated resume attempts made no progress",
      },
    },
    {
      reason: "no answer from a resume after the turn ended that made no progress",
      updates: [{ type: "turn-ended" }] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "error" as const,
        error: { message: "Agent turn stopped after repeated resume attempts made no progress" },
        result: "A regenerated closing.",
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: null,
      answers: [],
    },
    {
      reason: "no failure when the connection fails after the turn ended",
      updates: [
        { type: "text-delta", text: "Done." },
        { type: "turn-ended" },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "error" as const,
        error: { message: "Connection failed repeatedly" },
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: null,
    },
    {
      reason: "a connection failure before the turn ends",
      updates: [
        { type: "text-delta", text: "Working." },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "error" as const,
        error: { message: "Connection failed repeatedly" },
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: { class: "provider_error", message: "Connection failed repeatedly" },
    },
    {
      reason: "a connection failure during a continuation after the turn ended",
      updates: [
        { type: "text-delta", text: "Done." },
        { type: "turn-ended" },
        { type: "step-started", stepId: 2 },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "error" as const,
        error: { message: "Connection failed repeatedly" },
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: { class: "provider_error", message: "Connection failed repeatedly" },
    },
    {
      reason: "the token usage Cursor reported",
      // Cursor's inputTokens already include cache reads and writes.
      updates: [
        { type: "text-delta", text: "Done." },
        {
          type: "turn-ended",
          usage: {
            inputTokens: 31_961,
            outputTokens: 181,
            cacheReadTokens: 0,
            cacheWriteTokens: 31_955,
          },
        },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      wait: Effect.succeed({
        id: "native-cursor-run",
        requestId: "native-request",
        status: "finished" as const,
        model: { id: "claude-fable-5" },
        durationMs: 1,
      }),
      failure: null,
      usage: {
        inputTokens: 31_961,
        cachedInputTokens: 0,
        cacheCreationTokens: 31_955,
        outputTokens: 181,
      },
      // The checkpoint holds the context fill; billed input counts every step.
      contextFill: { usedTokens: 8_304, maxTokens: 200_000 },
    },
  ])("ends the turn with $reason", ({ updates = [], wait, failure, answers, usage, contextFill }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "cursor-v2-failure-",
      });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-failure-thread");
      const modelSelection = { instanceId, model: "claude-fable-5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-failure",
              listMessages: Effect.succeed([]),
              readContextUsage: Effect.succeed(contextFill),
              close: Effect.void,
              send: (input) =>
                Effect.gen(function* () {
                  for (const update of updates) {
                    yield* input.onDelta!(update).pipe(Effect.orDie);
                  }
                  return {
                    agentId: "native-cursor-failure",
                    runId: "native-cursor-run",
                    wait,
                    cancel: Effect.void,
                  };
                }),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-failure-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-failure-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-failure-attempt"),
        rootNodeId: NodeId.make("cursor-failure-root"),
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-failure-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Cursor failure",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        message: {
          messageId: MessageId.make("cursor-failure-message"),
          createdBy: "user",
          creationSource: "web",
          text: "hi",
          attachments: [],
        },
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, failure === null ? "completed" : "failed");
      assert.equal(terminal?.failure?.class, failure?.class);
      assert.equal(terminal?.failure?.message, failure?.message);
      if (answers !== undefined) {
        assert.deepEqual(
          events.flatMap((event) =>
            event.type === "message.updated" && event.message.role === "assistant"
              ? [event.message.text]
              : [],
          ),
          answers,
        );
      }
      if (usage !== undefined) {
        const completedTurn = events.findLast(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.completedAt !== null,
        );
        assert(completedTurn?.type === "provider_turn.updated");
        assert.deepInclude(completedTurn.providerTurn.turnTokenUsage, usage);
        assert.deepInclude(completedTurn.providerTurn.tokenUsage, contextFill);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("sends no prompt whose offer cannot be recorded", () =>
    Effect.gen(function* () {
      let sent = 0;
      const { thread } = yield* openCursorHarness({
        onSend: ({ agentId, runId }) =>
          Effect.sync(() => {
            sent += 1;
            return {
              agentId,
              runId,
              wait: Effect.succeed(cursorRunResult("finished", { id: runId })),
              cancel: Effect.void,
            };
          }),
      });
      const offer = yield* tryPromptOffer({
        startTurn: (onPromptOffer) => thread.turn("hi", { onPromptOffer }),
        sentPrompts: () => sent,
      });
      assert.deepEqual(offer, PROMPT_OFFERED_FIRST);
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("[#62637] stops a run that keeps repeating its answer without turn-ended", () =>
    Effect.gen(function* () {
      let cancelled = false;
      const { thread } = yield* openCursorHarness({
        onSend: ({ emitDelta, agentId, runId }) =>
          Effect.succeed({
            agentId,
            runId,
            // Cursor's SDK resumes from its checkpoint whenever the stream drops before turn-ended,
            // so each pass is a new step with no tool, prompt or steer behind it.
            wait: Effect.gen(function* () {
              for (let stepId = 0; stepId < 10 && !cancelled; stepId++) {
                yield* emitDelta({ type: "step-started", stepId });
                yield* emitDelta({ type: "text-delta", text: "The work is done." });
                yield* emitDelta({ type: "step-completed", stepId, stepDurationMs: 1 });
              }
              return cursorRunResult(cancelled ? "cancelled" : "finished", { id: runId });
            }),
            cancel: Effect.sync(() => {
              cancelled = true;
            }),
          }),
      });
      const { terminal } = yield* thread.turn("hi");
      assert.isTrue(cancelled, "the run repeated its answer until the SDK gave up");
      assert.equal(terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("[#65694] lets a run continue past consecutive server-side tool steps", () =>
    Effect.gen(function* () {
      let cancelled = false;
      const { thread } = yield* openCursorHarness({
        onSend: ({ emitDelta, agentId, runId }) =>
          Effect.succeed({
            agentId,
            runId,
            // Cursor runs web search and fetch on its side: it lists the requests but sends no
            // tool-call updates for them.
            wait: Effect.gen(function* () {
              for (const [stepId, callCount] of [8, 8, 0].entries()) {
                yield* emitDelta({ type: "step-started", stepId });
                yield* emitDelta({ type: "text-delta", text: "Checking sources." });
                yield* emitDelta({ type: "tool-requests-listed", callCount });
                yield* emitDelta({ type: "step-completed", stepId, stepDurationMs: 1 });
              }
              yield* emitDelta({ type: "turn-ended" });
              return cursorRunResult(cancelled ? "cancelled" : "finished", { id: runId });
            }),
            cancel: Effect.sync(() => {
              cancelled = true;
            }),
          }),
      });
      const { terminal } = yield* thread.turn("hi");
      assert.isFalse(cancelled, "the run was cancelled while it was still using web tools");
      assert.equal(terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("lets a run continue past its answer after turn-ended, a tool call or a steer", () =>
    Effect.gen(function* () {
      let cancelled = false;
      const answered = yield* Deferred.make<void>();
      const steered = yield* Deferred.make<void>();
      const { thread } = yield* openCursorHarness({
        onSend: ({ emitDelta, agentId, runId }) => {
          let stepId = 0;
          const answerTwice = Effect.gen(function* () {
            for (let pass = 0; pass < 2; pass++) {
              yield* emitDelta({ type: "step-started", stepId });
              yield* emitDelta({ type: "text-delta", text: "The work is done." });
              yield* emitDelta({ type: "step-completed", stepId: stepId++, stepDurationMs: 1 });
            }
          });
          const call = {
            callId: "read",
            modelCallId: "model-call",
            toolCall: { type: "read" as const, args: { path: "a.ts" } },
          };
          return Effect.succeed({
            agentId,
            runId,
            wait: Effect.gen(function* () {
              yield* answerTwice;
              yield* emitDelta({ type: "turn-ended" });
              yield* answerTwice;
              yield* emitDelta({ type: "tool-call-started", ...call });
              yield* emitDelta({ type: "tool-call-completed", ...call });
              yield* answerTwice;
              yield* Deferred.succeed(answered, undefined);
              yield* Deferred.await(steered);
              yield* answerTwice;
              yield* emitDelta({ type: "turn-ended" });
              return cursorRunResult("finished", { id: runId });
            }),
            steer: () =>
              Deferred.succeed(steered, undefined).pipe(Effect.as("complete_delivered" as const)),
            cancel: Effect.sync(() => {
              cancelled = true;
            }),
          });
        },
      });
      const turn = yield* thread.startTurn("hi");
      yield* Deferred.await(answered);
      yield* turn.steer("One more thing.");
      const terminal = yield* turn.awaitTerminal();
      assert.isFalse(cancelled);
      assert.equal(terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("fails standalone SDK transport diagnostics and compacts with SDK summarize", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-errors-" });
      const summarizeRequests: Array<boolean> = [];
      let sendCalls = 0;
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-transport-error-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-error",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.sync(() => {
                  sendCalls += 1;
                  summarizeRequests.push(input.summarize === true);
                  const runId = `native-cursor-run-${sendCalls}`;
                  return {
                    agentId: "native-cursor-error",
                    runId,
                    wait: Effect.succeed({
                      id: runId,
                      requestId: `native-request-${sendCalls}`,
                      status: "finished" as const,
                      model: { id: "composer-2.5" },
                      durationMs: 1,
                      result:
                        sendCalls === 1
                          ? "Error: RetriableError: WritableIterable is closed"
                          : "Summary of the conversation so far",
                    }),
                    cancel: Effect.void,
                  };
                }),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-error-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const appThread = {
        id: threadId,
        projectId: ProjectId.make("cursor-error-project"),
        createdBy: "user" as const,
        creationSource: "web" as const,
        title: "Cursor transport failure",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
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
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-error-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-error-attempt"),
        rootNodeId: NodeId.make("cursor-error-root"),
        appThread,
        message: {
          messageId: MessageId.make("cursor-error-message"),
          createdBy: "user",
          creationSource: "web",
          text: "continue",
          attachments: [],
        },
      });
      const first = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(first));
      if (Option.isSome(first)) {
        assert.equal(first.value.status, "failed");
        assert.equal(first.value.failure?.class, "transport_error");
      }

      assert.isDefined(runtime.compactThread);
      yield* runtime.compactThread!({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-compact-run"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("cursor-compact-attempt"),
        rootNodeId: NodeId.make("cursor-compact-root"),
        appThread,
        message: {
          messageId: MessageId.make("cursor-compact-message"),
          createdBy: "user",
          creationSource: "web",
          text: "ignored by compactThread",
          attachments: [],
        },
      });
      const compactionEvents = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.deepEqual(summarizeRequests, [false, true]);
      assert.notInclude(JSON.stringify(compactionEvents), "Summary of the conversation so far");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("marks failed turns as promptDropped only when Cursor did not checkpoint the run", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "cursor-v2-dropped-",
      });
      const checkpointedRuns = new Set<string>();
      let sendCalls = 0;
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-dropped-thread");
      const modelSelection = { instanceId, model: "gemini-4-neon" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-dropped",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              runCheckpointed: (runId) =>
                Effect.succeed(runId !== undefined && checkpointedRuns.has(runId)),
              send: () =>
                Effect.sync(() => {
                  sendCalls += 1;
                  const runId = `native-cursor-run-${sendCalls}`;
                  return {
                    agentId: "native-cursor-dropped",
                    runId,
                    cancel: Effect.void,
                    wait: Effect.succeed({
                      id: runId,
                      status: "error" as const,
                      error: {
                        message:
                          'AI Model Not Found Invalid parameters for registry model: "gemini-4-neon"',
                      },
                    }),
                  };
                }),
            }),
          textGenerate: () => Effect.die("unused"),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-dropped-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const appThread = {
        id: threadId,
        projectId: ProjectId.make("cursor-dropped-project"),
        createdBy: "user" as const,
        creationSource: "web" as const,
        title: "Cursor dropped prompt",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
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
      const runFailed = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn({
            threadId,
            providerThread,
            modelSelection,
            runtimePolicy,
            runId: RunId.make(`cursor-dropped-run-${ordinal}`),
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: RunAttemptId.make(`cursor-dropped-attempt-${ordinal}`),
            rootNodeId: NodeId.make(`cursor-dropped-root-${ordinal}`),
            appThread,
            message: {
              messageId: MessageId.make(`cursor-dropped-message-${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: "Resume",
              attachments: [],
            },
          });
          const events = yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          const terminal = events.find((event) => event.type === "turn.terminal");
          const turn = events.findLast(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.completedAt !== null,
          );
          return {
            terminal: terminal?.type === "turn.terminal" ? terminal : undefined,
            turn: turn?.type === "provider_turn.updated" ? turn.providerTurn : undefined,
          };
        });

      // Uncheckpointed failure: Cursor never persisted the prompt.
      const uncheckpointed = yield* runFailed(1);
      assert.equal(uncheckpointed.terminal?.status, "failed");
      assert.equal(uncheckpointed.terminal?.promptDropped, true);
      assert.equal(uncheckpointed.turn?.promptDropped, true);

      // Checkpointed failure: Cursor kept the run's prompt in its store.
      checkpointedRuns.add("native-cursor-run-2");
      const checkpointed = yield* runFailed(2);
      assert.equal(checkpointed.terminal?.status, "failed");
      assert.isUndefined(checkpointed.terminal?.promptDropped);
      assert.isUndefined(checkpointed.turn?.promptDropped);

      // After a restart no turn ends to report it, so the next turn start asks instead.
      const kept = (nativeTurnId: string) =>
        runtime.nativeTurnKept!({ providerThread, nativeTurnId });
      assert.isFalse(yield* kept("native-cursor-run-1"));
      assert.isTrue(yield* kept("native-cursor-run-2"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("[#30348] says the command sandbox is unavailable when the SDK rejects it", () =>
    Effect.gen(function* () {
      const { thread } = yield* openCursorHarness({
        onSend: () =>
          Effect.fail(
            new CursorAgentSdk.CursorAgentSdkRunnerError({
              method: "run.start",
              cause: Object.assign(
                new Error(
                  "Local SDK sandboxing was requested, but sandboxing is not supported in this environment. Disable local.sandboxOptions.enabled or remove ~/.cursor/sandbox.json to run without sandboxing.",
                ),
                { name: "ConfigurationError" },
              ),
            }),
          ),
      });
      const error = yield* Effect.flip(thread.startTurn("teste"));
      assert.match(makeProviderFailure({ cause: error }).message, /sandbox/iu);
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("sends T3 instructions to each Cursor conversation that lacks them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-device-" });
      const sentMessages: Array<string> = [];
      const rewoundAfter: Array<string> = [];
      let rewindFails = false;
      let nextRunStatus: "finished" | "error" = "finished";
      let nextSummaryCompleted: { readonly failed?: boolean } | undefined;
      let createdAgents = 0;
      const sentServers: Array<Record<string, unknown> | undefined> = [];
      let teamBlocksT3 = false;
      let outage = false;
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-device-thread");
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const setDeviceAccess = (device: boolean) =>
        mcpSessions.set({
          environmentId: EnvironmentId.make("cursor-device-environment"),
          threadId,
          providerSessionId: "cursor-device-session",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer synthetic-cursor-token",
          browserToolsAvailable: true,
          capabilities: new Set(device ? ["device", "preview"] : []),
        });
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: (openInput) => {
            const agentId = openInput.agentId ?? `native-cursor-device-${++createdAgents}`;
            return Effect.succeed({
              agentId,
              listMessages: Effect.succeed([]),
              close: Effect.void,
              rewindAfterRun: (runId) =>
                rewindFails
                  ? Effect.fail(
                      new CursorAgentSdk.CursorAgentSdkRunnerError({
                        method: "agent.rewind",
                        cause: "store unavailable",
                      }),
                    )
                  : Effect.sync(() => void rewoundAfter.push(runId)),
              send: (input) =>
                Effect.suspend(() => {
                  sentMessages.push(
                    typeof input.message === "string" ? input.message : input.message.text,
                  );
                  sentServers.push(input.options?.mcpServers);
                  // Like the SDK, team policy covers the agent's own servers as well as the turn's,
                  // and wraps its InlineMcpServersBlockedError in an UnknownAgentError.
                  const servers = [openInput.options.mcpServers, input.options?.mcpServers];
                  if (teamBlocksT3 && servers.some((set) => set?.["t3-code"])) {
                    const blocked = Object.assign(new Error("Blocked by team policy"), {
                      name: "InlineMcpServersBlockedError",
                      servers: [{ name: "t3-code", reason: "teamPolicy" }],
                    });
                    return Effect.fail(
                      new CursorAgentSdk.CursorAgentSdkRunnerError({
                        method: "run.start",
                        cause: Object.assign(new Error(blocked.message, { cause: blocked }), {
                          name: "UnknownAgentError",
                        }),
                      }),
                    );
                  }
                  if (outage) {
                    outage = false;
                    return Effect.fail(
                      new CursorAgentSdk.CursorAgentSdkRunnerError({
                        method: "run.start",
                        cause: new Error("network unreachable"),
                      }),
                    );
                  }
                  const runId = `native-cursor-run-${sentMessages.length}`;
                  const status = nextRunStatus;
                  const summaryCompleted = nextSummaryCompleted;
                  nextRunStatus = "finished";
                  nextSummaryCompleted = undefined;
                  return Effect.succeed({
                    agentId,
                    runId,
                    wait: Effect.gen(function* () {
                      if (summaryCompleted !== undefined) {
                        yield* input.onDelta!({
                          type: "summary-completed",
                          ...summaryCompleted,
                        }).pipe(Effect.orDie);
                      }
                      return {
                        id: runId,
                        requestId: `native-request-${sentMessages.length}`,
                        status,
                        ...(status === "error" ? { error: { message: "transient failure" } } : {}),
                        model: { id: input.options?.model?.id ?? "composer-2.5" },
                        durationMs: 1,
                      };
                    }),
                    cancel: Effect.void,
                  });
                }),
            });
          },
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-device-session"),
        modelSelection,
        runtimePolicy,
      });
      let providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const appThread = {
        id: threadId,
        projectId: ProjectId.make("cursor-device-project"),
        createdBy: "user" as const,
        creationSource: "web" as const,
        title: "Cursor devices",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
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
      // Starts at run 5: a conversation from before device instructions existed, now resumed.
      let runOrdinal = 4;
      let lastProviderTurn: OrchestrationV2ProviderTurn | undefined;
      let notices = 0;
      const send = Effect.fnUntraced(function* (
        compact = false,
        nativeThreadHasTurns?: boolean,
        options?: {
          readonly model?: string;
          readonly status?: "finished" | "error";
          readonly summaryCompleted?: { readonly failed?: boolean };
        },
      ) {
        runOrdinal += 1;
        nextRunStatus = options?.status ?? "finished";
        nextSummaryCompleted = options?.summaryCompleted;
        const turnModelSelection =
          options?.model === undefined ? modelSelection : { instanceId, model: options.model };
        const turnInput = {
          threadId,
          providerThread,
          modelSelection: turnModelSelection,
          runtimePolicy,
          ...(nativeThreadHasTurns === undefined ? {} : { nativeThreadHasTurns }),
          runId: RunId.make(`cursor-device-run-${runOrdinal}`),
          runOrdinal,
          providerTurnOrdinal: runOrdinal,
          attemptId: RunAttemptId.make(`cursor-device-attempt-${runOrdinal}`),
          rootNodeId: NodeId.make(`cursor-device-root-${runOrdinal}`),
          appThread,
          message: {
            messageId: MessageId.make(`cursor-device-message-${runOrdinal}`),
            createdBy: "user" as const,
            creationSource: "web" as const,
            text: "Open the app.",
            attachments: [],
          },
        };
        yield* compact ? runtime.compactThread!(turnInput) : runtime.startTurn(turnInput);
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const providerTurn = events.findLast((event) => event.type === "provider_turn.updated");
        if (providerTurn?.type === "provider_turn.updated")
          lastProviderTurn = providerTurn.providerTurn;
        notices = events.filter(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        ).length;
        const sent = sentMessages.at(-1)!;
        return {
          orchestration: sent.includes("## AgentVela orchestration"),
          devices: sent.includes("## AgentVela devices"),
          browser: sent.includes("## AgentVela browser"),
          runtime: sent.includes("<runtime_info>"),
        };
      });
      const told = (orchestration: boolean, devices: boolean, runtime: boolean) => ({
        orchestration,
        devices,
        browser: devices,
        runtime,
      });

      yield* setDeviceAccess(true);
      assert.deepEqual(yield* send(), told(false, true, true));
      assert.deepEqual(yield* send(), told(false, false, false));
      yield* send(true);
      assert.deepEqual(
        yield* send(),
        told(true, true, true),
        "compaction drops what the conversation was told",
      );
      yield* setDeviceAccess(false);
      assert.deepEqual(yield* send(), told(false, false, false));
      yield* setDeviceAccess(true);
      assert.deepEqual(yield* send(), told(false, true, false), "device access turned on later");
      assert.deepEqual(yield* send(), told(false, false, false));

      assert.deepEqual(
        yield* send(false, undefined, { model: "gemini-4-neon", status: "error" }),
        told(false, false, true),
        "a model change resends runtime instructions",
      );
      assert.deepEqual(
        yield* send(),
        told(false, false, true),
        "reverting after a failed model-change run resends runtime instructions",
      );
      assert.include(sentMessages.at(-1)!, "as composer-2.5");
      assert.deepEqual(
        yield* send(false, undefined, { status: "error" }),
        told(false, false, false),
        "an unchanged turn omits runtime instructions even when it fails",
      );
      assert.deepEqual(
        yield* send(),
        told(false, false, false),
        "a failed unchanged turn keeps delivered runtime instructions",
      );
      assert.deepEqual(
        yield* send(false, undefined, { model: "gemini-4-neon", status: "error" }),
        told(false, false, true),
      );
      assert.deepEqual(
        yield* send(false, undefined, { model: "gemini-4-neon" }),
        told(false, false, true),
        "a failed turn does not record runtime instructions as delivered",
      );
      assert.include(sentMessages.at(-1)!, "as gemini-4-neon");
      assert.deepEqual(
        yield* send(false, undefined, {
          model: "gemini-4-neon",
          summaryCompleted: { failed: true },
        }),
        told(false, false, false),
      );
      assert.deepEqual(
        yield* send(false, undefined, {
          model: "gemini-4-neon",
          summaryCompleted: {},
        }),
        told(false, false, false),
        "a failed auto-compaction keeps delivered instructions",
      );
      assert.deepEqual(
        yield* send(false, undefined, { model: "gemini-4-neon" }),
        told(true, true, true),
        "auto-compaction drops what the conversation was told",
      );
      assert.deepEqual(
        yield* send(false, undefined, { model: "gemini-4-neon" }),
        told(false, false, false),
      );

      const keptTurn = lastProviderTurn!;
      yield* send(false, undefined, { model: "gemini-4-neon" });
      const rollbackToKept = runtime.rollbackThread({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cursor-device-kept-checkpoint"),
          appRunOrdinal: runOrdinal - 1,
          providerTurn: keptTurn,
        },
        providerThreadTurns: [keptTurn],
      });
      rewindFails = true;
      yield* Effect.flip(rollbackToKept);
      rewindFails = false;
      assert.deepEqual(
        yield* send(false, true, { model: "gemini-4-neon" }),
        told(false, false, false),
        "a failed rewind leaves the conversation, and what it was told, unchanged",
      );
      const rewound = yield* rollbackToKept;
      // The rewind closed the SDK session, so the next send launches one.
      assert.equal(runtime.providerSession.startupPhase, "launch");
      assert.deepEqual(rewoundAfter, [keptTurn.nativeTurnRef?.nativeId]);
      assert.deepEqual(
        rewound.providerThread.nativeThreadRef,
        providerThread.nativeThreadRef,
        "Cursor rewinds the same agent",
      );
      assert.deepEqual(
        yield* send(false, true, { model: "gemini-4-neon" }),
        told(true, true, true),
        "the rewound conversation may have dropped instructions a later turn carried",
      );

      const rolledBack = yield* runtime.rollbackThread({
        providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("cursor-device-checkpoint"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [],
      });
      assert.strictEqual(rolledBack.providerThread.id, providerThread.id);
      assert.notStrictEqual(
        rolledBack.providerThread.nativeThreadRef?.nativeId,
        providerThread.nativeThreadRef?.nativeId,
        "a rollback to the thread's start has no checkpoint to rewind onto",
      );
      providerThread = rolledBack.providerThread;
      assert.deepEqual(
        yield* send(false, false, { model: "gemini-4-neon" }),
        told(true, true, true),
        "the fresh agent after a rollback has been told nothing",
      );

      // A team MCP policy blocks T3's server. A retry that fails for another reason leaves the
      // block to be found, and told, on the next turn.
      teamBlocksT3 = true;
      outage = true;
      yield* Effect.flip(send(false, false));
      assert.deepEqual(
        yield* send(false, false),
        told(false, false, true),
        "a turn without T3's server leaves out its instructions",
      );
      assert.isUndefined(sentServers.at(-1));
      assert.property(sentServers.at(-2), "t3-code");
      assert.equal(notices, 1);
      assert.deepEqual(yield* send(), told(false, false, false));
      assert.isUndefined(sentServers.at(-1));
      assert.equal(notices, 0, "later turns skip the blocked server without another notice");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("carries a dropped prompt forward, and resumes a checkpointed one natively", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-steer-" });
      const sentMessages: Array<string> = [];
      const resumedRuns: Array<number> = [];
      // Cursor keeps a cancelled run in the conversation only once it saved a checkpoint.
      const checkpointedRuns = new Set<string>();
      const runEnds: Array<Deferred.Deferred<"finished" | "cancelled">> = [];
      const runDeltas: Array<(update: InteractionUpdate) => Effect.Effect<void>> = [];
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-steer-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-steer",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              runCheckpointed: (runId) =>
                Effect.succeed(
                  runId === undefined
                    ? checkpointedRuns.has(`native-cursor-run-${sentMessages.length}`)
                    : checkpointedRuns.has(runId),
                ),
              send: (input) =>
                Effect.gen(function* () {
                  if (input.resume === true) resumedRuns.push(sentMessages.length + 1);
                  sentMessages.push(
                    typeof input.message === "string" ? input.message : input.message.text,
                  );
                  const runId = `native-cursor-run-${sentMessages.length}`;
                  const ended = yield* Deferred.make<"finished" | "cancelled">();
                  runEnds.push(ended);
                  runDeltas.push((update) => input.onDelta!(update).pipe(Effect.orDie));
                  return {
                    agentId: "native-cursor-steer",
                    runId,
                    // Cursor drops a cancelled run's prompt from the agent's conversation.
                    wait: Deferred.await(ended).pipe(
                      Effect.map((status) => ({
                        id: runId,
                        requestId: `native-request-${sentMessages.length}`,
                        status,
                        model: { id: "composer-2.5" },
                        durationMs: 1,
                      })),
                    ),
                    cancel: Deferred.succeed(ended, "cancelled"),
                  };
                }),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-steer-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const appThread = {
        id: threadId,
        projectId: ProjectId.make("cursor-steer-project"),
        createdBy: "user" as const,
        creationSource: "web" as const,
        title: "Cursor steer",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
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
      const turnInput = (runOrdinal: number, text: string) => ({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make(`cursor-steer-run-${runOrdinal}`),
        runOrdinal,
        providerTurnOrdinal: runOrdinal,
        attemptId: RunAttemptId.make(`cursor-steer-attempt-${runOrdinal}`),
        rootNodeId: NodeId.make(`cursor-steer-root-${runOrdinal}`),
        appThread,
        message: {
          messageId: MessageId.make(`cursor-steer-message-${runOrdinal}`),
          createdBy: "user" as const,
          creationSource: "web" as const,
          text,
          attachments: [],
        },
      });
      const { message: _message, ...resumeBase } = turnInput(4, "");
      const resumeInput = (runOrdinal: number) => ({
        ...resumeBase,
        runId: RunId.make(`cursor-steer-run-${runOrdinal}`),
        runOrdinal,
        providerTurnOrdinal: runOrdinal,
        attemptId: RunAttemptId.make(`cursor-steer-attempt-${runOrdinal}`),
        messageId: MessageId.make(`cursor-steer-message-${runOrdinal}`),
      });
      const unknown = yield* Effect.flip(runtime.resumeTurn!(resumeInput(1)));
      assert(unknown._tag === "ProviderAdapterTurnStartError");
      assert.strictEqual(
        (unknown.cause as { readonly _tag?: string })._tag,
        "ProviderResumeUnsupportedError",
        "nothing Cursor checkpointed and no known stopped request: nothing to resume",
      );
      assert.lengthOf(sentMessages, 0);

      const firstPrompt = "Write me a 1000 word story about a dog.";
      const steerText = "No wait, a pig please.";

      yield* runtime.startTurn(turnInput(1, firstPrompt));
      const started = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "provider_turn.updated"),
          Stream.runHead,
        ),
      );
      assert(started.type === "provider_turn.updated");
      yield* runtime.interruptTurn({ providerThread, providerTurnId: started.providerTurn.id });
      assert.isTrue(
        yield* runtime.nativeTurnKept!({
          providerThread,
          nativeTurnId: started.providerTurn.nativeTurnRef!.nativeId!,
        }),
        "a live session replays the stopped request itself, so the server must not resend it too",
      );
      yield* runtime.startTurn(turnInput(2, steerText));

      assert.lengthOf(sentMessages, 2);
      const steered = sentMessages[1]!;
      assert.include(steered, steerText);
      assert.include(
        steered,
        firstPrompt,
        "the interrupted prompt is missing from the run that replaces it",
      );
      assert.include(
        steered,
        "<runtime_info>",
        "an interrupted first run did not deliver runtime instructions",
      );

      yield* Deferred.succeed(runEnds[1]!, "finished");
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal" && event.status === "completed"),
        Stream.runHead,
      );
      yield* runtime.startTurn(turnInput(3, "Now a cow."));
      assert.notInclude(sentMessages[2]!, firstPrompt, "a finished turn carries nothing forward");
      assert.notInclude(
        sentMessages[2]!,
        "<runtime_info>",
        "a finished turn delivered runtime instructions",
      );

      const interruptRunning = Effect.gen(function* () {
        const running = Option.getOrThrow(
          yield* runtime.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider_turn.updated" && event.providerTurn.status === "running",
            ),
            Stream.runHead,
          ),
        );
        assert(running.type === "provider_turn.updated");
        yield* runtime.interruptTurn({ providerThread, providerTurnId: running.providerTurn.id });
      });

      // Stopped before Cursor checkpointed it: resume replays the exact request Cursor dropped.
      yield* interruptRunning;
      yield* runtime.resumeTurn!(resumeInput(4));
      assert.deepEqual(resumedRuns, []);
      assert.strictEqual(sentMessages[3], sentMessages[2]);

      // Stopped after a checkpoint: Cursor's own ResumeAction continues it, with no message.
      checkpointedRuns.add("native-cursor-run-4");
      yield* interruptRunning;
      yield* runtime.resumeTurn!(resumeInput(5));
      assert.deepEqual(resumedRuns, [5]);
      assert.strictEqual(sentMessages[4], "");

      // The resumed run is stopped before its own checkpoint; the request is still in history.
      yield* interruptRunning;
      yield* runtime.resumeTurn!(resumeInput(6));
      assert.deepEqual(resumedRuns, [5, 6]);

      yield* interruptRunning;
      yield* runtime.startTurn(turnInput(7, "Make it shorter."));
      assert.notInclude(
        sentMessages[6]!,
        "Now a cow.",
        "a request Cursor checkpointed is not carried forward",
      );

      // A turn that ended without a Stop (a usage limit, say) resumes from Cursor's checkpoint,
      // and stays resumable when that resume is stopped before saving its own.
      checkpointedRuns.add("native-cursor-run-7");
      yield* Deferred.succeed(runEnds[6]!, "finished");
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal" && event.status === "completed"),
        Stream.runHead,
      );
      yield* runtime.resumeTurn!(resumeInput(8));
      yield* interruptRunning;
      yield* runtime.resumeTurn!(resumeInput(9));
      assert.deepEqual(resumedRuns, [5, 6, 8, 9]);

      // Compaction before a checkpointed stop invalidates the interrupted run's runtime instructions,
      // so a subsequent native resume completion must not suppress them on the follow-up turn.
      yield* Deferred.succeed(runEnds[8]!, "finished");
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal" && event.status === "completed"),
        Stream.runHead,
      );
      const neonSelection = { instanceId, model: "gemini-4-neon" };
      yield* runtime.startTurn({
        ...turnInput(10, "Switch model."),
        modelSelection: neonSelection,
      });
      assert.include(sentMessages[9]!, "as gemini-4-neon");
      yield* runDeltas[9]!({ type: "summary-completed" });
      checkpointedRuns.add("native-cursor-run-10");
      yield* interruptRunning;
      yield* runtime.resumeTurn!({ ...resumeInput(11), modelSelection: neonSelection });
      assert.strictEqual(sentMessages[10], "");
      yield* Deferred.succeed(runEnds[10]!, "finished");
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal" && event.status === "completed"),
        Stream.runHead,
      );
      yield* runtime.startTurn({
        ...turnInput(12, "After resume."),
        modelSelection: neonSelection,
      });
      assert.include(
        sentMessages[11]!,
        "as gemini-4-neon",
        "native resume after compaction must not mark invalidated runtime instructions delivered",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("projects Cursor directory trees and lint diagnostics as file search results", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-search-" });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-search-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const emptyLsNode = {
        childrenDirs: [],
        childrenFiles: [],
        childrenWereProcessed: true,
        fullSubtreeExtensionCounts: {},
        numFiles: 0,
      };
      const updates: ReadonlyArray<InteractionUpdate> = [
        ...(["tool-call-started", "tool-call-completed"] as const).map((type) => ({
          type,
          modelCallId: "native-model-call",
          callId: "mcp-weather",
          toolCall: {
            type: "mcp" as const,
            args: {
              providerIdentifier: "weather",
              toolName: "get_weather",
              args: { city: "Berlin" },
            },
            ...(type === "tool-call-completed"
              ? {
                  result: {
                    status: "success" as const,
                    value: {
                      content: [
                        { text: { text: "Preview complete" } },
                        { image: { data: "iVBORw0KGgo=", mimeType: "image/png" } },
                      ],
                      isError: false,
                    },
                  },
                }
              : {}),
          },
        })),
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "read-file",
          toolCall: {
            type: "read",
            args: { path: "src/env.ts" },
            result: {
              status: "success",
              value: { fileSize: 12, content: "---\nfile body", totalLines: 2 },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "ls-nested",
          toolCall: {
            type: "ls",
            args: { path: workspace },
            result: {
              status: "success",
              value: {
                directoryTreeRoot: {
                  ...emptyLsNode,
                  absPath: workspace,
                  childrenFiles: [{ name: "README.md" }],
                  childrenDirs: [
                    {
                      ...emptyLsNode,
                      absPath: path.join(workspace, "src"),
                      childrenFiles: [{ name: "index.ts" }],
                      childrenDirs: [
                        {
                          ...emptyLsNode,
                          absPath: path.join(workspace, "src", "nested"),
                          childrenFiles: [{ name: "util.ts" }],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "ls-empty",
          toolCall: {
            type: "ls",
            args: { path: path.join(workspace, "empty") },
            result: {
              status: "success",
              value: {
                directoryTreeRoot: { ...emptyLsNode, absPath: path.join(workspace, "empty") },
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "ls-failed",
          toolCall: {
            type: "ls",
            args: { path: path.join(workspace, "missing") },
            result: { status: "error", error: "ENOENT" },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "grep-failed",
          toolCall: {
            type: "grep",
            args: { pattern: "TODO", path: "src" },
            result: { status: "error", error: "search failed" },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "grep-counts",
          toolCall: {
            type: "grep",
            args: { pattern: "TODO", outputMode: "count" },
            result: {
              status: "success",
              value: {
                workspaceResults: {
                  [workspace]: {
                    type: "count",
                    output: {
                      counts: [
                        { file: "src/a.ts", count: 1 },
                        { file: "src/b.ts", count: 3 },
                      ],
                      total: 4,
                    },
                  },
                },
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "glob-failed",
          toolCall: {
            type: "glob",
            args: { globPattern: "*.ts" },
            result: { status: "error", error: "search failed" },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "lints",
          toolCall: {
            type: "readLints",
            args: { paths: ["src/a.ts", "src/b.ts"] },
            result: {
              status: "success",
              value: {
                totalFiles: 2,
                totalDiagnostics: 3,
                fileDiagnostics: [
                  {
                    path: "src/a.ts",
                    diagnosticsCount: 2,
                    diagnostics: [
                      {
                        message: "Unused variable",
                        code: "TS6133",
                        source: "ts",
                        severity: "warning",
                        range: { start: { line: 0, character: 4 } },
                      },
                      {
                        message: "Cannot find name",
                        code: "TS2304",
                        source: "ts",
                        severity: "error",
                        range: { start: { line: 11 } },
                      },
                    ],
                  },
                  {
                    path: "src/b.ts",
                    diagnosticsCount: 1,
                    diagnostics: [
                      {
                        message: "File-level diagnostic",
                        code: "TS0",
                        source: "ts",
                        severity: "information",
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "lints-empty",
          toolCall: {
            type: "readLints",
            args: { paths: ["src/clean.ts"] },
            result: {
              status: "success",
              value: {
                totalFiles: 1,
                totalDiagnostics: 0,
                fileDiagnostics: [{ path: "src/clean.ts", diagnosticsCount: 0, diagnostics: [] }],
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "lints-failed",
          toolCall: {
            type: "readLints",
            args: { paths: ["src/a.ts"] },
            result: { status: "error", error: { errorMessage: "lint failed" } },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "lints-odd",
          toolCall: {
            type: "readLints",
            args: { paths: ["b.ts"] },
            result: { status: "error", error: { message: "failed", code: 7 } },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "shell-denied",
          toolCall: {
            type: "shell",
            args: { command: "git log" },
            result: {
              status: "error",
              error: {
                command: "git log",
                error: "Not allowed in readonly mode.",
                isReadonly: true,
              },
            },
          },
        },
        {
          type: "tool-call-completed",
          modelCallId: "native-model-call",
          callId: "shell-timeout",
          toolCall: {
            type: "shell",
            args: { command: "sleep 9" },
            result: {
              status: "error",
              error: {
                message: "Command timed out",
                command: "sleep 9",
                workingDirectory: "/repo",
              },
            },
          },
        },
        ...["slow-shell", "fast-shell"].map((callId) => ({
          type: "tool-call-started" as const,
          modelCallId: "native-model-call",
          callId,
          toolCall: { type: "shell" as const, args: { command: callId } },
        })),
        {
          type: "shell-tool-call-delta",
          callId: "slow-shell",
          modelCallId: "native-model-call",
          stream: "stdout",
          content: "tick 1\n",
        },
        {
          type: "shell-output-delta",
          event: { case: "exit", value: { code: 0 }, toolCallId: "slow-shell" },
        },
      ];
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-search",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.gen(function* () {
                  for (const update of updates) {
                    if (input.onDelta !== undefined) {
                      yield* input.onDelta(update).pipe(Effect.orDie);
                    }
                  }
                  return {
                    agentId: "native-cursor-search",
                    runId: "native-cursor-run",
                    wait: Effect.succeed({
                      id: "native-cursor-run",
                      requestId: "native-request",
                      status: "finished" as const,
                      model: { id: "composer-2.5" },
                      durationMs: 1,
                    }),
                    cancel: Effect.void,
                  };
                }),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-search-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-search-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-search-attempt"),
        rootNodeId: NodeId.make("cursor-search-root"),
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-search-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Cursor search results",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        message: {
          messageId: MessageId.make("cursor-search-message"),
          createdBy: "user",
          creationSource: "web",
          text: "inspect the workspace",
          attachments: [],
        },
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const mcpItems = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.toolName === "mcp__weather__get_weather"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        mcpItems.map((item) => item.status),
        ["running", "completed"],
      );
      for (const item of mcpItems) {
        assert.equal(item.title, "get weather");
        assert.deepEqual(item.toolSource, {
          key: "mcp:weather",
          name: "weather",
          kind: "integration",
        });
        assert.deepEqual(item.input, { city: "Berlin" });
      }
      const shellItemIds = new Map(
        events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
            ? [[event.turnItem.id, event.turnItem.input] as const]
            : [],
        ),
      );
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "command_output.delta"
            ? [{ command: shellItemIds.get(event.itemId), chunk: event.chunk }]
            : [],
        ),
        [{ command: "slow-shell", chunk: "tick 1\n" }],
      );
      assert.deepEqual(toolOutputImages(mcpItems.at(-1)?.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]);
      const fileSearchItems = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "file_search" &&
        event.turnItem.status !== "running"
          ? [event.turnItem]
          : [],
      );
      const readItems = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "dynamic_tool" &&
        event.turnItem.toolName === "Read" &&
        event.turnItem.status === "completed"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        readItems.map((item) => ({ title: item.title, input: item.input })),
        [{ title: "Read src/env.ts", input: { path: "src/env.ts" } }],
      );
      assert.deepEqual(
        fileSearchItems.map((item) => ({
          pattern: item.pattern,
          status: item.status,
          results: item.results,
        })),
        [
          {
            pattern: workspace,
            status: "completed",
            results: [
              { fileName: path.join(workspace, "README.md") },
              { fileName: path.join(workspace, "src", "index.ts") },
              { fileName: path.join(workspace, "src", "nested", "util.ts") },
            ],
          },
          {
            pattern: path.join(workspace, "empty"),
            status: "completed",
            results: undefined,
          },
          {
            pattern: path.join(workspace, "missing"),
            status: "failed",
            results: [{ fileName: path.join(workspace, "missing"), preview: "ENOENT" }],
          },
          {
            pattern: "TODO",
            status: "failed",
            results: [{ fileName: "src", preview: "search failed" }],
          },
          {
            pattern: "TODO",
            status: "completed",
            results: [
              { fileName: "src/a.ts", preview: "1 match" },
              { fileName: "src/b.ts", preview: "3 matches" },
            ],
          },
          {
            pattern: "*.ts",
            status: "failed",
            results: [{ fileName: ".", preview: "search failed" }],
          },
          {
            pattern: "src/a.ts, src/b.ts",
            status: "completed",
            results: [
              { fileName: "src/a.ts", line: 1, column: 5, preview: "Unused variable" },
              { fileName: "src/a.ts", line: 12, preview: "Cannot find name" },
              { fileName: "src/b.ts", preview: "File-level diagnostic" },
            ],
          },
          {
            pattern: "src/clean.ts",
            status: "completed",
            results: undefined,
          },
          {
            pattern: "src/a.ts",
            status: "failed",
            results: [{ fileName: "src/a.ts", preview: "lint failed" }],
          },
          {
            pattern: "b.ts",
            status: "failed",
            results: [
              {
                fileName: "b.ts",
                preview: JSON.stringify({ message: "failed", code: 7 }, null, 2),
              },
            ],
          },
        ],
      );
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "failed"
            ? [event.turnItem.output]
            : [],
        ),
        ["Not allowed in readonly mode.", "Command timed out"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("projects subagent directory trees Cursor serialized without empty lists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-task-ls-" });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-task-ls-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      // The SDK serializes subagent steps with protobuf toJson(), which omits empty repeated fields.
      const conversationSteps = [
        {
          toolCall: {
            toolCallId: "tool:ls",
            lsToolCall: {
              args: { path: workspace },
              result: {
                success: {
                  directoryTreeRoot: {
                    absPath: workspace,
                    childrenWereProcessed: true,
                    childrenDirs: [
                      {
                        absPath: path.join(workspace, "src"),
                        childrenFiles: [{ name: "index.ts" }],
                        childrenWereProcessed: true,
                        numFiles: 1,
                      },
                    ],
                  },
                },
              },
            },
          },
        },
        {
          toolCall: {
            toolCallId: "tool:lints",
            readLintsToolCall: { args: {}, result: { success: {} } },
          },
        },
        {
          toolCall: {
            toolCallId: "tool:lints-clean-file",
            readLintsToolCall: {
              args: {},
              result: { success: { fileDiagnostics: [{ path: "src/clean.ts" }] } },
            },
          },
        },
        {
          toolCall: {
            toolCallId: "tool:mcp",
            mcpToolCall: {
              args: { providerIdentifier: "docs", toolName: "lookup", args: { query: "ls" } },
              result: { success: {} },
            },
          },
        },
      ];
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-task-ls",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.gen(function* () {
                  const args = {
                    description: "Explore",
                    prompt: "List the workspace.",
                    subagentType: { kind: "unspecified" as const },
                    agentId: "cursor-task-agent",
                    mode: "unspecified" as const,
                  };
                  yield* input.onDelta!({
                    type: "tool-call-started",
                    modelCallId: "model-call",
                    callId: "task-call",
                    toolCall: { type: "task", args },
                  });
                  yield* input.onDelta!({
                    type: "tool-call-completed",
                    modelCallId: "model-call",
                    callId: "task-call",
                    toolCall: {
                      type: "task",
                      args,
                      result: {
                        status: "success",
                        value: {
                          conversationSteps,
                          isBackground: false,
                          backgroundReason: "unspecified",
                        },
                      },
                    },
                  });
                  return {
                    agentId: "native-cursor-task-ls",
                    runId: "native-cursor-run",
                    wait: Effect.succeed({
                      id: "native-cursor-run",
                      requestId: "native-request",
                      status: "finished" as const,
                      model: { id: "composer-2.5" },
                      durationMs: 1,
                    }),
                    cancel: Effect.void,
                  };
                }).pipe(Effect.orDie),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-task-ls-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-task-ls-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-task-ls-attempt"),
        rootNodeId: NodeId.make("cursor-task-ls-root"),
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-task-ls-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Cursor subagent ls",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        message: {
          messageId: MessageId.make("cursor-task-ls-message"),
          createdBy: "user",
          creationSource: "web",
          text: "List the workspace with a subagent.",
          attachments: [],
        },
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "completed");
      const childThreadId = events.findLast((event) => event.type === "subagent.updated")?.subagent
        .childThreadId;
      assert.isDefined(childThreadId);
      assert.deepEqual(
        events.flatMap((event): ReadonlyArray<unknown> => {
          if (event.type !== "turn_item.updated" || event.turnItem.threadId !== childThreadId) {
            return [];
          }
          const item = event.turnItem;
          return item.type === "file_search"
            ? [{ status: item.status, pattern: item.pattern, results: item.results ?? [] }]
            : item.type === "dynamic_tool"
              ? [{ status: item.status, toolName: item.toolName, output: item.output }]
              : [];
        }),
        [
          {
            status: "completed",
            pattern: workspace,
            results: [{ fileName: path.join(workspace, "src", "index.ts") }],
          },
          { status: "completed", pattern: "", results: [] },
          { status: "completed", pattern: "", results: [] },
          {
            status: "completed",
            toolName: "mcp__docs__lookup",
            output: { content: [], isError: false },
          },
        ],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("streams Cursor Task updates into the child thread before the task completes", () =>
    Effect.gen(function* () {
      const read = { type: "read" as const, args: { path: "package.json" } };
      const { events, childThreadId } = yield* runCursorTaskTurn(
        [
          { type: "thinking-delta", text: "Reading package.json." },
          { type: "thinking-completed", thinkingDurationMs: 1 },
          { type: "text-delta", text: "Looking." },
          { type: "step-completed", stepId: 1, stepDurationMs: 1 },
          { type: "text-delta", text: "Reading it." },
          {
            type: "tool-call-started",
            modelCallId: "nested",
            callId: "nested-read",
            toolCall: read,
          },
          {
            type: "tool-call-completed",
            modelCallId: "nested",
            callId: "nested-read",
            toolCall: {
              ...read,
              result: {
                status: "success",
                value: { content: '{"name":"fixture"}', totalLines: 1, fileSize: 18 },
              },
            },
          },
        ],
        [
          { assistantMessage: { text: "Looking." } },
          { assistantMessage: { text: "Reading it." } },
          {
            toolCall: {
              toolCallId: "nested-read",
              readToolCall: { args: { path: "package.json" }, result: { success: {} } },
            },
          },
          { assistantMessage: { text: "The name is fixture." } },
        ],
      );
      const taskCompletedAt = events.findIndex(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      const childItems = events.flatMap((event, index) =>
        event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId
          ? [{ index, item: event.turnItem }]
          : [],
      );
      for (const type of ["reasoning", "dynamic_tool", "assistant_message"] as const) {
        assert.isTrue(
          childItems.some(({ index, item }) => item.type === type && index < taskCompletedAt),
          `${type} reached the child thread before the task completed`,
        );
      }
      assert.deepEqual(
        childItems.flatMap(({ item }): ReadonlyArray<unknown> =>
          item.status !== "completed"
            ? []
            : item.type === "reasoning" || item.type === "assistant_message"
              ? [{ type: item.type, text: item.text }]
              : item.type === "dynamic_tool"
                ? [{ type: item.type, toolName: item.toolName }]
                : [],
        ),
        [
          { type: "reasoning", text: "Reading package.json." },
          { type: "assistant_message", text: "Looking." },
          { type: "assistant_message", text: "Reading it." },
          { type: "dynamic_tool", toolName: "Read" },
          { type: "assistant_message", text: "The name is fixture." },
        ],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("coalesces streamed Cursor text and reasoning chunks between flushes", () =>
    Effect.gen(function* () {
      const chunks = (prefix: string, count: number) =>
        Array.from({ length: count }, (_, index) => `${prefix}${index} `);
      const rootReasoning = chunks("r", 40);
      const rootText = chunks("t", 80);
      const childText = chunks("c", 40);
      const { events, childThreadId } = yield* runCursorTaskTurn(
        [
          ...childText.map((text) => ({ type: "text-delta", text }) as const),
          { type: "step-completed", stepId: 1, stepDurationMs: 1 },
        ],
        [{ assistantMessage: { text: childText.join("") } }],
        [
          ...rootReasoning.map((text) => ({ type: "thinking-delta", text }) as const),
          ...rootText.map((text) => ({ type: "text-delta", text }) as const),
        ],
      );
      const textEvents = events.filter(
        (event) =>
          (event.type === "message.updated" && event.message.role === "assistant") ||
          (event.type === "node.updated" &&
            (event.node.kind === "assistant_message" || event.node.kind === "reasoning")) ||
          (event.type === "turn_item.updated" &&
            (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")),
      );
      // One opening and one completed snapshot per segment: root reasoning (node + item),
      // root answer and child answer (node + message + item).
      assert.equal(textEvents.length, 2 * 2 + 2 * 3 + 2 * 3, "text snapshots per streamed chunk");
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.status === "completed" &&
          (event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning")
            ? [{ child: event.turnItem.threadId === childThreadId, text: event.turnItem.text }]
            : [],
        ),
        [
          { child: true, text: childText.join("") },
          { child: false, text: rootReasoning.join("") },
          { child: false, text: rootText.join("") },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("flushes pending Cursor text on its timer and completes it before the next tool", () =>
    Effect.gen(function* () {
      const text = (value: string): InteractionUpdate => ({ type: "text-delta", text: value });
      const { harness, thread } = yield* openCursorHarness({
        agentId: "native-cursor-flush",
        onSend: ({ emitDelta, agentId }) =>
          Effect.succeed({
            agentId,
            runId: "native-cursor-run",
            wait: Effect.gen(function* () {
              for (const value of ["a", "b", "c"]) yield* emitDelta(text(value));
              yield* TestClock.adjust("50 millis");
              yield* emitDelta(text("d"));
              yield* emitDelta(toolDelta("tool-call-started", "read-1", readTool("a.txt")));
              yield* TestClock.adjust("50 millis");
              yield* emitDelta(
                toolDelta("tool-call-completed", "read-1", readTool("a.txt", "ok\n")),
              );
              return cursorRunResult("finished");
            }),
            cancel: Effect.void,
          }),
      });
      const { terminal } = yield* thread.turn("hi");
      assert.equal(terminal.status, "completed");
      assert.deepEqual(
        harness
          .events()
          .flatMap((event) =>
            event.type === "message.updated"
              ? [`${event.message.text}:${event.message.streaming ? "live" : "done"}`]
              : event.type === "node.updated"
                ? [`${event.node.kind}:${event.node.status}`]
                : [],
          ),
        [
          "assistant_message:running",
          "a:live",
          "abc:live",
          "assistant_message:completed",
          "abcd:done",
          "tool_call:running",
          "tool_call:completed",
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("fills a Cursor Task child from its saved steps where live updates fell short", () =>
    Effect.gen(function* () {
      const { events, childThreadId } = yield* runCursorTaskTurn(
        [
          { type: "step-started", stepId: 1 },
          {
            type: "tool-call-started",
            modelCallId: "nested",
            callId: "open",
            toolCall: { type: "read", args: { path: "open.json" } },
          },
          {
            type: "tool-call-started",
            modelCallId: "nested",
            callId: "lost",
            toolCall: { type: "read", args: { path: "lost.json" } },
          },
          {
            type: "tool-call-completed",
            modelCallId: "nested",
            callId: "live",
            toolCall: {
              type: "read",
              args: { path: "live.json" },
              result: {
                status: "success",
                value: { content: "{}", totalLines: 1, fileSize: 2 },
              },
            },
          },
          { type: "step-completed", stepId: 1, stepDurationMs: 1 },
        ],
        [
          {
            toolCall: {
              toolCallId: "open",
              readToolCall: { args: { path: "open.json" }, result: { success: {} } },
            },
          },
          {
            toolCall: {
              toolCallId: "live",
              readToolCall: { args: { path: "live.json" }, result: { success: {} } },
            },
          },
          {
            toolCall: {
              toolCallId: "saved",
              readToolCall: { args: { path: "saved.json" }, result: { success: {} } },
            },
          },
          { assistantMessage: { text: "Saved answer." } },
        ],
      );
      const finalItems = new Map<string, string>();
      for (const event of events) {
        if (event.type !== "turn_item.updated" || event.turnItem.threadId !== childThreadId) {
          continue;
        }
        const item = event.turnItem;
        if (item.type === "dynamic_tool") {
          finalItems.set(item.title ?? "", item.status);
        } else if (item.type === "assistant_message") {
          finalItems.set(item.text, item.status);
        }
      }
      assert.deepEqual(Object.fromEntries(finalItems), {
        "Read open.json": "completed",
        "Read lost.json": "interrupted",
        "Read live.json": "completed",
        "Read saved.json": "completed",
        "Saved answer.": "completed",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("keeps saved Cursor Task steps without call IDs as separate child items", () =>
    Effect.gen(function* () {
      const readTool = (filePath: string, content: string) => ({
        type: "read" as const,
        args: { path: filePath },
        result: {
          status: "success" as const,
          value: { content, totalLines: 1, fileSize: content.length },
        },
      });
      const { events, childThreadId } = yield* runCursorTaskTurn(
        [],
        [
          { toolCall: { readToolCall: { args: { path: "one.json" }, result: { success: {} } } } },
          { toolCall: { readToolCall: { args: { path: "two.json" }, result: { success: {} } } } },
          { type: "toolCall", message: readTool("three.json", "{}") },
          { type: "toolCall", message: readTool("four.json", "{}") },
          {
            toolCall: {
              toolCallId: "1",
              readToolCall: { args: { path: "five.json" }, result: { success: {} } },
            },
          },
        ],
      );
      const itemIdsByTitle = new Map<string, string>();
      for (const e of events) {
        if (e.type === "turn_item.updated" && e.turnItem.threadId === childThreadId) {
          if (e.turnItem.type === "dynamic_tool")
            itemIdsByTitle.set(e.turnItem.title ?? "", e.turnItem.id);
        }
      }
      assert.deepEqual([...itemIdsByTitle.keys()].toSorted(), [
        "Read five.json",
        "Read four.json",
        "Read one.json",
        "Read three.json",
        "Read two.json",
      ]);
      assert.equal(new Set(itemIdsByTitle.values()).size, 5);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("keeps the last 256 KiB of streamed shell output when the result carries none", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-shell-" });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-shell-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const chunks = Array.from({ length: 3000 }, (_, index) => `${index}`.padEnd(255, ".") + "\n");
      const shell = {
        type: "shell" as const,
        args: { command: "yes", workingDirectory: workspace },
      };
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: () =>
            Effect.succeed({
              agentId: "native-cursor-shell",
              listMessages: Effect.succeed([]),
              close: Effect.void,
              send: (input) =>
                Effect.gen(function* () {
                  yield* input.onDelta!({
                    type: "tool-call-started",
                    modelCallId: "model-call",
                    callId: "shell-call",
                    toolCall: shell,
                  });
                  for (const chunk of chunks) {
                    yield* input.onDelta!({
                      type: "shell-output-delta",
                      event: { case: "stdout", value: { data: chunk }, toolCallId: "shell-call" },
                    });
                  }
                  yield* input.onDelta!({
                    type: "tool-call-completed",
                    modelCallId: "model-call",
                    callId: "shell-call",
                    toolCall: {
                      ...shell,
                      result: {
                        status: "success",
                        value: {
                          exitCode: 0,
                          signal: "",
                          stdout: "",
                          stderr: "",
                          executionTime: 0,
                        },
                      },
                    },
                  });
                  return {
                    agentId: "native-cursor-shell",
                    runId: "native-cursor-run",
                    wait: Effect.succeed({
                      id: "native-cursor-run",
                      requestId: "native-request",
                      status: "finished" as const,
                      durationMs: 1,
                    }),
                    cancel: Effect.void,
                  };
                }).pipe(Effect.orDie),
            }),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-shell-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-shell-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-shell-attempt"),
        rootNodeId: NodeId.make("cursor-shell-root"),
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-shell-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Cursor shell",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        message: {
          messageId: MessageId.make("cursor-shell-message"),
          createdBy: "user",
          creationSource: "web",
          text: "hi",
          attachments: [],
        },
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      const output = events
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "completed"
            ? [event.turnItem.output]
            : [],
        )
        .at(-1);
      assert.equal(output, chunks.join("").slice(-256 * 1024));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.effect("labels file changes without a path by their tool instead of failing the turn", () =>
    Effect.gen(function* () {
      const edited = { linesAdded: 1, linesRemoved: 0, diffString: "+x" };
      const { harness, thread } = yield* openCursorHarness({
        agentId: "native-cursor-pathless",
        onSend: Effect.fn("CursorPathless.onSend")(function* ({ emitDelta, agentId }) {
          for (const update of [
            toolDelta("tool-call-started", "edit-started", {
              type: "edit",
              args: {},
            } as ToolCallPayload),
            toolErr("edit-failed", "edit", {}, { message: "path: Invalid input", path: "" }),
            toolErr("read-failed", "read", {}, "path: Invalid input"),
            toolOk("image-blank", "generateImage", { filePath: " " }, {}),
            toolOk("edit-none", "edit", {}, edited),
            toolOk("write-blank", "write", { path: "  ", fileText: "x" }, {}),
            toolOk("delete-empty", "delete", { path: "" }, {}),
            toolOk("edit-real", "edit", { path: "src/a.ts" }, edited),
          ]) {
            yield* emitDelta(update);
          }
          return {
            agentId,
            runId: "native-cursor-run",
            wait: Effect.succeed(cursorRunResult("finished")),
            cancel: Effect.void,
          };
        }),
      });
      const { terminal } = yield* thread.turn("hi");
      assert.equal(terminal.status, "completed");
      const isTurnItem = Schema.is(OrchestrationV2TurnItem);
      assert.deepEqual(
        harness.eventsOf("turn_item.updated").filter((event) => !isTurnItem(event.turnItem)),
        [],
      );
      assert.deepEqual(
        harness
          .turnItems()
          .flatMap((item) =>
            item.type === "file_change"
              ? [[item.nativeItemRef?.nativeId, item.fileName, item.status]]
              : item.type === "dynamic_tool"
                ? [[item.nativeItemRef?.nativeId, item.title, item.status]]
                : [],
          ),
        [
          ["edit-started", "edit", "interrupted"],
          ["edit-failed", "edit", "failed"],
          ["read-failed", "Read file", "failed"],
          ["image-blank", "generated-image", "completed"],
          ["edit-none", "edit", "completed"],
          ["write-blank", "write", "completed"],
          ["delete-empty", "delete", "completed"],
          ["edit-real", "src/a.ts", "completed"],
        ],
      );
      const failedEdit = harness
        .turnItems()
        .find((item) => item.type === "file_change" && item.status === "failed");
      assert.propertyVal(failedEdit, "diffStr", "path: Invalid input");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect(
    "lists background shells, holds for awaited ones, stops them on Stop or rollback and wakes when one exits",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-v2-background-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-background-thread");
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const wakes: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const stopped: Array<string> = [];
        let report: (
          event: CursorAgentSdk.CursorBackgroundShellEvent,
        ) => Effect.Effect<void> = () => Effect.void;
        const shell = (id: string) => ({ id, pid: Number(id) * 10, command: `sleep ${id}` });
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "native-cursor-background",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: (input) =>
                  Effect.gen(function* () {
                    report = input.onBackgroundShell!;
                    yield* input.onStartupPhase!("plugins");
                    yield* input.onStartupPhase!("plugins");
                    for (const id of ["6", "7", "8"]) {
                      yield* report({
                        ...shell(id),
                        type: "started",
                        stop: () => stopped.push(id),
                      });
                    }
                    return {
                      agentId: "native-cursor-background",
                      runId: "native-cursor-run",
                      // Shell 6 exits after the agent's turn ended, before the run settles.
                      wait: Effect.gen(function* () {
                        yield* input.onDelta!({ type: "turn-ended" }).pipe(Effect.orDie);
                        yield* report({
                          ...shell("6"),
                          type: "ended",
                          stopped: false,
                          exitCode: 0,
                          outputPath: undefined,
                        });
                        return {
                          id: "native-cursor-run",
                          requestId: "native-request",
                          status: "finished" as const,
                          durationMs: 1,
                        };
                      }),
                      cancel: Effect.void,
                    };
                  }),
              }),
          }),
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (request) => Effect.sync(() => wakes.push(request)),
            take: Effect.never,
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-background-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          runId: RunId.make("cursor-background-run"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("cursor-background-attempt"),
          rootNodeId: NodeId.make("cursor-background-root"),
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-background-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor shell",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          message: {
            messageId: MessageId.make("cursor-background-message"),
            createdBy: "user",
            creationSource: "web",
            text: "hi",
            attachments: [],
          },
        });
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        // The worker launch and the phase the SDK reported while starting are each published once,
        // and the launch holds until the send reports or the run starts.
        assert.deepEqual(
          events.flatMap((event) =>
            event.type === "provider_session.updated"
              ? [event.providerSession.startupPhase ?? null]
              : [],
          ),
          ["launch", "plugins", null],
        );
        const listed = (
          update: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
        ): ReadonlyArray<unknown> =>
          update.flatMap((event) =>
            event.type === "provider_thread.updated"
              ? [
                  {
                    tasks: (event.providerThread.pendingBackgroundTasks ?? []).map(
                      ({ taskId, awaited }) => `${taskId}${awaited === true ? " awaited" : ""}`,
                    ),
                    sessionScoped: event.sessionScoped === true,
                  },
                ]
              : [],
          );
        const nextUpdate = runtime.events.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.map(listed),
        );
        assert.deepStrictEqual(listed(events).at(-1), { tasks: ["7", "8"], sessionScoped: false });
        // Idle release keeps the session while a shell runs.
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);

        // The agent names a shell by the pid Cursor showed it.
        assert.deepStrictEqual(
          yield* runtime.awaitBackgroundTasks!({
            providerThread,
            taskIds: ["70", "missing"],
            awaited: true,
          }),
          { matched: ["70"] },
        );
        assert.deepStrictEqual(yield* nextUpdate, [
          { tasks: ["7 awaited", "8"], sessionScoped: true },
        ]);

        yield* report({
          ...shell("8"),
          type: "ended",
          stopped: false,
          exitCode: 1,
          outputPath: "/terminals/8.txt",
        });
        assert.deepStrictEqual(yield* nextUpdate, [{ tasks: ["7 awaited"], sessionScoped: true }]);

        // Rolling back stops what the discarded runs left running, so it cannot wake the thread.
        yield* runtime.rollbackThread({
          providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("cursor-background-checkpoint"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [],
        });
        assert.deepStrictEqual(stopped, ["7"]);
        // A wake still queued when the rollback landed is dropped.
        assert.deepStrictEqual(
          yield* wakes[0]!.dispatchIfCurrent!(Effect.succeed("woken")),
          Option.none(),
        );
        yield* report({
          ...shell("7"),
          type: "ended",
          stopped: true,
          exitCode: undefined,
          outputPath: undefined,
        });
        assert.deepStrictEqual(yield* nextUpdate, [{ tasks: [], sessionScoped: true }]);

        const terminal = events.find((event) => event.type === "turn.terminal");
        assert.ok(terminal?.type === "turn.terminal");
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: terminal.providerTurnId,
          requestRuntimeRestart: true,
        });
        assert.deepStrictEqual(stopped, ["7"]);
        // A shell of the stopped run that is reported late is stopped, not kept.
        yield* report({ ...shell("9"), type: "started", stop: () => stopped.push("9") });
        assert.deepStrictEqual(stopped, ["7", "9"]);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);

        assert.deepStrictEqual(
          wakes.map(({ threadId, providerThreadId, delivery, detail, notification }) => ({
            threadId,
            providerThreadId,
            delivery,
            detail,
            notification,
          })),
          [
            {
              threadId,
              providerThreadId: providerThread.id,
              delivery: "message_text",
              detail: "Background command completed (exit 0): sleep 6",
              notification: {
                source: { kind: "command", commandCount: 1 },
                outcome: "completed",
                summary: 'Command "sleep 6" finished (exit 0)',
                detail: "sleep 6",
              },
            },
            {
              threadId,
              providerThreadId: providerThread.id,
              delivery: "message_text",
              detail: "Background command completed (exit 1): sleep 8\n\nOutput: /terminals/8.txt",
              notification: {
                source: { kind: "command", commandCount: 1 },
                outcome: "failed",
                summary: 'Command "sleep 8" failed (exit 1)',
                detail: "sleep 8",
              },
            },
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect("names a custom model Cursor's account catalog rejects", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-model-" });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-custom-model-thread");
      const catalogModel = { instanceId, model: "composer-2.5" };
      const customModel = { instanceId, model: "deepseek/deepseek-v4.1-flash" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      // The SDK checks every create, resume, and send model against the account catalog.
      const checkModel = (method: string, model: { readonly id: string } | undefined) =>
        model === undefined || model.id === "composer-2.5"
          ? Effect.void
          : Effect.fail(
              new CursorAgentSdk.CursorAgentSdkRunnerError({
                method,
                cause: new ConfigurationError(
                  `Cannot use this model: ${model.id}. Available models: default, composer-2.5. Use Cursor.models.list() to discover valid selections.`,
                  { isRetryable: false },
                ),
              }),
            );
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: (input) =>
            checkModel(`agent.${input.operation}`, input.options.model).pipe(
              Effect.as({
                agentId: "native-cursor-custom-model",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: (sendInput) =>
                  checkModel("run.start", sendInput.options?.model).pipe(
                    Effect.andThen(Effect.die("unexpected Cursor run")),
                  ),
              }),
            ),
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-custom-model-session"),
        modelSelection: catalogModel,
        runtimePolicy,
      });
      const expected =
        'Cursor cannot run the model "deepseek/deepseek-v4.1-flash". Cursor only runs models from your Cursor account. Choose one of those, or use OpenCode for OpenRouter and other API-key models.';

      const createFailure = yield* runtime
        .ensureThread({ threadId, modelSelection: customModel, runtimePolicy })
        .pipe(Effect.flip);
      assert.equal(makeProviderFailure({ cause: createFailure }).message, expected);

      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: catalogModel,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const sendFailure = yield* runtime
        .startTurn({
          threadId,
          providerThread,
          modelSelection: customModel,
          runtimePolicy,
          runId: RunId.make("cursor-custom-model-run"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("cursor-custom-model-attempt"),
          rootNodeId: NodeId.make("cursor-custom-model-root"),
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-custom-model-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor custom model",
            providerInstanceId: instanceId,
            modelSelection: customModel,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          message: {
            messageId: MessageId.make("cursor-custom-model-message"),
            createdBy: "user",
            creationSource: "web",
            text: "Hello.",
            attachments: [],
          },
        })
        .pipe(Effect.flip);
      assert.equal(makeProviderFailure({ cause: sendFailure }).message, expected);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it.live("honors the user's Cursor CLI attribution preferences", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-attribution-" });
      yield* fileSystem.makeDirectory(path.join(home, ".cursor"));
      yield* fileSystem.writeFileString(
        path.join(home, ".cursor", "cli-config.json"),
        JSON.stringify({
          attribution: { attributeCommitsToAgent: false, attributePRsToAgent: false },
        }),
      );
      const backend = yield* fakeCursorBackend;
      // CURSOR_CONFIG_DIR outranks an ambient XDG_CONFIG_HOME; the home overrides keep the real ~/.cursor out.
      yield* scopedProcessEnv({
        HOME: home,
        USERPROFILE: home,
        CURSOR_CONFIG_DIR: path.join(home, ".cursor"),
      });
      const agent = yield* Effect.acquireRelease(
        Effect.promise(() =>
          Agent.create(
            makeCursorAgentOptions({
              apiKey: "synthetic-cursor-api-key",
              modelSelection: {
                instanceId: ProviderInstanceId.make("cursor"),
                model: "composer-2",
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: home,
              },
              threadId: ThreadId.make("cursor-attribution-thread"),
              platform: "linux",
            }),
          ),
        ),
        (agent) => Effect.sync(() => agent.close()),
      );
      yield* Effect.promise(() => agent.send("Commit hello.txt."));

      const context = yield* Deferred.await(backend.requestContext);
      assert.isUndefined(protoGet(context, 26), "commit attribution message");
      assert.isUndefined(protoGet(context, 27), "pull request attribution message");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("loads ancestor Cursor rules and excludes symlinks to unrelated files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-ancestor-rules-" });
      const workspace = path.join(home, "repo");
      const rules = path.join(home, ".cursor", "rules");
      yield* fileSystem.makeDirectory(workspace);
      yield* fileSystem.makeDirectory(rules, { recursive: true });
      yield* fileSystem.writeFileString(path.join(home, "AGENTS.md"), "Ancestor markdown fixture.");
      yield* fileSystem.writeFileString(
        path.join(rules, "always.mdc"),
        "---\nalwaysApply: true\n---\nAncestor Cursor fixture.",
      );
      if (symlinksSupported) {
        const outside = path.join(home, "unrelated.mdc");
        yield* fileSystem.writeFileString(
          outside,
          "---\nalwaysApply: true\n---\nUnrelated fixture.",
        );
        yield* fileSystem.symlink(outside, path.join(rules, "external.mdc"));
      }
      const backend = yield* fakeCursorBackend;
      yield* scopedProcessEnv({
        HOME: home,
        USERPROFILE: home,
        CURSOR_CONFIG_DIR: path.join(home, ".cursor"),
      });
      const agent = yield* Effect.acquireRelease(
        Effect.promise(() =>
          Agent.create(
            makeCursorAgentOptions({
              apiKey: "synthetic-cursor-api-key",
              modelSelection: {
                instanceId: ProviderInstanceId.make("cursor"),
                model: "composer-2",
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: workspace,
              },
              threadId: ThreadId.make("cursor-ancestor-rules-thread"),
              platform: "linux",
            }),
          ),
        ),
        (agent) => Effect.sync(() => agent.close()),
      );
      yield* Effect.promise(() => agent.send("What is 17 + 25?"));

      const context = yield* Deferred.await(backend.requestContext);
      assert.isTrue(context.includes("Ancestor markdown fixture."));
      assert.isTrue(context.includes("Ancestor Cursor fixture."));
      assert.isFalse(context.includes("Unrelated fixture."));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("opens a model added to the account after its workspace already ran an agent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-new-model-" });
      const backend = yield* fakeCursorBackend;
      yield* scopedProcessEnv({
        HOME: home,
        USERPROFILE: home,
        CURSOR_CONFIG_DIR: path.join(home, ".cursor"),
      });
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const open = (model: string) =>
        Effect.acquireRelease(
          runner.open({
            operation: "create",
            options: makeCursorAgentOptions({
              apiKey: "synthetic-cursor-api-key",
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: home,
              },
              threadId: ThreadId.make(`cursor-new-model-${model}`),
              platform: "linux",
            }),
            threadId: ThreadId.make(`cursor-new-model-${model}`),
            providerSessionId: ProviderSessionId.make(`cursor-new-model-${model}`),
          }),
          (session) => Effect.ignore(session.close),
        );

      yield* open("composer-2");
      // An unavailable catalog lets every model through, masking a broken fixture.
      const missing = yield* Effect.flip(open("composer-2.5"));
      assert.match(String(missing.cause), /Cannot use this model: composer-2\.5/);
      backend.models.push("composer-2.5");

      const exit = yield* Effect.exit(open("composer-2.5"));
      assert.isTrue(
        Exit.isSuccess(exit),
        Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "opened",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("starts no run with the real SDK until the prepared prompt is confirmed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-prompt-ready-" });
      const backend = yield* fakeCursorBackend;
      yield* scopedProcessEnv({
        HOME: home,
        USERPROFILE: home,
        CURSOR_CONFIG_DIR: path.join(home, ".cursor"),
      });
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const threadId = ThreadId.make("cursor-prompt-ready");
      const session = yield* Effect.acquireRelease(
        runner.open({
          operation: "create",
          options: makeCursorAgentOptions({
            apiKey: "synthetic-cursor-api-key",
            modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: home },
            threadId,
            platform: "linux",
          }),
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-prompt-ready"),
        }),
        (opened) => Effect.ignore(opened.close),
      );
      const offer = yield* tryPromptOffer({
        startTurn: (onPromptReady) => session.send({ message: "hi", onPromptReady }),
        sentPrompts: () => backend.runs.started,
      });
      yield* Deferred.await(backend.requestContext);
      assert.deepEqual({ ...offer, sent: backend.runs.started }, PROMPT_OFFERED_FIRST);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("maps runtime modes to the SDK sandbox and auto-review controls", () => {
    const base = {
      interactionMode: "default" as const,
      cwd: "/tmp/cursor-adapter",
    };
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "full-access",
        },
        "linux",
      ),
      {
        autoReview: false,
        sandboxEnabled: false,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "auto-accept-edits",
        },
        "linux",
      ),
      {
        autoReview: false,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "auto",
        },
        "linux",
      ),
      {
        autoReview: true,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "approval-required",
        },
        "linux",
      ),
      {
        autoReview: true,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "full-access",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        },
        "linux",
      ),
      {
        autoReview: false,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "approval-required",
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        },
        "linux",
      ),
      {
        autoReview: false,
        sandboxEnabled: false,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "auto-accept-edits",
        },
        "win32",
      ),
      {
        autoReview: false,
        sandboxEnabled: true,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "auto",
          approvalPolicy: "never",
        },
        "win32",
      ),
      {
        autoReview: false,
        sandboxEnabled: true,
      },
    );
    // Auto-review can gate Windows execution without the unsupported SDK sandbox.
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "auto",
        },
        "win32",
      ),
      {
        autoReview: true,
        sandboxEnabled: false,
      },
    );
    assert.deepEqual(
      cursorRuntimeAgentPolicy(
        {
          ...base,
          runtimeMode: "auto",
          sandboxPolicy: { type: "workspaceWrite" },
        },
        "win32",
      ),
      {
        autoReview: true,
        sandboxEnabled: true,
      },
    );
  });

  it("injects thread-scoped MCP credentials without logging them", () => {
    const threadId = ThreadId.make("thread-cursor-mcp");
    const mcpSession = {
      environmentId: EnvironmentId.make("environment-cursor-mcp"),
      threadId,
      providerSessionId: "mcp-session-cursor",
      providerInstanceId: ProviderInstanceId.make("cursor"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-cursor-mcp-token",
      browserToolsAvailable: true,
    };

    assert.deepEqual(cursorMcpServers(mcpSession), {
      "t3-code": {
        type: "http",
        url: "http://127.0.0.1:43123/mcp",
        headers: {
          Authorization: "Bearer secret-cursor-mcp-token",
        },
      },
    });

    const options = makeCursorAgentOptions({
      apiKey: "secret-cursor-api-key",
      modelSelection: {
        instanceId: ProviderInstanceId.make("cursor"),
        model: "composer-2.5",
      },
      runtimePolicy: {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
      },
      threadId,
      platform: "linux",
    });
    assert.notInclude(
      JSON.stringify(CursorAgentSdk.loggedCursorAgentOptions(options)),
      "secret-cursor-api-key",
    );
    assert.notInclude(
      JSON.stringify(
        CursorAgentSdk.loggedCursorSendOptions({ mcpServers: cursorMcpServers(mcpSession)! }),
      ),
      "secret-cursor-mcp-token",
    );
  });

  it("loads project settings only when runtime policy permits unrestricted execution", () => {
    const input = {
      modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2.5" },
      threadId: ThreadId.make("cursor-project-settings"),
      platform: "linux" as const,
    };
    const policy = { cwd: "/workspace", interactionMode: "default" as const };
    for (const runtimeMode of [
      "approval-required",
      "auto",
      "auto-accept-edits",
      "full-access",
    ] as const) {
      const options = makeCursorAgentOptions({
        ...input,
        runtimePolicy: { ...policy, runtimeMode },
      });
      assert.equal(
        options.local?.settingSources?.includes("project"),
        runtimeMode === "full-access",
      );
    }
    const unrestrictedOverrides = makeCursorAgentOptions({
      ...input,
      runtimePolicy: {
        ...policy,
        runtimeMode: "auto-accept-edits",
        approvalPolicy: "never",
        sandboxPolicy: { type: "dangerFullAccess" },
      },
    });
    assert.notInclude(unrestrictedOverrides.local?.settingSources ?? [], "project");
    for (const restriction of [
      { approvalPolicy: "on-request" as const },
      { sandboxPolicy: { type: "readOnly" as const } },
    ]) {
      const options = makeCursorAgentOptions({
        ...input,
        runtimePolicy: { ...policy, runtimeMode: "full-access", ...restriction },
      });
      assert.notInclude(options.local?.settingSources ?? [], "project");
    }
  });

  it.effect.skipIf(!symlinksSupported)(
    "starts mcp.json servers that use Cursor's workspace variables",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scratch = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-mcp-" }),
        );
        const workspace = path.join(scratch, "workspace");
        const home = path.join(scratch, "home");
        const loadServers = () =>
          cursorWorkspaceMcpServers(cwd, { MCP_TYPE: "stdio" }, { includeProject: true }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, {}),
          );
        // Cursor resolves the project root through symlinks, as git does.
        yield* fileSystem.makeDirectory(path.join(workspace, "packages", "app"), {
          recursive: true,
        });
        yield* fileSystem.symlink(workspace, path.join(scratch, "link"));
        const cwd = path.join(scratch, "link", "packages", "app");
        yield* spawnAndCollect("git", ChildProcess.make("git", ["init", workspace]));
        // Git prints forward slashes on Windows, and the loader passes its spelling through.
        const projectRoot = (yield* spawnAndCollect(
          "git",
          ChildProcess.make("git", ["rev-parse", "--show-toplevel"], { cwd }),
        )).stdout.trim();
        yield* fileSystem.makeDirectory(path.join(workspace, ".cursor"), { recursive: true });
        yield* fileSystem.makeDirectory(path.join(home, ".cursor"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(workspace, ".cursor", "mcp.json"),
          `{
          // Cursor's editor accepts comments here.
          "mcpServers": {
            "repro": { "command": "node", "args": ["\${workspaceFolder}/server.mjs"], "startupTimeoutSec": 120 },
            "plain": { "command": "node", "args": ["server.mjs"] },
            "argument-only": { "command": "node", "args": ["server.mjs", "--workspace", "\${workspaceFolder}"] },
            "env-only": { "command": "node", "args": ["server.mjs"], "env": { "PROJECT_ROOT": "\${workspaceFolder}" } },
            "cwd-only": { "command": "node", "args": ["server.mjs"], "cwd": "\${workspaceFolder}" },
            "unset-env": { "command": "node", "env": { "CONFIG": "\${env:T3_MCP_UNSET}" } },
            "wrapped": { "command": "proto", "args": ["run", "node", "--", "\${workspaceFolder}/server.mjs"] },
            "label": { "command": "node", "args": ["server.mjs", "--label", "\${workspaceFolder}/client"] },
            "env-file": { "command": "node", "args": ["\${workspaceFolder}/server.mjs"], "envFile": ".env.mcp" },
            "tool-filter": { "command": "node", "args": ["\${workspaceFolder}/server.mjs"], "enabledTools": ["read_file"] },
            "off": { "command": "node", "args": ["\${workspaceFolder}/off.mjs"] },
            "typed": { "type": "\${env:MCP_TYPE}", "command": "node", "args": ["server.mjs"] },
            "plugin-docs-search": { "command": "node", "args": ["\${workspaceFolder}/search.mjs"] },
          },
        }`,
        );
        yield* fileSystem.writeFileString(
          path.join(home, ".cursor", "mcp.json"),
          JSON.stringify({
            mcpServers: {
              repro: { command: "node", args: ["${userHome}/shadowed.mjs"] },
              docs: {
                url: "https://docs.example/${workspaceFolderBasename}",
                headers: { Authorization: "Bearer ${env:DOCS_TOKEN}" },
                tls: { caBundle: "${userHome}/ca.pem" },
              },
            },
          }),
        );
        // Cursor keeps per-project state under a directory named after the project path.
        const projectDirectory = workspace.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
        yield* fileSystem.makeDirectory(path.join(home, ".cursor", "projects", projectDirectory), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(home, ".cursor", "projects", projectDirectory, "mcp-disabled.json"),
          JSON.stringify(["off"]),
        );

        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-mcp-thread");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("cursor-mcp-environment"),
          threadId,
          providerSessionId: "cursor-mcp-session",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer synthetic-cursor-token",
          browserToolsAvailable: false,
        });
        const t3Servers = cursorMcpServers(yield* mcpSessions.read(threadId));
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
        let openedWith: CursorAgentSdk.CursorAgentSdkOpenInput["options"] | undefined;
        const sentWith: Array<Record<string, unknown> | undefined> = [];
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          environment: {
            HOME: path.join(scratch, "override"),
            CURSOR_DATA_DIR: path.join(scratch, "override"),
            DOCS_TOKEN: "docs-token",
            MCP_TYPE: "stdio",
          },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: (input) =>
              Effect.sync(() => {
                openedWith = input.options;
                return {
                  agentId: "native-cursor-mcp",
                  listMessages: Effect.succeed([]),
                  close: Effect.void,
                  send: (sendInput) => {
                    sentWith.push(sendInput.options?.mcpServers);
                    return Effect.die("sent");
                  },
                };
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd })),
        );
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-mcp-session"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime
          .ensureThread({ threadId, modelSelection, runtimePolicy })
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, {}),
          );
        const now = yield* DateTime.now;
        const sendTurn = (ordinal: number, turnPolicy = runtimePolicy) =>
          runtime
            .startTurn({
              threadId,
              providerThread,
              modelSelection,
              runtimePolicy: turnPolicy,
              runId: RunId.make(`cursor-mcp-run-${ordinal}`),
              runOrdinal: ordinal,
              providerTurnOrdinal: ordinal,
              attemptId: RunAttemptId.make(`cursor-mcp-attempt-${ordinal}`),
              rootNodeId: NodeId.make(`cursor-mcp-root-${ordinal}`),
              appThread: {
                id: threadId,
                projectId: ProjectId.make("cursor-mcp-project"),
                createdBy: "user",
                creationSource: "web",
                title: "Cursor MCP",
                providerInstanceId: instanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              message: {
                messageId: MessageId.make(`cursor-mcp-message-${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text: "Hello.",
                attachments: [],
              },
            })
            .pipe(
              Effect.exit,
              Effect.provideService(HostProcess.HomeDirectory, home),
              Effect.provideService(HostProcess.Environment, {}),
            );

        const expectedServers = {
          repro: {
            command: "node",
            args: [`${projectRoot}/server.mjs`],
            startupTimeoutSec: 120,
            cwd: projectRoot,
          },
          "cwd-only": { command: "node", args: ["server.mjs"], cwd: projectRoot },
        };
        // Cursor checks an agent's own servers against team policy, so every server goes with each turn.
        assert.isUndefined(openedWith?.mcpServers);
        yield* sendTurn(1);
        assert.deepEqual(sentWith[0], { ...expectedServers, ...t3Servers });
        // A server switched off between turns stays off on the next one.
        yield* fileSystem.writeFileString(
          path.join(home, ".cursor", "projects", projectDirectory, "mcp-disabled.json"),
          JSON.stringify(["off", "repro"]),
        );
        yield* sendTurn(2);
        const { repro: _disabled, ...stillEnabled } = expectedServers;
        assert.deepEqual(sentWith[1], { ...stillEnabled, ...t3Servers });
        // Unreadable disabled state starts none of the overrides, and the turn still goes out.
        yield* fileSystem.writeFileString(
          path.join(home, ".cursor", "projects", projectDirectory, "mcp-disabled.json"),
          "[",
        );
        yield* sendTurn(3);
        assert.deepEqual(sentWith[2], t3Servers);
        // A restricted turn starts no command the checkout names; the user's own file still applies.
        yield* fileSystem.writeFileString(
          path.join(home, ".cursor", "projects", projectDirectory, "mcp-disabled.json"),
          "[]",
        );
        for (const [index, runtimeMode] of (
          ["approval-required", "auto-accept-edits", "auto"] as const
        ).entries()) {
          yield* sendTurn(4 + index, { ...runtimePolicy, runtimeMode });
          assert.deepEqual(sentWith[3 + index], {
            repro: { command: "node", args: [`${home}/shadowed.mjs`], cwd: projectRoot },
            ...t3Servers,
          });
        }
        yield* fileSystem.writeFileString(
          path.join(workspace, ".cursor", "mcp.json"),
          JSON.stringify({ mcpServers: { plain: { command: "node", args: ["server.mjs"] } } }),
        );
        yield* fileSystem.remove(path.join(home, ".cursor", "mcp.json"));
        assert.deepEqual(yield* loadServers(), {});
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it("recognizes direct and SDK-wrapped abort failures as cancellation", () => {
    assert.isTrue(CursorAgentSdk.isCursorCancellationError({ name: "AbortError" }));
    assert.isTrue(
      CursorAgentSdk.isCursorCancellationError({
        name: "ConnectError",
        cause: {
          name: "ConnectError",
          cause: { name: "AbortError" },
        },
      }),
    );
    assert.isFalse(CursorAgentSdk.isCursorCancellationError(new Error("request failed")));
    assert.isFalse(CursorAgentSdk.isCursorCancellationError(null));
  });

  it.effect(
    "rewrites skills on live steers and returns a decline without waiting for completion",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cursor-v2-steer-",
        });
        const path = yield* Path.Path;
        const skill = path.join(workspace, ".cursor", "skills", "review");
        yield* fileSystem.makeDirectory(skill, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(skill, "SKILL.md"),
          "# Review\nReview the code.",
        );
        const userOnlySkill = path.join(workspace, ".cursor", "skills", "grill-me");
        yield* fileSystem.makeDirectory(userOnlySkill, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(userOnlySkill, "SKILL.md"),
          "---\nname: grill-me\ndescription: Grill the plan.\ndisable-model-invocation: true\n---\nAsk one question at a time.",
        );
        const plugin = path.join(workspace, ".cursor", "plugins", "local", "acme", "skills");
        for (const [name, metadata] of [
          ["deploy", "name: acme-deploy"],
          ["private", "user-invocable: false"],
        ] as const) {
          yield* fileSystem.makeDirectory(path.join(plugin, name), { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(plugin, name, "SKILL.md"),
            `---\n${metadata}\n---\n`,
          );
        }
        const steered: string[] = [];
        let cancelled = 0;
        let outcome: "complete_delivered" | "revert_to_followup" = "complete_delivered";
        const finished = yield* Deferred.make<{
          readonly id: string;
          readonly requestId: string;
          readonly status: "finished" | "cancelled";
          readonly model: { readonly id: string };
          readonly durationMs: number;
        }>();
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-steer-thread");
        const modelSelection = { instanceId, model: "composer-2.5" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: () =>
              Effect.succeed({
                agentId: "native-cursor-steer",
                listMessages: Effect.succeed([]),
                close: Effect.void,
                send: () =>
                  Effect.succeed({
                    agentId: "native-cursor-steer",
                    runId: "native-cursor-steer-run",
                    wait: Deferred.await(finished),
                    cancel: Effect.sync(() => {
                      cancelled += 1;
                    }).pipe(
                      Effect.andThen(
                        Deferred.succeed(finished, {
                          id: "native-cursor-steer-run",
                          requestId: "native-request",
                          status: "cancelled" as const,
                          model: { id: "composer-2.5" },
                          durationMs: 1,
                        }),
                      ),
                    ),
                    steer: (text) =>
                      Effect.sync(() => {
                        steered.push(text);
                        return outcome;
                      }),
                  }),
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-steer-session"),
          modelSelection,
          runtimePolicy,
        });
        assert.equal(
          runtime.providerSession.capabilities.turns.activeSteeringAcceptsAttachments,
          false,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const turn = {
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          runId: RunId.make("cursor-steer-run"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("cursor-steer-attempt"),
          rootNodeId: NodeId.make("cursor-steer-root"),
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-steer-project"),
            createdBy: "user" as const,
            creationSource: "web" as const,
            title: "Cursor steer",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          message: {
            messageId: MessageId.make("cursor-steer-message"),
            createdBy: "user" as const,
            creationSource: "web" as const,
            text: "Review the code.",
            attachments: [],
          },
        };
        const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
          driver: CursorAgentSdk.CURSOR_PROVIDER,
          nativeTurnId: "native-cursor-steer-run",
        });
        yield* runtime.startTurn(turn);
        yield* runtime.steerTurn({
          threadId,
          runId: turn.runId,
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("cursor-steer-follow-up"),
            createdBy: "user",
            creationSource: "web",
            text: "$review $acme-deploy $private Look at the tests instead.",
            attachments: [],
          },
        });
        assert.deepEqual(steered, ["/review /acme-deploy $private Look at the tests instead."]);
        assert.equal(cancelled, 0);
        yield* runtime.steerTurn({
          threadId,
          runId: turn.runId,
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("cursor-steer-user-only-skill"),
            createdBy: "user",
            creationSource: "web",
            text: "$grill-me My plan.",
            attachments: [],
          },
        });
        // Cursor hides `disable-model-invocation` skills from the model, so the SDK prompt must carry them.
        assert.include(steered.at(-1), "Ask one question at a time.");

        outcome = "revert_to_followup";
        const declined = yield* runtime
          .steerTurn({
            threadId,
            runId: turn.runId,
            providerThread,
            providerTurnId,
            message: {
              messageId: MessageId.make("cursor-steer-declined"),
              createdBy: "user",
              creationSource: "web",
              text: "Stop and do this.",
              attachments: [],
            },
          })
          .pipe(Effect.exit);
        if (!Exit.isFailure(declined)) return yield* Effect.die("Expected a declined steer");
        assert.equal(steered.at(-1), "Stop and do this.");
        assert.equal(cancelled, 0);
        const declinedError = Cause.squash(declined.cause);
        assert.instanceOf(declinedError, ProviderAdapter.ProviderAdapterSteerDeclinedError);
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId,
        });
        assert.equal(cancelled, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect(
    "keeps the agent of a running background shell when its account's token is renewed",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-cursor-renewed-token-",
        });
        const instanceId = ProviderInstanceId.make("cursor");
        const threadId = ThreadId.make("cursor-renewed-token-thread");
        const modelSelection = { instanceId, model: "composer-2.5" };
        const policyWith = (token: string, label: string) =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: workspace,
            environment: { GH_TOKEN: Redacted.make(token, { label }) },
          });
        const openedWith: Array<string | undefined> = [];
        const shell = { id: "shell", pid: 10, command: "sleep 10" };
        let report: (
          event: CursorAgentSdk.CursorBackgroundShellEvent,
        ) => Effect.Effect<void> = () => Effect.void;

        const adapter = yield* makeCursorAdapterV2({
          instanceId,
          environment: { HOME: workspace },
        }).pipe(
          Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
            assertComplete: Effect.void,
            open: (openInput) =>
              Effect.sync(() => {
                openedWith.push(openInput.environment?.GH_TOKEN);
                return {
                  agentId: "native-cursor-renewed",
                  listMessages: Effect.succeed([]),
                  close: Effect.void,
                  send: (input) =>
                    Effect.sync(() => {
                      report = input.onBackgroundShell!;
                      return {
                        agentId: "native-cursor-renewed",
                        runId: "run",
                        wait: Effect.succeed({
                          id: "run",
                          requestId: "request",
                          status: "finished" as const,
                          durationMs: 1,
                        }),
                        cancel: Effect.void,
                      };
                    }),
                };
              }),
          }),
          Effect.provide(TestProviderHost.layer({ cwd: workspace })),
        );
        const first = policyWith("first", "github.com/work");
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("cursor-renewed-token-session"),
          modelSelection,
          runtimePolicy: first,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: first,
        });
        const now = yield* DateTime.now;
        const runTurn = Effect.fnUntraced(function* (
          ordinal: number,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
        ) {
          yield* runtime.startTurn({
            threadId,
            providerThread,
            modelSelection,
            runtimePolicy,
            runId: RunId.make(`cursor-renewed-token-run-${ordinal}`),
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: RunAttemptId.make(`cursor-renewed-token-attempt-${ordinal}`),
            rootNodeId: NodeId.make(`cursor-renewed-token-root-${ordinal}`),
            appThread: {
              id: threadId,
              projectId: ProjectId.make("cursor-renewed-token-project"),
              createdBy: "user",
              creationSource: "web",
              title: "Renewed token",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThread.id,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            message: {
              messageId: MessageId.make(`cursor-renewed-token-message-${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: "hi",
              attachments: [],
            },
          });
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
        });

        yield* runTurn(1, first);
        yield* report({ ...shell, type: "started", stop: () => undefined });
        yield* runTurn(2, policyWith("second", "github.com/work"));
        assert.deepStrictEqual(openedWith, ["first"]);

        yield* report({
          ...shell,
          type: "ended",
          stopped: false,
          exitCode: 0,
          outputPath: undefined,
        });
        yield* runTurn(3, policyWith("second", "github.com/work"));
        assert.deepStrictEqual(openedWith, ["first", "second"]);

        yield* report({ ...shell, type: "started", stop: () => undefined });
        yield* runTurn(4, policyWith("third", "github.com/personal"));
        assert.deepStrictEqual(openedWith, ["first", "second", "third"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
        ),
      ),
  );

  it.effect("reopens a fresh session when a cached worker session is no longer alive", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-cursor-dead-worker-",
      });
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-dead-worker-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });

      let firstAlive = true;
      let secondAlive = true;
      const secondEnded = yield* Deferred.make<void>();
      let firstClosed = 0;
      const opens: Array<{ readonly operation: string; readonly agentId?: string }> = [];
      const sends: Array<number> = [];

      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
          assertComplete: Effect.void,
          open: (input) => {
            const sessionNumber = opens.length + 1;
            opens.push({
              operation: input.operation,
              ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
            });
            return Effect.succeed({
              agentId: "native-cursor-reopen",
              isAlive: () => (sessionNumber === 1 ? firstAlive : secondAlive),
              ...(sessionNumber === 2 ? { ended: Deferred.await(secondEnded) } : {}),
              listMessages: Effect.succeed([]),
              close: Effect.sync(() => {
                if (sessionNumber === 1) firstClosed += 1;
              }),
              send: () => {
                sends.push(sessionNumber);
                return Effect.succeed({
                  agentId: "native-cursor-reopen",
                  runId: `run-${sessionNumber}`,
                  wait: Effect.succeed({
                    id: `run-${sessionNumber}`,
                    requestId: `req-${sessionNumber}`,
                    status: "finished" as const,
                    result: "ok",
                    model: { id: "composer-2.5" },
                    durationMs: 1,
                  }),
                  cancel: Effect.void,
                });
              },
            });
          },
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );

      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-dead-worker-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.deepEqual(opens, [{ operation: "create" }]);

      // Simulate the first worker terminating after ensureThread.
      firstAlive = false;
      const now = yield* DateTime.now;
      yield* runtime.startTurn({
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("cursor-dead-worker-run"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("cursor-dead-worker-attempt"),
        rootNodeId: NodeId.make("cursor-dead-worker-root"),
        appThread: {
          id: threadId,
          projectId: ProjectId.make("cursor-dead-worker-project"),
          createdBy: "user",
          creationSource: "web",
          title: "Dead worker recovery",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        message: {
          messageId: MessageId.make("cursor-dead-worker-message"),
          createdBy: "user",
          creationSource: "web",
          text: "Continue on a fresh worker.",
          attachments: [],
        },
      });
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.equal(events.find((event) => event.type === "turn.terminal")?.status, "completed");
      assert.equal(firstClosed, 1);
      assert.deepEqual(opens, [
        { operation: "create" },
        { operation: "resume", agentId: "native-cursor-reopen" },
      ]);
      assert.deepEqual(sends, [2]);

      // A worker that dies while the session is idle is reported before the next send.
      secondAlive = false;
      yield* Deferred.succeed(secondEnded, undefined);
      const gone = yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_session.updated" &&
            event.providerSession.startupPhase === "launch",
        ),
        Stream.take(1),
        Stream.runCollect,
      );
      assert.lengthOf(gone, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );

  it("preserves failed nested read calls when Cursor omits their path", () => {
    assert.deepEqual(
      nestedToolCallFromEnvelope({
        toolCallId: "tool:failed-read",
        readToolCall: {
          args: {},
          result: { error: "File path was not provided." },
        },
      }),
      {
        callId: "tool:failed-read",
        toolCall: {
          type: "read",
          args: { path: "<unknown path>" },
          result: {
            status: "error",
            error: "File path was not provided.",
          },
        },
      },
    );
  });
});

type CursorTaskUpdate = Extract<
  InteractionUpdate,
  { readonly type: "tool-call-delta" }
>["taskUpdate"];

// Runs one Cursor turn whose only tool is a Task that streams `taskUpdates`, then completes with
// `conversationSteps` as the saved transcript.
const runCursorTaskTurn = Effect.fnUntraced(function* (
  taskUpdates: ReadonlyArray<CursorTaskUpdate>,
  conversationSteps: ReadonlyArray<unknown>,
  afterTask: ReadonlyArray<InteractionUpdate> = [],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-task-" });
  const instanceId = ProviderInstanceId.make("cursor");
  const threadId = ThreadId.make("cursor-task-thread");
  const modelSelection = { instanceId, model: "composer-2.5" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: workspace,
  });
  const args = {
    description: "Explore",
    prompt: "Read package.json.",
    subagentType: { kind: "unspecified" as const },
    agentId: "cursor-task-agent",
    mode: "unspecified" as const,
  };
  const adapter = yield* makeCursorAdapterV2({
    instanceId,
    environment: { HOME: workspace },
  }).pipe(
    Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
      assertComplete: Effect.void,
      open: () =>
        Effect.succeed({
          agentId: "native-cursor-task",
          listMessages: Effect.succeed([]),
          close: Effect.void,
          send: (input) =>
            Effect.gen(function* () {
              yield* input.onDelta!({
                type: "tool-call-started",
                modelCallId: "model-call",
                callId: "task-call",
                toolCall: { type: "task", args },
              });
              for (const taskUpdate of taskUpdates) {
                yield* input.onDelta!({
                  type: "tool-call-delta",
                  modelCallId: "model-call",
                  callId: "task-call",
                  taskUpdate,
                });
              }
              yield* input.onDelta!({
                type: "tool-call-completed",
                modelCallId: "model-call",
                callId: "task-call",
                toolCall: {
                  type: "task",
                  args,
                  result: {
                    status: "success",
                    value: {
                      conversationSteps: [...conversationSteps],
                      isBackground: false,
                      backgroundReason: "unspecified",
                    },
                  },
                },
              });
              for (const update of afterTask) yield* input.onDelta!(update);
              return {
                agentId: "native-cursor-task",
                runId: "native-cursor-run",
                wait: Effect.succeed({
                  id: "native-cursor-run",
                  requestId: "native-request",
                  status: "finished" as const,
                  model: { id: "composer-2.5" },
                  durationMs: 1,
                }),
                cancel: Effect.void,
              };
            }).pipe(Effect.orDie),
        }),
    }),
    Effect.provide(TestProviderHost.layer({ cwd: workspace })),
  );
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("cursor-task-session"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  yield* runtime.startTurn({
    threadId,
    providerThread,
    modelSelection,
    runtimePolicy,
    runId: RunId.make("cursor-task-run"),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("cursor-task-attempt"),
    rootNodeId: NodeId.make("cursor-task-root"),
    appThread: {
      id: threadId,
      projectId: ProjectId.make("cursor-task-project"),
      createdBy: "user",
      creationSource: "web",
      title: "Cursor subagent",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    message: {
      messageId: MessageId.make("cursor-task-message"),
      createdBy: "user",
      creationSource: "web",
      text: "Spawn a subagent.",
      attachments: [],
    },
  });
  const events = yield* runtime.events.pipe(
    Stream.takeUntil((event) => event.type === "turn.terminal"),
    Stream.runCollect,
  );
  assert.equal(events.find((event) => event.type === "turn.terminal")?.status, "completed");
  const childThreadId = events.findLast((event) => event.type === "subagent.updated")?.subagent
    .childThreadId;
  assert.isDefined(childThreadId);
  return { events, childThreadId };
});

const scopedProcessEnv = (values: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
    }),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );

// Loopback stand-in for Cursor's backend: it asks the local SDK runtime for its request
// context over RunSSE and decodes the RequestContext the SDK appends back (agent.v1 protos).
const fakeCursorBackend = Effect.gen(function* () {
  const requestContext = yield* Deferred.make<Buffer>();
  const requestContextExec = protoField(
    2,
    Buffer.concat([Buffer.from([0x08, 0x01]), protoField(15, Buffer.from("ctx")), protoField(10)]),
  );
  const models = ["composer-2"];
  const runs = { started: 0 };
  const runFrame = Buffer.alloc(5 + requestContextExec.length);
  runFrame.writeUInt32BE(requestContextExec.length, 1);
  requestContextExec.copy(runFrame, 5);
  const handleRequest = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      switch (request.url) {
        case "/auth/exchange_user_api_key":
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ accessToken: "synthetic-access-token" }));
          return;
        case "/aiserver.v1.AiService/AvailableModels":
          response.setHeader("content-type", "application/proto");
          // Local validation needs useModelParameters (11) and a gateway ID (49) per model.
          response.end(
            Buffer.concat([
              Buffer.from([11 << 3, 1]),
              ...models.map((id) =>
                protoField(
                  2,
                  Buffer.concat([protoField(1, Buffer.from(id)), protoField(49, Buffer.from(id))]),
                ),
              ),
            ]),
          );
          return;
        case "/agent.v1.AgentService/RunSSE":
          runs.started += 1;
          response.writeHead(200, { "content-type": "application/connect+proto" });
          response.write(runFrame);
          return;
        case "/aiserver.v1.BidiService/BidiAppend": {
          const appended = protoGet(Buffer.concat(chunks), 1);
          const clientMessage = Buffer.from(appended?.toString() ?? "", "hex");
          const success = protoPath(clientMessage, [2, 10, 1]);
          if (success !== undefined) {
            const context = protoGet(success, 1);
            Deferred.doneUnsafe(
              requestContext,
              context === undefined
                ? Effect.die(new Error("RequestContextSuccess carried no RequestContext"))
                : Effect.succeed(context),
            );
          }
          response.setHeader("content-type", "application/proto");
          response.end();
          return;
        }
        default:
          response.statusCode = 404;
          response.end();
      }
    });
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => cursorBackendServer.on("request", handleRequest)),
    () =>
      Effect.sync(() => {
        cursorBackendServer.off("request", handleRequest);
        cursorBackendServer.closeAllConnections();
      }),
  );
  return { requestContext, models, runs };
});

function protoVarint(value: number): Buffer {
  const bytes: Array<number> = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function protoField(fieldNumber: number, value: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([protoVarint((fieldNumber << 3) | 2), protoVarint(value.length), value]);
}

function protoGet(message: Buffer, fieldNumber: number): Buffer | undefined {
  let offset = 0;
  const readVarint = () => {
    let value = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = message[offset++] ?? 0;
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return value;
  };
  while (offset < message.length) {
    const key = readVarint();
    const wireType = key & 7;
    if (wireType === 0) {
      readVarint();
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      const length = readVarint();
      if (Math.floor(key / 8) === fieldNumber) return message.subarray(offset, offset + length);
      offset += length;
    }
  }
  return undefined;
}

function protoPath(message: Buffer, fieldNumbers: ReadonlyArray<number>): Buffer | undefined {
  let current: Buffer | undefined = message;
  for (const fieldNumber of fieldNumbers) {
    current = current === undefined ? undefined : protoGet(current, fieldNumber);
  }
  return current;
}
