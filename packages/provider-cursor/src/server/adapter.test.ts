// oxlint-disable effecttsgo/node-builtin-import -- A loopback fake of Cursor's backend drives the real SDK.
import * as NodeHttp from "node:http";

import { type InteractionUpdate, type ToolApprovalRequest } from "@cursor/sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { cursorMcpServers, cursorRuntimeAgentPolicy, makeCursorAgentOptions } from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorSdk from "./CursorSdk.ts";
import {
  CURSOR_TEST_LAYER,
  type CursorSendContext,
  cursorRunResult,
  makeCursorRunner,
  openCursorHarness,
  reopenCursorHarness,
} from "./fakeCursorRunner.ts";
import type { CursorNativeGoal } from "./nativeGoal.ts";
import { CURSOR_QUESTION_UNANSWERED, type CursorQuestionRequest } from "./questions.ts";
import { loadCursorSdk, loadCursorSqlite, tagCursorSdkError } from "./sdk.ts";
import { cursorUsageResponseToLimits } from "./usageLimits.ts";
import { cursorWebToolCall, type CursorWebToolUpdate } from "./webTools.ts";
import { cursorWorkspaceMcpServers } from "./workspaceMcpServers.ts";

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

type ToolCallPayload = Extract<
  InteractionUpdate,
  { readonly type: "tool-call-completed" }
>["toolCall"];
type CursorTaskUpdate = Extract<
  InteractionUpdate,
  { readonly type: "tool-call-delta" }
>["taskUpdate"];

const CURSOR_INSTANCE = ProviderInstanceId.make("cursor");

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

const readTool = (filePath: string, content?: string, totalLines = 1) =>
  ({
    type: "read",
    args: { path: filePath },
    ...(content === undefined
      ? {}
      : {
          result: { status: "success", value: { fileSize: content.length, content, totalLines } },
        }),
  }) as ToolCallPayload;

// Cursor's SDK leaves an image's bytes out of a read's result.
const imageRead = { content: "", totalLines: 0, fileSize: 2048 };

const imageArgs = { description: "A small orange fox in flat vector style", filePath: "fox.png" };
const generatedImage = (callId: string, filePath: string) =>
  toolOk(callId, "generateImage", imageArgs, { filePath });

const lsNode = (
  absPath: string,
  childrenFiles: ReadonlyArray<string> = [],
  childrenDirs: ReadonlyArray<Record<string, unknown>> = [],
) => ({
  absPath,
  childrenDirs,
  childrenFiles: childrenFiles.map((name) => ({ name })),
  childrenWereProcessed: true,
  fullSubtreeExtensionCounts: {},
  numFiles: 0,
});

const savedReadStep = (toolCallId: string, filePath: string) => ({
  toolCall: { toolCallId, readToolCall: { args: { path: filePath }, result: { success: {} } } },
});

const seedMcpSession = Effect.fn("CursorTest.seedMcpSession")(function* (
  threadId: ThreadId,
  options: {
    readonly browserToolsAvailable?: boolean;
    readonly capabilities?: ReadonlyArray<string>;
    readonly disabledSkills?: ReadonlyArray<string>;
  } = {},
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  yield* mcpSessions.set({
    environmentId: EnvironmentId.make(`env-${threadId}`),
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: CURSOR_INSTANCE,
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer synthetic-cursor-token",
    browserToolsAvailable: options.browserToolsAvailable ?? true,
    ...(options.capabilities === undefined
      ? {}
      : { capabilities: new Set(options.capabilities as ReadonlyArray<"device" | "preview">) }),
    ...(options.disabledSkills === undefined
      ? {}
      : { tools: { servers: [], disabledSkills: options.disabledSkills, fingerprint: "test" } }),
  });
  return mcpSessions;
});

describe("CursorAdapter", () => {
  it.effect.each([
    { status: "finished", model: undefined },
    { status: "cancelled", model: "claude-opus-4-6" },
    { status: "error", model: "custom-fable" },
  ] as const)("projects Cursor tasks and unfinished tools: $status", ({ status, model }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("cursor-lifecycle-thread");
      yield* seedMcpSession(threadId);
      let sentWithMcpOverride = false;
      const { workspace, harness, thread } = yield* openCursorHarness({
        threadId,
        agentId: "native-cursor-lifecycle",
        onSend: Effect.fn("CursorLifecycle.onSend")(function* ({ input, emitDelta, agentId }) {
          sentWithMcpOverride = Object.hasOwn(input.options ?? {}, "mcpServers");
          // Recorded tasks stream partial args before start, then end without completion.
          const taskCall = {
            type: "task",
            args: {
              description: "Review",
              prompt: "Review the code.",
              subagentType: { kind: "unspecified" },
              ...(model ? { model } : {}),
              agentId: "cursor-task-agent",
              mode: "unspecified",
            },
          } as ToolCallPayload;
          for (const update of [
            toolDelta("partial-tool-call", "task-call", taskCall, "model-call"),
            toolDelta("tool-call-started", "task-call", taskCall, "model-call"),
            toolDelta("tool-call-started", "read-secret", readTool("secret.txt")),
            toolDelta("tool-call-started", "read-open", readTool("open.txt")),
            toolDelta("tool-call-completed", "read-open", readTool("open.txt", "ok\n")),
            toolOk(
              "shell-exit-1",
              "shell",
              { command: "vp test" },
              { exitCode: 1, signal: "", stdout: "", stderr: "1 failed", executionTime: 1 },
            ),
          ]) {
            yield* emitDelta(update);
          }
          return {
            agentId,
            runId: "native-cursor-run",
            wait: Effect.succeed(cursorRunResult(status)),
            cancel: Effect.void,
          };
        }),
      });
      assert.equal(thread.currentProviderThread().nativeMetadata?.cursorStoreCwd, workspace);
      yield* thread.turn("Review the code.");
      assert.isTrue(sentWithMcpOverride);

      const rows = harness.eventsOf("subagent.updated");
      assert.equal(rows[0]?.subagent.status, "running");
      assert.equal(rows[0]?.subagent.model, model ?? null);
      assert.equal(rows.at(-1)?.subagent.model, model ?? null);
      assert.equal(
        rows.at(-1)?.subagent.status,
        status === "finished" ? "idle" : status === "cancelled" ? "cancelled" : "failed",
      );
      assert.isNotNull(rows.at(-1)?.subagent.completedAt);

      const unfinished =
        status === "finished" ? "interrupted" : status === "error" ? "failed" : "cancelled";
      assert.deepEqual(
        Object.fromEntries(
          harness
            .turnItems()
            .flatMap((item) =>
              item.type === "dynamic_tool" && item.toolName === "Read"
                ? [
                    [
                      String(item.title),
                      { status: item.status, output: item.output, done: item.completedAt !== null },
                    ] as const,
                  ]
                : [],
            ),
        ),
        {
          "Read secret.txt": { status: unfinished, output: undefined, done: true },
          "Read open.txt": {
            status: "completed",
            output: { fileSize: 3, content: "ok\n", totalLines: 1 },
            done: true,
          },
        },
      );
      assert.deepEqual(
        Object.fromEntries(
          harness
            .eventsOf("node.updated")
            .filter((event) => event.node.kind === "tool_call")
            .map((event) => [String(event.node.nativeItemRef?.nativeId), event.node.status]),
        ),
        { "read-secret": unfinished, "read-open": "completed", "shell-exit-1": "failed" },
      );
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  const noProgressMsg = "Agent turn stopped after repeated resume attempts made no progress";
  const weeklyLimit = {
    message: "Weekly usage limit reached. It resets in 5 days.",
    code: "USAGE_PRICING_REQUIRED",
  };
  const weeklyReset = "1970-01-06T00:00:00.000Z";
  it.effect.each([
    {
      reason: "the spent allowance Cursor reports under a rate-limit code",
      runError: { message: "You've hit your usage limit", code: "RATE_LIMITED_CHANGEABLE" },
      failure: { class: "usage_limit", message: "You've hit your usage limit" },
    },
    {
      reason: "the weekly limit Cursor reports with its pricing code",
      runError: weeklyLimit,
      // Weekly plans can report an unused third-party allowance beside the spent one.
      planUsage: { totalPercentUsed: 100, autoPercentUsed: 100, apiPercentUsed: 0 },
      failure: { class: "usage_limit", message: weeklyLimit.message, resetAt: weeklyReset },
    },
    {
      reason: "no reset time when no allowance is spent",
      runError: weeklyLimit,
      planUsage: { totalPercentUsed: 40, autoPercentUsed: 40 },
      failure: { class: "usage_limit", message: weeklyLimit.message },
    },
    {
      reason: "a model outside the plan, which shares the weekly limit's code",
      runError: {
        message: "Claude Opus 5.5 is not included in your weekly usage",
        code: "USAGE_PRICING_REQUIRED",
      },
      planUsage: { totalPercentUsed: 100 },
      failure: {
        class: "provider_error",
        message: "Claude Opus 5.5 is not included in your weekly usage",
      },
    },
    {
      reason: "[#67819] an ordinary failure when Cursor is out of capacity",
      runError: {
        message:
          "Unable to reach the model provider We're having trouble connecting to the model provider. This might be temporary - please try again in a moment.",
        code: "RESOURCE_EXHAUSTED",
      },
      failure: {
        class: "provider_error",
        message:
          "Unable to reach the model provider We're having trouble connecting to the model provider. This might be temporary - please try again in a moment.",
      },
      rateLimited: true,
    },
    {
      reason: "the error Cursor's run ended with",
      runError: {
        message: "Model Blocked Please ask your admin to enable access to Claude Fable 5.",
      },
      failure: {
        class: "provider_error",
        message: "Model Blocked Please ask your admin to enable access to Claude Fable 5.",
      },
    },
    {
      reason: "the SDK rate limit that broke the run",
      rejectCause: Object.assign(new Error("Too many requests"), {
        code: "resource_exhausted",
        status: 429,
      }),
      failure: {
        class: "transport_error",
        message:
          "Cursor Agent SDK run.wait failed: Too many requests (resource_exhausted, HTTP 429)",
      },
      rateLimited: true,
    },
    {
      reason: "a transport dump sent after earlier commentary",
      updates: [
        { type: "text-delta", text: "Checking the build first." },
        { type: "step-completed", stepId: 1, stepDurationMs: 1 },
        { type: "text-delta", text: "Error: RetriableError: WritableIterable is closed" },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      failure: {
        class: "transport_error",
        message: "Error: RetriableError: WritableIterable is closed",
      },
    },
    {
      reason: "no failure when Cursor's resume after the turn ended made no progress",
      // Cursor's SDK resumed from an older checkpoint after the answer was delivered, then gave up.
      updates: [
        { type: "text-delta", text: "The answer." },
        { type: "turn-ended" },
        { type: "text-delta", text: "A regenerated closing." },
        { type: "turn-ended" },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      runError: { message: noProgressMsg },
      failure: null,
    },
    {
      reason: "the error a continuation after the turn ended stopped with",
      updates: [
        { type: "text-delta", text: "The answer." },
        { type: "turn-ended" },
        { type: "text-delta", text: "Following up on the stop hook." },
      ] satisfies ReadonlyArray<InteractionUpdate>,
      runError: { message: noProgressMsg },
      failure: { class: "provider_error", message: noProgressMsg },
    },
    {
      reason: "no answer from a resume after the turn ended that made no progress",
      updates: [{ type: "turn-ended" }] satisfies ReadonlyArray<InteractionUpdate>,
      runError: { message: noProgressMsg },
      resultText: "A regenerated closing.",
      failure: null,
      answers: [] as ReadonlyArray<string>,
    },
    {
      reason: "the token usage Cursor reported",
      // Cursor's inputTokens already include cache reads and writes; checkpoint holds context fill.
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
      failure: null,
      usage: {
        inputTokens: 31_961,
        cachedInputTokens: 0,
        cacheCreationTokens: 31_955,
        outputTokens: 181,
      },
      contextFill: { usedTokens: 8_304, maxTokens: 200_000 },
    },
  ])(
    "ends the turn with $reason",
    ({
      updates = [],
      runError,
      rejectCause,
      resultText,
      failure,
      planUsage,
      rateLimited,
      answers,
      usage,
      contextFill,
    }) =>
      Effect.gen(function* () {
        const wait =
          rejectCause !== undefined
            ? Effect.fail(
                new CursorAgentSdk.CursorAgentSdkRunnerError({
                  method: "run.wait",
                  cause: rejectCause,
                }),
              )
            : Effect.succeed(
                cursorRunResult(runError ? "error" : "finished", {
                  model: { id: "claude-fable-5" },
                  ...(runError ? { error: runError } : {}),
                  ...(resultText ? { result: resultText } : {}),
                }),
              );
        const { harness, thread } = yield* openCursorHarness({
          model: "claude-fable-5",
          agentId: "native-cursor-failure",
          readContextUsage: Effect.succeed(contextFill),
          ...(planUsage && {
            readUsageLimits: Effect.succeed(
              cursorUsageResponseToLimits(
                { billingCycleEnd: Date.parse(weeklyReset), planUsage },
                "1970-01-01T00:00:00.000Z",
              ),
            ),
          }),
          onSend: Effect.fn("CursorOutcome.onSend")(function* ({ emitDelta, agentId }) {
            for (const update of updates) yield* emitDelta(update);
            return { agentId, runId: "native-cursor-run", wait, cancel: Effect.void };
          }),
        });
        const { terminal } = yield* thread.turn("hi");
        assert.equal(terminal.status, failure === null ? "completed" : "failed");
        assert.equal(terminal.failure?.class, failure?.class);
        assert.equal(terminal.failure?.message, failure?.message);
        assert.equal(terminal.failure?.resetAt, failure?.resetAt);
        assert.equal("rateLimited" in terminal ? terminal.rateLimited : undefined, rateLimited);
        if (answers !== undefined) {
          assert.deepEqual(
            harness
              .eventsOf("message.updated")
              .filter((event) => event.message.role === "assistant")
              .map((event) => event.message.text),
            answers,
          );
        }
        if (usage !== undefined) {
          const completed = harness.providerTurns().find((t) => t.completedAt !== null);
          assert.isDefined(completed);
          assert.deepInclude(completed.turnTokenUsage, usage);
          assert.deepInclude(completed.tokenUsage, contextFill);
        }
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
            // Cursor lists the requests of tools the SDK leaves out, such as tool lookups and
            // waits, but sends no tool-call updates for them.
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
      assert.isFalse(cancelled, "the run was cancelled while it was still using tools");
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

  it.effect(
    "counts usage across reconnects and stops, and follows context size and compaction",
    () =>
      Effect.gen(function* () {
        const usage = (inputTokens: number) => ({
          inputTokens,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        });
        const call = (inputTokens: number): InteractionUpdate => ({
          type: "model-call-completed",
          modelCallId: "native-model-call",
          usage: usage(inputTokens),
        });
        const compaction: ReadonlyArray<InteractionUpdate> = [
          { type: "summary-started" },
          { type: "summary-completed" },
        ];
        const runs: ReadonlyArray<ReadonlyArray<CursorAgentSdk.CursorAgentSdkUpdate>> = [
          [
            call(100_000),
            { type: "connection-state", state: "reconnecting", attempt: 1 },
            { type: "connection-state", state: "connected" },
            call(150_000),
            ...compaction,
            call(20_000),
            // The total leaves out the call before the reconnect and adds the compaction's own.
            { type: "turn-ended", usage: usage(320_000) },
            call(30_000),
          ],
          compaction,
          compaction,
        ];
        let checkpoint = { usedTokens: 30_010, maxTokens: 200_000 };
        const { harness, thread } = yield* openCursorHarness({
          readContextUsage: Effect.sync(() => checkpoint),
          onSend: ({ emitDelta, agentId, runId, sendIndex }) =>
            Effect.succeed({
              agentId,
              runId,
              wait: Effect.forEach(runs[sendIndex - 1]!, emitDelta).pipe(
                Effect.as(cursorRunResult(sendIndex === 1 ? "cancelled" : "finished")),
              ),
              cancel: Effect.void,
            }),
        });
        const ended = (attemptId: RunAttemptId) =>
          harness.providerTurns().find((turn) => turn.runAttemptId === attemptId);
        const sizes = (turn: { readonly runId: RunId; readonly threadId: ThreadId }) =>
          harness
            .turnItems(turn)
            .flatMap((item) =>
              item.type === "compaction"
                ? [[item.status, item.beforeTokenCount, item.afterTokenCount]]
                : [],
            );

        const { turn } = yield* thread.turn("hi");
        assert.deepInclude(
          harness.turnItems(turn).find((item) => item.type === "error"),
          { status: "completed", title: "Provider recovered" },
        );
        assert.deepEqual(sizes(turn), [["completed", 150_010, 20_010]]);
        assert.deepEqual(
          harness
            .eventsOf("provider_turn.updated")
            .flatMap(({ providerTurn }) =>
              providerTurn.status === "running" && providerTurn.tokenUsage !== undefined
                ? [[providerTurn.tokenUsage.usedTokens, providerTurn.tokenUsage.maxTokens]]
                : [],
            ),
          [100_010, 150_010, 20_010, 30_010].map((used) => [used, 200_000]),
        );
        assert.deepInclude(ended(turn.attemptId)?.turnTokenUsage, {
          usageStatus: "partial",
          inputTokens: 100_000 + 320_000 + 30_000,
          outputTokens: 30,
        });

        // /compact makes no later model call, so the checkpoint gives the new size unless stale.
        const compact = Effect.fnUntraced(function* () {
          const providerThread = {
            ...thread.currentProviderThread(),
            contextUsage: { usedTokens: 30_010, maxTokens: 200_000 },
          };
          const compacted = yield* thread.compact(undefined, { providerThread });
          yield* compacted.awaitTerminal();
          return compacted;
        });
        const stale = yield* compact();
        assert.deepEqual(sizes(stale), [["completed", 30_010, undefined]]);
        assert.isUndefined(ended(stale.attemptId)?.tokenUsage);
        checkpoint = { usedTokens: 12_000, maxTokens: 200_000 };
        const fresh = yield* compact();
        assert.deepEqual(sizes(fresh), [["completed", 30_010, 12_000]]);
        assert.equal(ended(fresh.attemptId)?.tokenUsage?.usedTokens, 12_000);
      }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("fails standalone SDK transport diagnostics and compacts with SDK summarize", () =>
    Effect.gen(function* () {
      const summarizeRequests: Array<boolean> = [];
      const openedModels: Array<string | undefined> = [];
      const shell = { id: "1", pid: undefined, command: "pnpm dev" };
      const runner = makeCursorRunner({
        agentId: "native-cursor-error",
        onSend: ({ input, agentId, runId, sendIndex }) =>
          Effect.gen(function* () {
            summarizeRequests.push(input.summarize === true);
            if (sendIndex === 4) {
              yield* input.onBackgroundShell!({ ...shell, type: "started", stop: () => {} });
            }
            if (sendIndex >= 6) {
              return yield* new CursorAgentSdk.CursorAgentSdkRunnerError({
                method: "run.start",
                cause:
                  sendIndex === 6
                    ? { name: "InlineMcpServersBlockedError", servers: [{ name: "t3-code" }] }
                    : tagCursorSdkError(
                        new Error("Cannot use this model: composer-2"),
                        "ConfigurationError",
                      ),
              });
            }
            return {
              agentId,
              runId,
              wait: Effect.succeed(
                cursorRunResult(sendIndex === 5 ? "error" : "finished", {
                  id: runId,
                  requestId: `native-request-${sendIndex}`,
                  ...(sendIndex === 5 ? { error: { message: "HTTP 413" } } : {}),
                  result:
                    sendIndex === 1
                      ? "Error: RetriableError: WritableIterable is closed"
                      : "Summary of the conversation so far",
                }),
              ),
              cancel: Effect.void,
            };
          }),
      });
      const { harness, thread, instanceId } = yield* openCursorHarness({
        open: (openInput) => {
          const model = openInput.options.model?.id;
          openedModels.push(model);
          return runner.open(openInput).pipe(
            Effect.map((session) => ({
              ...session,
              close: Effect.sync(() => openedModels.push(`closed ${model}`)).pipe(
                Effect.andThen(session.close),
              ),
            })),
          );
        },
      });
      const first = yield* thread.turn("continue");
      assert.equal(first.terminal.status, "failed");
      assert.equal(first.terminal.failure?.class, "transport_error");

      const beforeCompact = harness.events().length;
      yield* (yield* thread.compact("ignored by compactThread")).awaitTerminal();
      assert.deepEqual(summarizeRequests, [false, true]);
      assert.notInclude(
        JSON.stringify(harness.events().slice(beforeCompact)),
        "Summary of the conversation so far",
      );

      // summarize() runs on the agent's own model, so a switched model reopens the agent. The old one
      // closes last: without an open agent the shared worker exits and takes detached servers along.
      assert.deepEqual(openedModels, ["composer-2.5"]);
      const modelSelection = { instanceId, model: "composer-2" };
      yield* (yield* thread.compact("/compact", { modelSelection })).awaitTerminal();
      assert.deepEqual(openedModels, ["composer-2.5", "composer-2", "closed composer-2.5"]);

      // Reopening would stop a running shell, so the old model compacts and its failure says so.
      yield* thread.turn("start a shell", { modelSelection });
      const kept = yield* (yield* thread.compact("/compact")).awaitTerminal();
      assert.deepEqual(openedModels, ["composer-2.5", "composer-2", "closed composer-2.5"]);
      const keptModel =
        'Compaction used "composer-2", not "composer-2.5", because a background shell was still running. Once the shell ends, send /compact again.';
      const tooLarge = makeProviderFailure({ message: "HTTP 413" });
      assert.equal(kept.failure?.message, `${keptModel} ${tooLarge.message}`);
      assert.equal(kept.failure?.retryable, false);

      // The retry without a blocked MCP server blames the model it ran on too.
      const refused = yield* thread.compact("/compact").pipe(Effect.flip);
      assert.include(
        makeProviderFailure({ cause: refused }).message,
        `${keptModel} Grok Build cannot run the model "composer-2".`,
      );
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("marks failed turns as promptDropped only when Cursor did not checkpoint the run", () =>
    Effect.gen(function* () {
      const checkpointedRuns = new Set<string>();
      const { harness, thread } = yield* openCursorHarness({
        model: "gemini-4-neon",
        agentId: "native-cursor-dropped",
        runCheckpointed: (runId) =>
          Effect.succeed(runId !== undefined && checkpointedRuns.has(runId)),
        onSend: ({ emitDelta, agentId, runId }) =>
          Effect.succeed({
            agentId,
            runId,
            cancel: Effect.void,
            // Cursor can compact the conversation before it saves the run's prompt.
            wait: Effect.suspend(() => emitDelta({ type: "summary-completed" })).pipe(
              Effect.as(
                cursorRunResult("error", {
                  id: runId,
                  error: {
                    message:
                      'AI Model Not Found Invalid parameters for registry model: "gemini-4-neon"',
                  },
                }),
              ),
            ),
          }),
      });
      const runFailed = Effect.fn("CursorDropped.runFailed")(function* () {
        const { turn, terminal } = yield* thread.turn("Resume");
        const providerTurn = harness.providerTurns().find((t) => t.runAttemptId === turn.attemptId);
        return { terminal, providerTurn };
      });

      const uncheckpointed = yield* runFailed();
      assert.equal(uncheckpointed.terminal.status, "failed");
      assert.equal(uncheckpointed.terminal.promptDropped, true);
      assert.equal(uncheckpointed.providerTurn?.promptDropped, true);

      checkpointedRuns.add("native-cursor-run-2");
      const checkpointed = yield* runFailed();
      assert.equal(checkpointed.terminal.status, "failed");
      assert.isUndefined(checkpointed.terminal.promptDropped);
      assert.isUndefined(checkpointed.providerTurn?.promptDropped);

      // After a restart no turn ends to report it, so the next turn start asks instead.
      const kept = (nativeTurnId: string) =>
        harness.session.nativeTurnKept!({
          providerThread: thread.currentProviderThread(),
          nativeTurnId,
        });
      assert.isFalse(yield* kept("native-cursor-run-1"));
      assert.isTrue(yield* kept("native-cursor-run-2"));
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("[#30348] says the command sandbox is unavailable when the SDK rejects it", () =>
    Effect.gen(function* () {
      const { thread } = yield* openCursorHarness({
        runtimePolicy: { runtimeMode: "auto" },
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

  it.effect("gives a captain only T3's tools and other threads every tool", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("cursor-captain-thread");
      const turns: Array<{
        readonly tools: ReadonlyArray<string> | undefined;
        readonly sources: ReadonlyArray<string>;
        readonly servers: ReadonlyArray<string>;
        readonly asks: boolean;
        readonly instructions: string | undefined;
      }> = [];
      let opens = 0;
      const fake = makeCursorRunner();
      // The agent opens before the thread's role is known.
      let { harness, thread } = yield* openCursorHarness({
        threadId,
        open: (openInput) =>
          Effect.map(fake.open(openInput), (session) => {
            opens += 1;
            return {
              ...session,
              editsRequestContext: true,
              send: (input) => {
                turns.push({
                  tools: openInput.options.tools,
                  sources: openInput.options.local?.settingSources ?? [],
                  servers: Object.keys(input.options?.mcpServers ?? {}),
                  asks: input.onQuestion !== undefined,
                  instructions: input.requestContext?.instructions,
                });
                return session.send(input);
              },
            };
          }),
      });
      const limited = {
        tools: ["mcp"],
        sources: ["mdm"],
        servers: ["t3-code"],
        asks: false,
        instructions: undefined,
      };

      yield* seedMcpSession(threadId, { capabilities: ["captain"] });
      yield* thread.turn("Coordinate.");
      yield* thread.turn("Keep going.");
      ({ harness, thread } = yield* reopenCursorHarness(harness, thread.currentProviderThread()));
      yield* thread.turn("Continue.");
      assert.deepEqual(turns, [limited, limited, limited]);
      assert.equal(opens, 3, "reopened once for the role, then resumed limited at once");

      yield* seedMcpSession(threadId);
      yield* thread.turn("Do it yourself.");
      const normal = turns.at(-1)!;
      assert.isUndefined(normal.tools);
      assert.includeMembers([...normal.sources], ["project", "user", "plugins"]);
      assert.isTrue(normal.asks);
      assert.include(normal.instructions ?? "", "ask_user_question");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("sends T3 instructions to each Cursor conversation that lacks them", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("cursor-device-thread");
      const sentMessages: Array<string> = [];
      const sentServers: Array<Record<string, unknown> | undefined> = [];
      const rewoundAfter: Array<string | null> = [];
      let rewindFails = false;
      let nextRunStatus: "finished" | "error" = "finished";
      let nextSummaryCompleted: { readonly failed?: boolean } | undefined;
      let createdAgents = 0;
      let teamBlocksT3 = false;
      let outage = false;
      let checkpointed = true;
      let durable = false;
      let durableInstructions: string | undefined;

      const setDeviceAccess = (device: boolean) =>
        seedMcpSession(threadId, { capabilities: device ? ["device", "preview"] : [] });

      let { harness, thread } = yield* openCursorHarness({
        threadId,
        open: (openInput) => {
          const agentId = openInput.agentId ?? `native-cursor-device-${++createdAgents}`;
          return Effect.succeed({
            agentId,
            listMessages: Effect.succeed([]),
            close: Effect.void,
            runCheckpointed: () => Effect.succeed(checkpointed),
            editsRequestContext: durable,
            rewindAfterRun: (runId) =>
              rewindFails
                ? Effect.fail(
                    new CursorAgentSdk.CursorAgentSdkRunnerError({
                      method: "agent.rewind",
                      cause: "store unavailable",
                    }),
                  )
                : Effect.sync(() => {
                    rewoundAfter.push(runId);
                    return true;
                  }),
            send: (input) =>
              Effect.suspend(() => {
                sentMessages.push(
                  typeof input.message === "string" ? input.message : input.message.text,
                );
                sentServers.push(input.options?.mcpServers);
                durableInstructions = input.requestContext?.instructions;
                // Team policy covers both the agent's and turn's servers and wraps in UnknownAgentError.
                if (
                  teamBlocksT3 &&
                  [openInput.options.mcpServers, input.options?.mcpServers].some(
                    (set) => set?.["t3-code"],
                  )
                ) {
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
                    return cursorRunResult(status, {
                      id: runId,
                      requestId: `native-request-${sentMessages.length}`,
                      ...(status === "error" ? { error: { message: "transient failure" } } : {}),
                      model: { id: input.options?.model?.id ?? "composer-2.5" },
                    });
                  }),
                  cancel: Effect.void,
                });
              }),
          });
        },
      });

      // Starts at run 5: a conversation from before T3 saved what it delivered, now resumed.
      let runOrdinal = 4;
      let lastProviderTurn: OrchestrationV2ProviderTurn | undefined;
      let notices = 0;
      const send = Effect.fn("CursorInstructions.send")(function* (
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
        const turnOptions = {
          runOrdinal,
          ...(nativeThreadHasTurns === undefined ? {} : { nativeThreadHasTurns }),
          ...(options?.model
            ? { modelSelection: { instanceId: CURSOR_INSTANCE, model: options.model } }
            : {}),
        };
        const turn = compact
          ? yield* thread.compact("Open the app.", turnOptions)
          : yield* thread.startTurn("Open the app.", turnOptions);
        yield* turn.awaitTerminal();
        lastProviderTurn = harness.providerTurns().find((t) => t.runAttemptId === turn.attemptId);
        notices = harness.turnItems(turn).filter((item) => item.type === "system_notice").length;
        const sent = sentMessages.at(-1)!;
        assert.notInclude(sent, "use your native tool", "Cursor's own subagents block the turn");
        return [
          sent.includes("## T3 Code orchestration"),
          sent.includes("## T3 Code devices"),
          sent.includes("## T3 Code browser"),
          sent.includes("<runtime_info>"),
        ] as const;
      });
      const told = (orch: boolean, dev: boolean, runtime: boolean) =>
        [orch, dev, dev, runtime] as const;

      const reopen = Effect.fn("CursorInstructions.reopen")(function* (
        stored = thread.currentProviderThread(),
      ) {
        ({ harness, thread } = yield* reopenCursorHarness(harness, stored));
      });

      yield* setDeviceAccess(true);
      assert.deepEqual(yield* send(false, true), told(true, true, true));
      assert.include(sentMessages.at(-1)!, "Use `delegate_task` for subagents");
      assert.deepEqual(yield* send(), told(false, false, false));
      yield* reopen();
      assert.deepEqual(
        yield* send(false, true),
        told(false, false, true),
        "a new session knows what the conversation was told",
      );

      const stored = thread.currentProviderThread();
      yield* reopen({
        ...stored,
        nativeMetadata: {
          ...stored.nativeMetadata,
          deliveredInstructions: {
            ...stored.nativeMetadata!.deliveredInstructions!,
            instructions: "digest-of-older-wording",
          },
        },
      });
      checkpointed = false;
      assert.deepEqual(
        yield* send(false, true, { status: "error" }),
        told(true, true, true),
        "changed instructions are sent again",
      );
      checkpointed = true;
      yield* reopen();
      assert.deepEqual(
        yield* send(false, true),
        told(true, true, true),
        "instructions in a dropped prompt are not recorded",
      );

      yield* send(true);
      yield* reopen();
      assert.deepEqual(yield* send(), told(true, true, true), "compaction drops instructions");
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
      );
      assert.deepEqual(yield* send(), told(false, false, false));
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
        yield* send(false, undefined, { model: "gemini-4-neon", summaryCompleted: {} }),
        told(false, false, false),
        "a failed auto-compaction keeps delivered instructions",
      );
      yield* reopen();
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
      const beforeRollbackRef = thread.currentProviderThread().nativeThreadRef;
      const rollbackToKept = thread.rollback(
        {
          type: "provider_turn",
          checkpointId: CheckpointId.make("cursor-device-kept-checkpoint"),
          appRunOrdinal: runOrdinal - 1,
          providerTurn: keptTurn,
        },
        [keptTurn],
      );
      rewindFails = true;
      yield* Effect.flip(rollbackToKept);
      rewindFails = false;
      assert.deepEqual(
        yield* send(false, true, { model: "gemini-4-neon" }),
        told(false, false, false),
      );
      const rewound = yield* rollbackToKept;
      // The rewind closed the SDK session, so the next send launches one.
      assert.equal(harness.session.providerSession.startupPhase, "launch");
      assert.deepEqual(rewoundAfter, [keptTurn.nativeTurnRef?.nativeId]);
      assert.deepEqual(rewound.providerThread.nativeThreadRef, beforeRollbackRef);
      yield* reopen();
      assert.deepEqual(
        yield* send(false, true, { model: "gemini-4-neon" }),
        told(true, true, true),
      );

      const priorThread = thread.currentProviderThread();
      const rolledBack = yield* thread.rollback(undefined, []);
      assert.strictEqual(rolledBack.providerThread.id, priorThread.id);
      assert.notStrictEqual(
        rolledBack.providerThread.nativeThreadRef?.nativeId,
        priorThread.nativeThreadRef?.nativeId,
      );
      assert.isUndefined(rolledBack.providerThread.nativeMetadata?.deliveredInstructions);
      assert.deepEqual(
        yield* send(false, false, { model: "gemini-4-neon" }),
        told(true, true, true),
      );

      // A team MCP policy blocks T3's server; an outage retry leaves the block to be found next turn.
      teamBlocksT3 = true;
      outage = true;
      yield* Effect.flip(send(false, false));
      assert.deepEqual(yield* send(false, false), told(false, false, true));
      assert.isUndefined(sentServers.at(-1));
      assert.property(sentServers.at(-2), "t3-code");
      assert.equal(notices, 1);
      assert.deepEqual(yield* send(), told(false, false, false));
      assert.isUndefined(sentServers.at(-1));
      assert.equal(notices, 0, "later turns skip the blocked server without another notice");
      teamBlocksT3 = false;
      yield* reopen();
      assert.deepEqual(
        yield* send(),
        told(false, false, true),
        "turns without T3's tools keep what was delivered before",
      );

      durable = true;
      yield* reopen();
      assert.deepEqual(yield* send(), told(false, false, true));
      assert.deepEqual(yield* send(), told(false, false, false));
      assert.include(durableInstructions, "Use `delegate_task` for subagents");
      assert.include(durableInstructions, "## T3 Code devices");
      teamBlocksT3 = true;
      yield* send();
      assert.isUndefined(sentServers.at(-1));
      assert.include(durableInstructions, "ask_user_question", "the question tool outlives MCP");
      assert.notInclude(durableInstructions, "## T3 Code orchestration");
      teamBlocksT3 = false;
      durable = false;
      yield* reopen();
      assert.deepEqual(
        yield* send(),
        told(true, true, true),
        "the prompt carries them again once the request context cannot",
      );
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("carries a dropped prompt forward, and resumes a checkpointed one natively", () =>
    Effect.gen(function* () {
      const sentMessages: Array<string> = [];
      const resumedRuns: Array<number> = [];
      // Cursor keeps a cancelled run in the conversation only once it saved a checkpoint.
      const checkpointedRuns = new Set<string>();
      const runEnds: Array<Deferred.Deferred<"finished" | "cancelled">> = [];
      const runDeltas: Array<(update: InteractionUpdate) => Effect.Effect<void>> = [];

      yield* seedMcpSession(ThreadId.make("cursor-steer-thread"));
      const { harness, thread } = yield* openCursorHarness({
        threadId: ThreadId.make("cursor-steer-thread"),
        agentId: "native-cursor-steer",
        runCheckpointed: (runId) =>
          Effect.succeed(checkpointedRuns.has(runId ?? `native-cursor-run-${sentMessages.length}`)),
        onSend: Effect.fn("CursorCarry.onSend")(function* ({ input, emitDelta, agentId, runId }) {
          if (input.resume === true) resumedRuns.push(sentMessages.length + 1);
          sentMessages.push(typeof input.message === "string" ? input.message : input.message.text);
          const ended = yield* Deferred.make<"finished" | "cancelled">();
          runEnds.push(ended);
          runDeltas.push(emitDelta);
          return {
            agentId,
            runId,
            wait: Deferred.await(ended).pipe(
              Effect.map((status) =>
                cursorRunResult(status, {
                  id: runId,
                  requestId: `native-request-${sentMessages.length}`,
                }),
              ),
            ),
            cancel: Deferred.succeed(ended, "cancelled"),
          };
        }),
      });

      const resume = (runOrdinal: number, selection?: ModelSelection) =>
        harness.session.resumeTurn!({
          threadId: thread.threadId,
          providerThread: thread.currentProviderThread(),
          modelSelection: selection ?? harness.defaultModelSelection,
          runtimePolicy: harness.defaultRuntimePolicy,
          runId: RunId.make(`cursor-steer-run-${runOrdinal}`),
          runOrdinal,
          providerTurnOrdinal: runOrdinal,
          attemptId: RunAttemptId.make(`cursor-steer-attempt-${runOrdinal}`),
          rootNodeId: NodeId.make(`cursor-steer-root-${runOrdinal}`),
          appThread: thread.appThread,
          messageId: MessageId.make(`cursor-steer-message-${runOrdinal}`),
        });

      const interruptRunning = Effect.fn("CursorCarry.interruptRunning")(function* (
        ordinal: number,
      ) {
        const running = yield* harness.awaitEventOf(
          "provider_turn.updated",
          (e) => e.providerTurn.ordinal === ordinal && e.providerTurn.status === "running",
        );
        yield* harness.session.interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: running.providerTurn.id,
        });
        return running.providerTurn;
      });

      const finishRun = Effect.fn("CursorCarry.finishRun")(function* (
        runIndex: number,
        runOrdinal: number,
      ) {
        yield* Deferred.succeed(runEnds[runIndex]!, "finished");
        yield* harness.awaitEventOf(
          "turn.terminal",
          (e) => e.runOrdinal === runOrdinal && e.status === "completed",
        );
      });

      const unknown = yield* Effect.flip(resume(1));
      assert(unknown._tag === "ProviderAdapterTurnStartError");
      assert.strictEqual(
        (unknown.cause as { readonly _tag?: string })._tag,
        "ProviderResumeUnsupportedError",
      );
      assert.lengthOf(sentMessages, 0);

      const instructionCopies = (index: number) =>
        sentMessages[index]!.split("## T3 Code orchestration").length - 1;
      const savedInstructions = () =>
        thread.currentProviderThread().nativeMetadata?.deliveredInstructions?.instructions;

      const firstPrompt = "Write me a 1000 word story about a dog.";
      const steerText = "No wait, a pig please.";
      yield* thread.startTurn(firstPrompt, { runOrdinal: 1 });
      const firstProviderTurn = yield* interruptRunning(1);
      yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 1);
      assert.isUndefined(savedInstructions(), "Cursor dropped the first prompt");
      assert.isTrue(
        yield* harness.session.nativeTurnKept!({
          providerThread: thread.currentProviderThread(),
          nativeTurnId: firstProviderTurn.nativeTurnRef!.nativeId!,
        }),
      );
      yield* thread.startTurn(steerText, { runOrdinal: 2 });
      assert.lengthOf(sentMessages, 2);
      assert.include(sentMessages[1]!, steerText);
      assert.include(sentMessages[1]!, firstPrompt);
      assert.include(sentMessages[1]!, "<runtime_info>");
      assert.equal(instructionCopies(1), 1);

      yield* finishRun(1, 2);
      assert.isDefined(savedInstructions());
      yield* thread.startTurn("Now a cow.", { runOrdinal: 3 });
      assert.notInclude(sentMessages[2]!, firstPrompt);
      assert.notInclude(sentMessages[2]!, "<runtime_info>");

      // Stopped before Cursor checkpointed it: resume replays the exact request Cursor dropped.
      yield* interruptRunning(3);
      yield* resume(4);
      assert.deepEqual(resumedRuns, []);
      assert.strictEqual(sentMessages[3], sentMessages[2]);

      // Stopped after a checkpoint: Cursor's own ResumeAction continues it, with no message.
      checkpointedRuns.add("native-cursor-run-4");
      yield* interruptRunning(4);
      yield* resume(5);
      assert.deepEqual(resumedRuns, [5]);
      assert.strictEqual(sentMessages[4], "");

      // Resumed run stopped before its own checkpoint: request is still in history.
      yield* interruptRunning(5);
      yield* resume(6);
      assert.deepEqual(resumedRuns, [5, 6]);

      yield* interruptRunning(6);
      yield* thread.startTurn("Make it shorter.", { runOrdinal: 7 });
      assert.notInclude(sentMessages[6]!, "Now a cow.");

      // Turn ending without a Stop resumes from checkpoint and stays resumable if stopped.
      checkpointedRuns.add("native-cursor-run-7");
      yield* finishRun(6, 7);
      yield* resume(8);
      yield* interruptRunning(8);
      yield* resume(9);
      assert.deepEqual(resumedRuns, [5, 6, 8, 9]);

      // Compaction before a checkpointed stop invalidates runtime instructions for the follow-up.
      yield* finishRun(8, 9);
      const neonSelection = { instanceId: CURSOR_INSTANCE, model: "gemini-4-neon" };
      yield* thread.startTurn("Switch model.", { runOrdinal: 10, modelSelection: neonSelection });
      assert.include(sentMessages[9]!, "as gemini-4-neon");
      yield* runDeltas[9]!({ type: "summary-completed" });
      checkpointedRuns.add("native-cursor-run-10");
      yield* interruptRunning(10);
      yield* resume(11, neonSelection);
      assert.strictEqual(sentMessages[10], "");
      yield* finishRun(10, 11);
      assert.isUndefined(savedInstructions());
      yield* thread.startTurn("After resume.", { runOrdinal: 12, modelSelection: neonSelection });
      assert.include(sentMessages[11]!, "as gemini-4-neon");
      assert.equal(instructionCopies(11), 1);

      // A replayed request delivers the instructions its dropped run carried.
      yield* interruptRunning(12);
      yield* resume(13, neonSelection);
      assert.strictEqual(sentMessages[12], sentMessages[11]);
      checkpointedRuns.add("native-cursor-run-13");
      yield* interruptRunning(13);
      yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 13);
      assert.isDefined(savedInstructions(), "Cursor kept the stopped run's prompt");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("projects Cursor directory trees and lint diagnostics as file search results", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      let workspace = "";
      const { harness, thread } = yield* openCursorHarness({
        agentId: "native-cursor-search",
        onSend: Effect.fn("CursorSearch.onSend")(function* ({ emitDelta, agentId }) {
          const mcpArgs = {
            providerIdentifier: "weather",
            toolName: "get_weather",
            args: { city: "Berlin" },
          };
          const updates: ReadonlyArray<InteractionUpdate> = [
            toolDelta("tool-call-started", "mcp-weather", { type: "mcp", args: mcpArgs }),
            toolOk("mcp-weather", "mcp", mcpArgs, {
              content: [
                { text: { text: "Preview complete" } },
                { image: { data: "iVBORw0KGgo=", mimeType: "image/png" } },
              ],
              isError: false,
            }),
            toolDelta(
              "tool-call-completed",
              "read-file",
              readTool("src/env.ts", "---\nfile body", 2),
            ),
            toolOk("read-image", "read", { path: "shots/home.png" }, imageRead),
            toolErr("read-missing-image", "read", { path: "shots/gone.png" }, { message: "error" }),
            toolDelta("tool-call-started", "read-open-image", readTool("shots/open.png")),
            toolOk(
              "ls-nested",
              "ls",
              { path: workspace },
              {
                directoryTreeRoot: lsNode(
                  workspace,
                  ["README.md"],
                  [
                    lsNode(
                      path.join(workspace, "src"),
                      ["index.ts"],
                      [lsNode(path.join(workspace, "src", "nested"), ["util.ts"])],
                    ),
                  ],
                ),
              },
            ),
            toolOk(
              "ls-empty",
              "ls",
              { path: path.join(workspace, "empty") },
              {
                directoryTreeRoot: lsNode(path.join(workspace, "empty")),
              },
            ),
            toolErr("ls-failed", "ls", { path: path.join(workspace, "missing") }, "ENOENT"),
            toolErr("grep-failed", "grep", { pattern: "TODO", path: "src" }, "search failed"),
            toolOk(
              "grep-counts",
              "grep",
              { pattern: "TODO", outputMode: "count" },
              {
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
            ),
            toolErr("glob-failed", "glob", { globPattern: "*.ts" }, "search failed"),
            toolOk(
              "lints",
              "readLints",
              { paths: ["src/a.ts", "src/b.ts"] },
              {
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
            ),
            toolOk(
              "lints-empty",
              "readLints",
              { paths: ["src/clean.ts"] },
              {
                totalFiles: 1,
                totalDiagnostics: 0,
                fileDiagnostics: [{ path: "src/clean.ts", diagnosticsCount: 0, diagnostics: [] }],
              },
            ),
            toolErr(
              "lints-failed",
              "readLints",
              { paths: ["src/a.ts"] },
              { errorMessage: "lint failed" },
            ),
            toolErr("lints-odd", "readLints", { paths: ["b.ts"] }, { message: "failed", code: 7 }),
            toolErr(
              "shell-denied",
              "shell",
              { command: "git log" },
              { command: "git log", error: "Not allowed in readonly mode.", isReadonly: true },
            ),
            toolErr(
              "shell-timeout",
              "shell",
              { command: "sleep 9" },
              { message: "Command timed out", command: "sleep 9", workingDirectory: "/repo" },
            ),
            toolDelta("tool-call-started", "slow-shell", {
              type: "shell",
              args: { command: "slow-shell" },
            }),
            toolDelta("tool-call-started", "fast-shell", {
              type: "shell",
              args: { command: "fast-shell" },
            }),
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
          for (const update of updates) yield* emitDelta(update);
          return {
            agentId,
            runId: "native-cursor-run",
            wait: Effect.succeed(cursorRunResult("finished")),
            cancel: Effect.void,
          };
        }),
      });
      workspace = harness.defaultRuntimePolicy.cwd!;
      yield* thread.turn("inspect the workspace");

      const mcpItems = harness
        .eventsOf("turn_item.updated")
        .flatMap((e) =>
          e.turnItem.type === "dynamic_tool" && e.turnItem.toolName === "mcp__weather__get_weather"
            ? [e.turnItem]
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
      assert.deepEqual(toolOutputImages(mcpItems.at(-1)?.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]);

      const shellItemIds = new Map(
        harness
          .turnItems()
          .flatMap((item) =>
            item.type === "command_execution" ? [[item.id, item.input] as const] : [],
          ),
      );
      assert.deepEqual(
        harness
          .eventsOf("command_output.delta")
          .map((e) => ({ command: shellItemIds.get(e.itemId), chunk: e.chunk })),
        [{ command: "slow-shell", chunk: "tick 1\n" }],
      );
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap(({ turnItem: item }) =>
            item.type === "dynamic_tool" && item.toolName === "Read" && item.status === "completed"
              ? [{ title: item.title, input: item.input }]
              : [],
          ),
        [
          { title: "Read src/env.ts", input: { path: "src/env.ts" } },
          { title: "Read shots/home.png", input: { path: "shots/home.png" } },
        ],
      );
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap(({ turnItem: item }) =>
            item.type === "dynamic_tool" && item.viewedImagePath !== undefined
              ? [[item.nativeItemRef?.nativeId, item.status, item.viewedImagePath]]
              : [],
          ),
        [["read-image", "completed", "shots/home.png"]],
      );
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap(({ turnItem: item }) =>
            item.type === "file_search" && item.status !== "running"
              ? [{ pattern: item.pattern, status: item.status, results: item.results }]
              : [],
          ),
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
          { pattern: path.join(workspace, "empty"), status: "completed", results: undefined },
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
          { pattern: "src/clean.ts", status: "completed", results: undefined },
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
        harness
          .turnItems()
          .flatMap((item) =>
            item.type === "command_execution" && item.status === "failed" ? [item.output] : [],
          ),
        ["Not allowed in readonly mode.", "Command timed out"],
      );
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("streams Cursor Task updates into the child thread before the task completes", () =>
    Effect.gen(function* () {
      const { events, childThreadId } = yield* runCursorTaskTurn(
        [
          { type: "thinking-delta", text: "Reading package.json." },
          { type: "thinking-completed", thinkingDurationMs: 1 },
          { type: "text-delta", text: "Looking." },
          { type: "step-completed", stepId: 1, stepDurationMs: 1 },
          { type: "text-delta", text: "Reading it." },
          toolDelta(
            "tool-call-started",
            "nested-read",
            readTool("package.json"),
            "nested",
          ) as CursorTaskUpdate,
          toolDelta(
            "tool-call-completed",
            "nested-read",
            readTool("package.json", '{"name":"fixture"}'),
            "nested",
          ) as CursorTaskUpdate,
        ],
        [
          { assistantMessage: { text: "Looking." } },
          { assistantMessage: { text: "Reading it." } },
          savedReadStep("nested-read", "package.json"),
          { assistantMessage: { text: "The name is fixture." } },
        ],
      );
      const taskCompletedAt = events.findIndex(
        (e) => e.type === "subagent.updated" && e.subagent.status === "completed",
      );
      const childItems = events.flatMap((e, index) =>
        e.type === "turn_item.updated" && e.turnItem.threadId === childThreadId
          ? [{ index, item: e.turnItem }]
          : [],
      );
      for (const type of ["reasoning", "dynamic_tool", "assistant_message"] as const) {
        assert.isTrue(
          childItems.some(({ index, item }) => item.type === type && index < taskCompletedAt),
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
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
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

  it.effect("shows web searches and fetches, once across a reconnect, and settles open ones", () =>
    Effect.gen(function* () {
      const web = (
        type: CursorWebToolUpdate["type"],
        callId: string,
        name: string,
        raw: unknown,
        modelCallId = "before-reconnect",
      ): CursorWebToolUpdate => ({
        type,
        callId,
        modelCallId,
        toolCall: cursorWebToolCall(name, raw),
      });
      const search = { searchTerm: "mercury planet" };
      const page = { url: "https://example.com" };
      const missing = { url: "https://example.com/missing" };
      const stopped = yield* Deferred.make<void>();
      const { harness, thread } = yield* openCursorHarness({
        onSend: Effect.fn("CursorWeb.onSend")(function* ({ emitDelta, agentId, runId }) {
          const fetched = web("tool-call-completed", "fetch", "webFetchToolCall", {
            args: page,
            result: { success: { ...page, markdown: "x".repeat(50_000) } },
          });
          for (const update of [
            web("tool-call-started", "search", "webSearchToolCall", { args: search }),
            web("tool-call-started", "fetch", "webFetchToolCall", { args: page }),
            fetched,
            // After a reconnect Cursor starts the step's calls again, finished ones too.
            web("tool-call-started", "search", "webSearchToolCall", { args: search }, "after"),
            web("tool-call-started", "fetch", "webFetchToolCall", { args: page }, "after"),
            { ...fetched, modelCallId: "after" },
            web(
              "tool-call-completed",
              "search",
              "webSearchToolCall",
              {
                args: search,
                result: {
                  success: {
                    references: [
                      {
                        title: "Web search results",
                        chunk:
                          "Links:\n1. [[PDF] Mercury\n(planet)](https://example.org/Mercury_(planet))\n2. [Facts](https://example.org/facts)\n\nSynthesis:\n1. [Not a hit](https://example.org/other)",
                      },
                      {
                        title: "Facts",
                        url: "https://example.org/facts",
                        chunk: "Full page text written to file: /tmp/facts.txt",
                      },
                    ],
                  },
                },
              },
              "after",
            ),
            web("tool-call-completed", "missing", "webFetchToolCall", {
              args: missing,
              result: { error: { ...missing, error: "404 Not Found" } },
            }),
            web("tool-call-started", "open", "webSearchToolCall", {
              args: { searchTerm: "venus" },
            }),
          ]) {
            yield* emitDelta(update);
          }
          return {
            agentId,
            runId,
            wait: Deferred.await(stopped).pipe(Effect.as(cursorRunResult("cancelled"))),
            cancel: Deferred.succeed(stopped, undefined).pipe(Effect.asVoid),
          };
        }),
      });
      const turn = yield* thread.startTurn("Look up Mercury.");
      yield* turn.awaitStarted();
      yield* turn.interrupt();
      yield* turn.awaitTerminal();

      assert.deepEqual(
        harness
          .turnItems(turn)
          .flatMap((item) =>
            item.type === "web_search"
              ? [{ status: item.status, patterns: item.patterns, results: item.results }]
              : [],
          ),
        [
          {
            status: "completed",
            patterns: ["mercury planet"],
            results: [
              { title: "[PDF] Mercury (planet)", url: "https://example.org/Mercury_(planet)" },
              { title: "Facts", url: "https://example.org/facts" },
            ],
          },
          {
            status: "completed",
            patterns: [page.url],
            results: [{ url: page.url, snippet: `${"x".repeat(500)}...` }],
          },
          {
            status: "failed",
            patterns: [missing.url],
            results: [{ url: missing.url, snippet: "404 Not Found" }],
          },
          { status: "interrupted", patterns: ["venus"], results: undefined },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("fills a Cursor Task child from its saved steps where live updates fell short", () =>
    Effect.gen(function* () {
      const { events, childThreadId } = yield* runCursorTaskTurn(
        [
          { type: "step-started", stepId: 1 },
          toolDelta(
            "tool-call-started",
            "open",
            readTool("open.json"),
            "nested",
          ) as CursorTaskUpdate,
          toolDelta(
            "tool-call-started",
            "lost",
            readTool("lost.json"),
            "nested",
          ) as CursorTaskUpdate,
          toolDelta(
            "tool-call-completed",
            "live",
            readTool("live.json", "{}"),
            "nested",
          ) as CursorTaskUpdate,
          generatedImage("live-image", "/assets/live.jpg") as CursorTaskUpdate,
          { type: "step-completed", stepId: 1, stepDurationMs: 1 },
        ],
        [
          savedReadStep("open", "open.json"),
          savedReadStep("live", "live.json"),
          savedReadStep("saved", "saved.json"),
          {
            toolCall: {
              toolCallId: "saved-fetch",
              webFetchToolCall: {
                args: { url: "https://example.com" },
                result: { success: { url: "https://example.com", markdown: "Example" } },
              },
            },
          },
          {
            toolCall: {
              toolCallId: "saved-image",
              generateImageToolCall: {
                args: imageArgs,
                result: { success: { filePath: "/assets/saved.jpg", imageData: "aW1hZ2U=" } },
              },
            },
          },
          { assistantMessage: { text: "Saved answer." } },
        ],
      );
      const finalItems = new Map<string, string>();
      for (const e of events) {
        if (e.type !== "turn_item.updated" || e.turnItem.threadId !== childThreadId) continue;
        if (e.turnItem.type === "dynamic_tool")
          finalItems.set(e.turnItem.title ?? "", e.turnItem.status);
        else if (e.turnItem.type === "web_search")
          finalItems.set(e.turnItem.results?.[0]?.url ?? "", e.turnItem.status);
        else if (e.turnItem.type === "assistant_message")
          finalItems.set(e.turnItem.text, e.turnItem.status);
      }
      assert.deepEqual(Object.fromEntries(finalItems), {
        "Read open.json": "completed",
        "Read lost.json": "interrupted",
        "Read live.json": "completed",
        "Read saved.json": "completed",
        "https://example.com": "completed",
        "Generate image": "completed",
        "Saved answer.\n\n![](</assets/live.jpg>)\n\n![](</assets/saved.jpg>)": "completed",
      });
      assert.notInclude(JSON.stringify(events), "aW1hZ2U=");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("keeps saved Cursor Task steps without call IDs as separate child items", () =>
    Effect.gen(function* () {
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
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("keeps the last 256 KiB of streamed shell output when the result carries none", () =>
    Effect.gen(function* () {
      const chunks = Array.from({ length: 3000 }, (_, index) => `${index}`.padEnd(255, ".") + "\n");
      let workspace = "";
      const { harness, thread } = yield* openCursorHarness({
        agentId: "native-cursor-shell",
        onSend: Effect.fn("CursorShell.onSend")(function* ({ emitDelta, agentId }) {
          const shell = {
            type: "shell" as const,
            args: { command: "yes", workingDirectory: workspace },
          };
          yield* emitDelta(toolDelta("tool-call-started", "shell-call", shell, "model-call"));
          for (const chunk of chunks) {
            yield* emitDelta({
              type: "shell-output-delta",
              event: { case: "stdout", value: { data: chunk }, toolCallId: "shell-call" },
            });
          }
          yield* emitDelta(
            toolOk("shell-call", "shell", shell.args, {
              exitCode: 0,
              signal: "",
              stdout: "",
              stderr: "",
              executionTime: 0,
            }),
          );
          return {
            agentId,
            runId: "native-cursor-run",
            wait: Effect.succeed(cursorRunResult("finished")),
            cancel: Effect.void,
          };
        }),
      });
      workspace = harness.defaultRuntimePolicy.cwd!;
      yield* thread.turn("hi");
      const completedCommands = harness
        .eventsOf("turn_item.updated")
        .flatMap(({ turnItem: item }) =>
          item.type === "command_execution" && item.status === "completed" ? [item] : [],
        );
      assert.lengthOf(completedCommands, 1);
      assert.equal(completedCommands[0]?.output, chunks.join("").slice(-256 * 1024));
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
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

  it.effect("shows generated images under the reply, also when the turn is stopped", () =>
    Effect.gen(function* () {
      const say = (text: string): ReadonlyArray<InteractionUpdate> => [
        { type: "text-delta", text },
        { type: "step-completed", stepId: 1, stepDurationMs: 1 },
      ];
      const turns: ReadonlyArray<ReadonlyArray<InteractionUpdate>> = [
        [
          ...say("Drawing."),
          generatedImage("a", "/assets/fox.jpg"),
          generatedImage("b", "/assets/fox-2.jpg"),
          generatedImage("c", "/assets/owl.jpg"),
          toolErr("d", "generateImage", imageArgs, { message: "No image was generated." }),
          toolOk("e", "generateImage", imageArgs, {}),
          ...say("Here. ![owl](/assets/owl.jpg)"),
          { type: "turn-ended" },
        ],
        [
          generatedImage("f", "/assets/cat.jpg"),
          toolDelta("tool-call-started", "g", { type: "generateImage", args: imageArgs }),
        ],
      ];
      const { harness, thread } = yield* openCursorHarness({
        onSend: Effect.fn("CursorImages.onSend")(function* ({
          emitDelta,
          agentId,
          runId,
          sendIndex,
        }) {
          for (const update of turns[sendIndex - 1] ?? []) yield* emitDelta(update);
          const stopped = yield* Deferred.make<void>();
          return {
            agentId,
            runId,
            wait:
              sendIndex === 1
                ? Effect.succeed(cursorRunResult("finished", { id: runId }))
                : Deferred.await(stopped).pipe(
                    Effect.as(cursorRunResult("cancelled", { id: runId })),
                  ),
            cancel: Deferred.succeed(stopped, undefined).pipe(Effect.asVoid),
          };
        }),
      });
      const rows = (turn: Parameters<typeof harness.turnItems>[0]) =>
        harness
          .turnItems(turn)
          .toSorted((left, right) => left.ordinal - right.ordinal)
          .flatMap((item): ReadonlyArray<unknown> =>
            item.type === "assistant_message"
              ? [item.text]
              : item.type === "dynamic_tool"
                ? [[item.status, item.output]]
                : [],
          );

      const first = yield* thread.turn("Draw.");
      assert.deepEqual(rows(first.turn), [
        "Drawing.",
        ["completed", "/assets/fox.jpg"],
        ["completed", "/assets/fox-2.jpg"],
        ["completed", "/assets/owl.jpg"],
        ["failed", "No image was generated."],
        ["completed", undefined],
        "Here. ![owl](/assets/owl.jpg)\n\n![](</assets/fox.jpg>)\n\n![](</assets/fox-2.jpg>)",
      ]);

      const second = yield* thread.startTurn("Draw again.");
      yield* second.awaitStarted();
      yield* second.interrupt();
      assert.equal((yield* second.awaitTerminal()).status, "interrupted");
      assert.deepEqual(rows(second), [
        ["completed", "/assets/cat.jpg"],
        ["interrupted", undefined],
        "![](</assets/cat.jpg>)",
      ]);
      assert.include(harness.assistantText(second), "![](</assets/cat.jpg>)");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect(
    "lists background shells, holds for awaited ones, stops them on Stop or rollback and wakes when one exits",
    () =>
      Effect.gen(function* () {
        const wakes: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const stopped: Array<string> = [];
        let report: (
          event: CursorAgentSdk.CursorBackgroundShellEvent,
        ) => Effect.Effect<void> = () => Effect.void;
        const shell = (id: string) => ({ id, pid: Number(id) * 10, command: `sleep ${id}` });
        const endShell = (
          id: string,
          opts: { stopped: boolean; exitCode?: number; outputPath?: string },
        ) =>
          report({
            ...shell(id),
            type: "ended",
            stopped: opts.stopped,
            exitCode: opts.exitCode,
            outputPath: opts.outputPath,
          });

        const { threadId, harness, thread } = yield* openCursorHarness({
          agentId: "native-cursor-background",
          continuationRequests: {
            offer: (request) => Effect.sync(() => wakes.push(request)),
            take: Effect.never,
          },
          onSend: Effect.fn("CursorBackground.onSend")(function* ({ input, emitDelta, agentId }) {
            report = input.onBackgroundShell!;
            yield* input.onStartupPhase!("plugins");
            yield* input.onStartupPhase!("plugins");
            for (const id of ["6", "7", "8"]) {
              yield* report({ ...shell(id), type: "started", stop: () => stopped.push(id) });
            }
            return {
              agentId,
              runId: "native-cursor-run",
              // Shell 6 exits after the agent's turn ended, before the run settles.
              wait: Effect.gen(function* () {
                yield* emitDelta({ type: "turn-ended" });
                yield* endShell("6", { stopped: false, exitCode: 0 });
                return cursorRunResult("finished");
              }),
              cancel: Effect.void,
            };
          }),
        });
        const { turn, terminal } = yield* thread.turn("hi");
        assert.deepEqual(
          harness
            .eventsOf("provider_session.updated")
            .map((event) => event.providerSession.startupPhase ?? null),
          ["launch", "plugins", null],
        );

        const formatUpdate = (
          event: Extract<ProviderAdapter.ProviderAdapterEvent, { type: "provider_thread.updated" }>,
        ) => ({
          tasks: (event.providerThread.pendingBackgroundTasks ?? []).map(
            ({ taskId, awaited }) => `${taskId}${awaited === true ? " awaited" : ""}`,
          ),
          sessionScoped: event.sessionScoped === true,
        });
        const seenThreadUpdates = new Set(harness.eventsOf("provider_thread.updated"));
        const nextThreadUpdate = Effect.fn("CursorBackground.nextThreadUpdate")(function* () {
          const next = yield* harness.awaitEventOf(
            "provider_thread.updated",
            (event) => !seenThreadUpdates.has(event),
          );
          seenThreadUpdates.add(next);
          return formatUpdate(next);
        });

        assert.deepStrictEqual(formatUpdate(harness.eventsOf("provider_thread.updated").at(-1)!), {
          tasks: ["7", "8"],
          sessionScoped: false,
        });
        assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);

        const providerThread = thread.currentProviderThread();
        // The agent names a shell by the pid Cursor showed it.
        assert.deepStrictEqual(
          yield* harness.session.awaitBackgroundTasks!({
            providerThread,
            taskIds: ["70", "missing"],
            awaited: true,
          }),
          { matched: ["70"] },
        );
        assert.deepStrictEqual(yield* nextThreadUpdate(), {
          tasks: ["7 awaited", "8"],
          sessionScoped: true,
        });

        yield* endShell("8", { stopped: false, exitCode: 1, outputPath: "/terminals/8.txt" });
        assert.deepStrictEqual(yield* nextThreadUpdate(), {
          tasks: ["7 awaited"],
          sessionScoped: true,
        });

        // Rolling back stops what discarded runs left running and drops queued wakes.
        yield* thread.rollback(undefined, []);
        assert.deepStrictEqual(stopped, ["7"]);
        assert.deepStrictEqual(
          yield* wakes[0]!.dispatchIfCurrent!(Effect.succeed("woken")),
          Option.none(),
        );
        yield* endShell("7", { stopped: true });
        assert.deepStrictEqual(yield* nextThreadUpdate(), { tasks: [], sessionScoped: true });
        // The server can still list the shells when the live session is resumed.
        assert.lengthOf(providerThread.pendingBackgroundTasks ?? [], 2);
        const resumed = yield* harness.session.resumeThread({ providerThread });
        assert.deepStrictEqual(resumed.pendingBackgroundTasks, []);

        yield* turn.interrupt({
          providerTurnId: terminal.providerTurnId,
          requestRuntimeRestart: true,
        });
        assert.deepStrictEqual(stopped, ["7"]);
        // A shell of the stopped run that is reported late is stopped, not kept.
        yield* report({ ...shell("9"), type: "started", stop: () => stopped.push("9") });
        assert.deepStrictEqual(stopped, ["7", "9"]);
        assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);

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
      }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("reports the shells a worker crash took in one lost-work event", () =>
    Effect.gen(function* () {
      const wakes: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      let report: (event: CursorAgentSdk.CursorBackgroundShellEvent) => Effect.Effect<void> = () =>
        Effect.void;
      const { threadId, harness, thread } = yield* openCursorHarness({
        continuationRequests: {
          offer: (request) => Effect.sync(() => wakes.push(request)),
          take: Effect.never,
        },
        onSend: Effect.fn("CursorLostShells.onSend")(function* ({ input, agentId, runId }) {
          report = input.onBackgroundShell!;
          for (const id of ["1", "2", "3"]) {
            yield* report({
              type: "started",
              id,
              pid: undefined,
              command: `sleep ${id}`,
              stop: () => {},
            });
          }
          return {
            agentId,
            runId,
            wait: Effect.succeed(cursorRunResult("finished", { id: runId })),
            cancel: Effect.void,
          };
        }),
      });
      const { turn } = yield* thread.turn("hi");
      const providerThread = thread.currentProviderThread();
      yield* harness.session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["2", "3"],
        awaited: true,
      });
      // A shell the user was already stopping is not lost.
      yield* harness.session.stopTask!({ providerThread, taskId: "3" });

      yield* report({ type: "lost", ids: ["1", "2", "3"] });

      const lost = yield* harness.awaitEventOf("background_work.lost");
      assert.equal(lost.threadId, threadId);
      assert.equal(lost.providerThreadId, providerThread.id);
      assert.deepStrictEqual(lost.tasks, [
        {
          taskId: "1",
          kind: "command",
          command: "sleep 1",
          description: "sleep 1",
          runId: turn.runId,
        },
        {
          taskId: "2",
          kind: "command",
          command: "sleep 2",
          description: "sleep 2",
          awaited: true,
          runId: turn.runId,
        },
      ]);
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) =>
          event.sessionScoped === true && event.providerThread.pendingBackgroundTasks?.length === 0,
      );
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
      assert.lengthOf(wakes, 0);
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("forks a thread into an independent copy that keeps its history on rewind", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-fork-" });
      const sourceCwd = path.join(root, "source");
      const forkCwd = path.join(root, "fork");
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubEnv("HOME", root);
          vi.stubEnv("USERPROFILE", root);
        }),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const inspect = (workspaceRef: string) =>
        Effect.gen(function* () {
          const store = yield* Effect.acquireRelease(
            Effect.promise(() => loadCursorSqlite().SqliteLocalAgentStore.open({ workspaceRef })),
            (store) => Effect.promise(() => store.dispose()),
          );
          const platform = yield* Effect.promise(() =>
            loadCursorSdk().createAgentPlatform({ workspaceRef, localStore: store }),
          );
          return { store, platform };
        });
      const source = yield* inspect(sourceCwd);
      const target = yield* inspect(forkCwd);

      // Conversation state fields: 19 names a branch, used as a label here; 32 is an active goal.
      const activeGoal = protoField(32, Buffer.from([0x20, 1]));
      const saveRun = async ({ platform }: typeof source, agentId: string, label: string) => {
        const queued = (await platform.store.listRuns(agentId)).items.find(
          (run) => run.status === "QUEUED",
        );
        const run = queued ?? (await platform.store.createFollowUpRun(agentId, {}));
        await platform.store.markRunStarting(agentId, run.runId);
        const state = Buffer.concat([protoField(19, Buffer.from(label)), activeGoal]);
        const checkpoint = await platform.checkpointStore.saveCheckpoint(agentId, {
          toBinary: () => state,
        });
        await platform.store.patchCheckpoint(agentId, run.runId, checkpoint);
        return run.runId;
      };
      const finishRun = ({ platform }: typeof source, agentId: string, runId: string) =>
        platform.store.markRunTerminal(agentId, runId, { status: "FINISHED" });
      const saved = ({ store }: typeof source, agentId: string) =>
        Effect.promise(async () => {
          const agent = await store.agents.get({ agentId });
          const bytes = await store.checkpoints.get({
            agentId,
            blobId: agent!.latestCheckpoint!.rootBlobId,
          });
          const state = Buffer.from(bytes!);
          return {
            label: protoGet(state, 19)?.toString(),
            goal: protoGet(state, 32) !== undefined,
            key: agent!.sdkMetadata?.blobEncryptionKey,
          };
        });

      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const { harness, thread } = yield* openCursorHarness({
        cwd: sourceCwd,
        open: (input) =>
          runner.open({ ...input, options: { local: { cwd: input.options.local!.cwd! } } }).pipe(
            Effect.map((session) => ({
              ...session,
              send: ({ message }: { readonly message: unknown }) =>
                Effect.promise(async () => {
                  const side = input.storeCwd === sourceCwd ? source : target;
                  const label = String(message).split("\n")[0]!;
                  const runId = await saveRun(side, session.agentId, label);
                  await finishRun(side, session.agentId, runId);
                  return {
                    runId,
                    agentId: session.agentId,
                    wait: Effect.succeed(cursorRunResult("finished", { id: runId })),
                    cancel: Effect.void,
                  };
                }),
            })),
          ),
      });
      const sourceId = thread.currentProviderThread().nativeThreadRef!.nativeId!;
      const first = yield* thread.turn("one");
      yield* thread.turn("/goal");
      const control = yield* thread.turn("/goal");
      yield* thread.turn("two");
      const sourceState = yield* saved(source, sourceId);

      // The source is still working on a later turn. A `/goal` control forks from the run before it.
      const busyRun = yield* Effect.promise(() => saveRun(source, sourceId, "three"));
      const forked = yield* thread.fork({
        providerTurnId: control.terminal.providerTurnId,
        runtimePolicy: { cwd: forkCwd },
      });
      yield* Effect.promise(() => finishRun(source, sourceId, busyRun));
      const forkId = forked.nativeThreadRef!.nativeId!;
      assert.notEqual(forkId, sourceId);
      assert.equal(forked.nativeMetadata?.cursorStoreCwd, forkCwd);
      assert.deepEqual(forked.forkedFrom, {
        providerThreadId: thread.currentProviderThread().id,
        providerTurnId: control.terminal.providerTurnId,
      });
      assert.isString(sourceState.key);
      assert.deepEqual(yield* saved(target, forkId), {
        label: "one",
        goal: false,
        key: sourceState.key,
      });

      const inFork = { providerThread: forked, runtimePolicy: { cwd: forkCwd } };
      assert.isNull(forked.goal ?? null);
      const forkControl = yield* thread.turn("/goal", inFork);
      yield* thread.turn("four", inFork);
      assert.equal((yield* saved(target, forkId)).label, "four");
      // Before its first run, a fork holds only what it inherited.
      const nested = yield* harness.session.forkThread({
        sourceProviderThread: forked,
        sourceProviderTurns: harness.providerTurns(),
        providerTurnId: forkControl.terminal.providerTurnId,
        targetThreadId: ThreadId.make("cursor-nested-fork"),
        runtimePolicy: { ...harness.defaultRuntimePolicy, cwd: forkCwd },
      });
      assert.equal((yield* saved(target, nested.nativeThreadRef!.nativeId!)).label, "one");
      const rewound = yield* harness.session.rollbackThread({
        providerThread: { ...forked, goal: { objective: "Ship it", status: "paused" } },
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("fork-start"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [],
      });
      assert.isNull(rewound.providerThread.goal);
      assert.equal(rewound.providerThread.nativeThreadRef?.nativeId, forkId);
      assert.equal((yield* saved(target, forkId)).label, "one");
      const untouched = yield* saved(source, sourceId);
      assert.deepEqual([untouched.label, untouched.goal], ["three", true]);

      yield* Effect.promise(() => source.platform.deleteAgent(sourceId));
      assert.equal((yield* saved(target, forkId)).label, "one");
      const gone = yield* Effect.flip(
        thread.fork({ providerTurnId: first.terminal.providerTurnId }),
      );
      assert.equal(gone._tag, "ProviderAdapterForkThreadError");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.live.each(["full-access", "auto", "captain"] as const)(
    "loads Cursor rules and plugins in %s mode and excludes symlinks to unrelated files",
    (mode) =>
      Effect.gen(function* () {
        const captain = mode === "captain";
        const runtimeMode = captain ? "full-access" : mode;
        const threadId = ThreadId.make("cursor-ancestor-rules-thread");
        if (captain) yield* seedMcpSession(threadId, { capabilities: ["captain"] });
        const { fileSystem, path, home, backend } = yield* liveCursorEnv("cursor-ancestor-rules-");
        const workspace = path.join(home, "repo");
        const rules = path.join(home, ".cursor", "rules");
        yield* fileSystem.makeDirectory(path.join(workspace, ".cursor"), { recursive: true });
        yield* fileSystem.makeDirectory(rules, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(home, "AGENTS.md"),
          "Ancestor markdown fixture.",
        );
        yield* fileSystem.writeFileString(path.join(workspace, "AGENTS.md"), "Project fixture.");
        yield* fileSystem.writeFileString(
          path.join(rules, "always.mdc"),
          "---\nalwaysApply: true\n---\nAncestor Cursor fixture.",
        );
        yield* fileSystem.writeFileString(
          path.join(rules, "hidden.mdc"),
          "---\nalwaysApply: true\n---\nIgnored fixture.",
        );
        yield* fileSystem.writeFileString(path.join(home, ".cursorignore"), "hidden.mdc\n");
        yield* fileSystem.writeFileString(
          path.join(workspace, ".cursor", "hooks.json"),
          JSON.stringify({ version: 1, hooks: { beforeSubmitPrompt: [{ command: "exit 0" }] } }),
        );
        // A pinned commit already in the plugin cache loads without git or network.
        const commit = "a".repeat(40);
        const plugins = path.join(home, ".cursor", "plugins");
        for (const [dir, name] of [
          [path.join(plugins, "local", "mine"), "user-plugin-skill"],
          [path.join(plugins, "cache", "cursor-public", "repo", commit), "repo-plugin-skill"],
        ] as const) {
          yield* fileSystem.makeDirectory(path.join(dir, "skills", name), { recursive: true });
          yield* fileSystem.writeFileString(path.join(dir, ".cache-complete"), "");
          yield* fileSystem.writeFileString(
            path.join(dir, "skills", name, "SKILL.md"),
            `---\nname: ${name}\ndescription: About ${name}.\n---\nBody of ${name}.`,
          );
        }
        yield* fileSystem.writeFileString(
          path.join(workspace, ".cursor", "settings.json"),
          JSON.stringify({
            plugins: {
              "cursor-public/repo": {
                enabled: true,
                gitUrl: "https://plugins.invalid/o/repo.git",
                gitRef: commit,
              },
            },
          }),
        );
        if (symlinksSupported) {
          const outside = path.join(home, "unrelated.mdc");
          yield* fileSystem.writeFileString(
            outside,
            "---\nalwaysApply: true\n---\nUnrelated fixture.",
          );
          yield* fileSystem.symlink(outside, path.join(rules, "external.mdc"));
        }
        const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
          Effect.provide(CursorSdk.layer),
        );
        const { thread } = yield* openCursorHarness({
          threadId,
          model: "composer-2",
          cwd: workspace,
          environment: { CURSOR_API_KEY: "synthetic-cursor-api-key" },
          runtimePolicy: { runtimeMode },
          open: (openInput) => {
            // No sandbox choice: skips the prewarm store and needs no sandbox support.
            const { sandboxOptions: _, ...local } = openInput.options.local ?? {};
            return runner.open({ ...openInput, options: { ...openInput.options, local } }).pipe(
              Effect.map((session) => ({
                ...session,
                // The seeded MCP endpoint is not served.
                send: ({ options: _options, ...input }) => session.send(input),
              })),
            );
          },
        });
        yield* thread.startTurn("What is 17 + 25?");

        const context = yield* Deferred.await(backend.requestContext);
        assert.equal(context.includes("Project fixture."), !captain);
        assert.isTrue(context.includes("Ancestor markdown fixture."));
        assert.isTrue(context.includes("Ancestor Cursor fixture."));
        assert.isFalse(context.includes("Unrelated fixture."));
        // The SDK's own discovery skips the .cursorignore check for regular .mdc files.
        if (mode !== "full-access") assert.isFalse(context.includes("Ignored fixture."));
        // hooksConfig (28) names the project's configured hook steps.
        assert.equal(
          protoGet(context, 28)?.includes("beforeSubmitPrompt") === true,
          mode === "full-access",
        );
        assert.equal(context.includes("user-plugin-skill"), !captain);
        assert.equal(context.includes("repo-plugin-skill"), mode === "full-access");
      }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.live("keeps T3 instructions in the request context and out of the user message", () =>
    Effect.gen(function* () {
      const { home, backend } = yield* liveCursorEnv("cursor-request-context-");
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const threadId = ThreadId.make("cursor-request-context-thread");
      yield* seedMcpSession(threadId, { capabilities: ["preview"] });
      const sent: Array<string> = [];
      const { thread } = yield* openCursorHarness({
        threadId,
        model: "composer-2",
        cwd: home,
        environment: { CURSOR_API_KEY: "synthetic-cursor-api-key" },
        open: (openInput) =>
          runner
            .open({
              ...openInput,
              // No sandbox choice: skips the prewarm store and needs no sandbox support.
              options: { ...openInput.options, local: { cwd: home, settingSources: [] } },
            })
            .pipe(
              Effect.map((session) => ({
                ...session,
                send: (input) => {
                  sent.push(typeof input.message === "string" ? input.message : input.message.text);
                  // The seeded MCP endpoint is not served.
                  const { options: _options, ...withoutMcp } = input;
                  return session.send(withoutMcp);
                },
              })),
            ),
      });
      yield* thread.startTurn("What is 17 + 25?");

      const context = yield* Deferred.await(backend.requestContext);
      assert.isTrue(context.includes("## T3 Code orchestration"));
      assert.isTrue(context.includes("## T3 Code browser"));
      assert.isFalse(context.includes("## T3 Code devices"));
      // Global type (3), user source (4) and isSavedUserRule (18): Cursor rereads only such
      // rules on every turn, so a change in tool access applies before the next compaction.
      assert.isTrue(
        protoGet(context, 2)?.subarray(-9).equals(Buffer.from("1a020a002002900101", "hex")),
      );
      assert.include(sent[0], "What is 17 + 25?");
      assert.notInclude(sent[0], "## T3 Code orchestration");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.live("hides the skills the user switched off from the request context and the prompt", () =>
    Effect.gen(function* () {
      const { fileSystem, path, home, backend } = yield* liveCursorEnv("cursor-disabled-skills-");
      const skills = path.join(home, ".cursor", "skills");
      const pluginSkills = path.join(home, ".cursor", "plugins", "local", "acme", "skills");
      for (const [dir, name, extra] of [
        [path.join(skills, "review"), "review", ""],
        [path.join(skills, "deploy"), "deploy", "disable-model-invocation: true\n"],
        [path.join(skills, "house-style"), "house-style", "alwaysApply: true\n"],
        [path.join(pluginSkills, "guide"), "Acme Guide", ""],
      ] as const) {
        yield* fileSystem.makeDirectory(dir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: About ${name}.\n${extra}---\nBody of ${name}.`,
        );
      }
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const threadId = ThreadId.make("cursor-disabled-skills-thread");
      yield* seedMcpSession(threadId, { disabledSkills: ["Deploy", "house-style", "acme-guide"] });
      const sent: Array<string> = [];
      const { thread } = yield* openCursorHarness({
        threadId,
        model: "composer-2",
        cwd: home,
        environment: { CURSOR_API_KEY: "synthetic-cursor-api-key" },
        open: (openInput) =>
          runner
            .open({
              ...openInput,
              options: {
                ...openInput.options,
                local: { cwd: home, settingSources: ["user", "plugins"] },
              },
            })
            .pipe(
              Effect.map((session) => ({
                ...session,
                send: (input) => {
                  sent.push(typeof input.message === "string" ? input.message : input.message.text);
                  const { options: _options, ...withoutMcp } = input;
                  return session.send(withoutMcp);
                },
              })),
            ),
      });
      yield* thread.startTurn("$review $deploy Ship it.");

      const context = (yield* Deferred.await(backend.requestContext)).toString();
      // The SDK sends a skill twice: as a rule and as an agent skill.
      assert.equal(context.split("Body of review.").length - 1, 2);
      assert.notInclude(context, "Body of deploy.");
      assert.notInclude(context, "Body of house-style.");
      assert.notInclude(context, "Body of Acme Guide.");
      assert.include(sent[0], "/review $deploy Ship it.");
      assert.notInclude(sent[0], "Body of deploy.");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.live("loads the rules of a workspace folder inside the project folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-folder-rules-" });
      // A plain project folder holding a repository, as discovered by WorkspaceFolders.
      const project = path.join(home, "project");
      const app = path.join(project, "app");
      const rules = path.join(app, ".cursor", "rules");
      yield* fileSystem.makeDirectory(path.join(app, ".git"), { recursive: true });
      yield* fileSystem.makeDirectory(rules, { recursive: true });
      yield* fileSystem.writeFileString(path.join(app, "AGENTS.md"), "Folder markdown fixture.");
      yield* fileSystem.writeFileString(
        path.join(rules, "always.mdc"),
        "---\nalwaysApply: true\n---\nFolder Cursor fixture.",
      );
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
                cwd: project,
                workspace: {
                  folders: [{ name: "app", path: app, isGitRepository: true }],
                  extraRoots: [],
                },
              },
              threadId: ThreadId.make("cursor-folder-rules-thread"),
              platform: "linux",
            }),
          ),
        ),
        (agent) => Effect.sync(() => agent.close()),
      );
      yield* Effect.promise(() => agent.send("What is 17 + 25?"));

      const context = yield* Deferred.await(backend.requestContext);
      assert.isTrue(context.includes("Folder markdown fixture."));
      assert.isTrue(context.includes("Folder Cursor fixture."));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("opens a model added to the account after its workspace already ran an agent", () =>
    Effect.gen(function* () {
      const { home, backend } = yield* liveCursorEnv("cursor-new-model-");
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const open = (model: string) =>
        Effect.acquireRelease(
          runner.open({
            operation: "create",
            // Full access prewarms a second SDK store that stays open during Windows cleanup.
            options: liveAgentOptions(
              model,
              home,
              `cursor-new-model-${model}`,
              "auto-accept-edits",
            ),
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

  it.live("keeps MCP connections between turns until servers, config or team policy change", () =>
    Effect.gen(function* () {
      const { fileSystem, path, home, backend } = yield* liveCursorEnv("cursor-mcp-reuse-");
      const connections: Array<string> = [];
      const mcpServer = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const server = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              if (request.method !== "POST") return void response.writeHead(405).end();
              const { id, method, params } = JSON.parse(body);
              if (id === undefined) return void response.writeHead(202).end();
              if (method === "initialize") {
                connections.push(`${request.url} ${request.headers.authorization ?? ""}`.trim());
              }
              const result =
                method === "initialize"
                  ? {
                      protocolVersion: params.protocolVersion,
                      capabilities: { tools: {} },
                      serverInfo: { name: "fixture", version: "1" },
                    }
                  : method === "tools/list"
                    ? { tools: [{ name: "fixture_tool", inputSchema: { type: "object" } }] }
                    : method === "resources/list"
                      ? { resources: [] }
                      : { prompts: [] };
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
            });
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          return server;
        }),
        (server) =>
          Effect.sync(() => {
            server.closeAllConnections();
            server.close();
          }),
      );
      const address = mcpServer.address();
      const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      const writeConfig = (name: string) =>
        fileSystem.writeFileString(
          path.join(home, ".cursor", "mcp.json"),
          JSON.stringify({ mcpServers: { [name]: { url: `${origin}/${name}` } } }),
        );
      yield* fileSystem.makeDirectory(path.join(home, ".cursor"), { recursive: true });
      yield* writeConfig("docs");

      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      backend.teamPolicy = {};
      const openedAt = Date.parse("2030-01-01T00:00:00.000Z");
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.setSystemTime(openedAt)),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      const session = yield* Effect.acquireRelease(
        runner.open({
          operation: "create",
          options: liveAgentOptions("composer-2", home, "cursor-mcp-reuse", "auto-accept-edits"),
          threadId: ThreadId.make("cursor-mcp-reuse"),
          providerSessionId: ProviderSessionId.make("cursor-mcp-reuse"),
        }),
        (session) => Effect.ignore(session.close),
      );
      const send = (token: string) =>
        session.send({
          message: "Hello.",
          onQuestion: () => Effect.succeed(CURSOR_QUESTION_UNANSWERED),
          options: {
            mcpServers: {
              "t3-code": {
                type: "http",
                url: `${origin}/t3`,
                headers: { Authorization: `Bearer ${token}` },
              },
            },
          },
        });
      // The SDK answers the backend's context request only once every MCP server connected.
      const turn = (token: string) =>
        Effect.gen(function* () {
          connections.length = 0;
          const context = (backend.requestContext = yield* Deferred.make<Buffer>());
          const run = yield* send(token);
          const seen = (yield* Deferred.await(context)).toString();
          yield* run.cancel;
          yield* Effect.ignore(run.wait);
          return { connections: connections.toSorted(), seen };
        });

      const first = yield* turn("one");
      assert.include(first.connections, "/t3 Bearer one");
      assert.include(first.connections, "/docs");

      const second = yield* turn("one");
      assert.deepEqual(second.connections, []);
      assert.include(second.seen, "fixture_tool");
      assert.include(second.seen, "ask_user_question");

      assert.deepEqual((yield* turn("two")).connections, ["/docs", "/t3 Bearer two"]);
      assert.deepEqual((yield* turn("two")).connections, []);

      yield* writeConfig("wiki");
      assert.deepEqual((yield* turn("two")).connections, ["/t3 Bearer two", "/wiki"]);

      // The SDK rereads team settings after ten minutes.
      backend.teamPolicy = { allowOnly: `${origin}/t3` };
      vi.setSystemTime(openedAt + 11 * 60_000);
      assert.deepEqual((yield* turn("two")).connections, ["/t3 Bearer two"]);
      backend.teamPolicy = {};
      vi.setSystemTime(openedAt + 22 * 60_000);
      assert.deepEqual((yield* turn("two")).connections, ["/t3 Bearer two", "/wiki"]);

      backend.teamPolicy = { blockAllMcp: true };
      vi.setSystemTime(openedAt + 33 * 60_000);
      const blocked = yield* Effect.flip(send("two"));
      assert.deepEqual(CursorAgentSdk.blockedInlineMcpServers(blocked), ["t3-code"]);
      // Every turn offers the question tool, so that policy must not stop turns.
      const context = (backend.requestContext = yield* Deferred.make<Buffer>());
      const run = yield* session.send({
        message: "Hello.",
        onQuestion: () => Effect.succeed(CURSOR_QUESTION_UNANSWERED),
      });
      yield* Deferred.await(context);
      yield* run.cancel;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("receives the web tool calls the SDK leaves out of its updates", () =>
    Effect.gen(function* () {
      const { home, backend } = yield* liveCursorEnv("cursor-web-tools-");
      const str = (field: number, value: string) => protoField(field, Buffer.from(value));
      // InteractionUpdate.tool_call_completed (3) > ToolCall (2) > one tool with args and result.
      const completed = (callId: string, tool: number, args: Buffer, result: Buffer) =>
        protoField(
          3,
          Buffer.concat([
            str(1, callId),
            protoField(
              2,
              protoField(tool, Buffer.concat([protoField(1, args), protoField(2, result)])),
            ),
          ]),
        );
      const url = "https://example.com";
      backend.updates.push(
        completed("lookup", 44, str(1, "cursor"), protoField(1)),
        completed(
          "fetch",
          37,
          str(1, url),
          protoField(1, Buffer.concat([str(1, url), str(2, "Example Domain")])),
        ),
        // The SDK reports reads by itself, so this one ends the wait.
        completed("read", 8, str(1, "README.md"), protoField(1)),
      );
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const session = yield* Effect.acquireRelease(
        runner.open({
          operation: "create",
          options: liveAgentOptions("composer-2", home, "cursor-web-tools", "auto-accept-edits"),
          threadId: ThreadId.make("cursor-web-tools"),
          providerSessionId: ProviderSessionId.make("cursor-web-tools"),
        }),
        (session) => Effect.ignore(session.close),
      );
      const received: Array<unknown> = [];
      const done = yield* Deferred.make<void>();
      const run = yield* session.send({
        message: "Fetch example.com",
        onDelta: (update) =>
          Effect.suspend(() => {
            if (update.type !== "tool-call-completed") return Effect.void;
            if (update.callId === "read") return Deferred.succeed(done, undefined);
            received.push(update.toolCall);
            return Effect.void;
          }),
      });
      yield* Deferred.await(done);
      yield* run.cancel;
      assert.deepEqual(received, [
        {
          type: "webFetch",
          args: { query: url },
          result: { status: "success", value: { results: [{ url, snippet: "Example Domain" }] } },
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reports the goal the SDK saves and continues it only when allowed", () =>
    Effect.gen(function* () {
      const { home, backend } = yield* liveCursorEnv("cursor-goal-hook-");
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const session = yield* Effect.acquireRelease(
        runner.open({
          operation: "create",
          options: liveAgentOptions("composer-2", home, "cursor-goal-hook", "auto-accept-edits"),
          threadId: ThreadId.make("cursor-goal-hook"),
          providerSessionId: ProviderSessionId.make("cursor-goal-hook"),
        }),
        (session) => Effect.ignore(session.close),
      );
      const goal: CursorNativeGoal = {
        id: "11111111-2222-4333-8444-555555555555",
        objective: "Ship it",
        status: "active",
      };
      let requests = 0;
      // Answers with ConversationStateStructure.goal_state, then InteractionUpdate.turn_ended.
      const answer = (continuations: number) => [
        protoField(
          3,
          protoField(
            32,
            Buffer.concat([
              protoField(1, Buffer.from(session.agentId)),
              protoField(2, Buffer.from(goal.id)),
              protoField(3, Buffer.from(goal.objective)),
              Buffer.from([4 << 3, 1, 8 << 3, continuations]),
            ]),
          ),
        ),
        protoField(1, protoField(14)),
      ];
      backend.reply = () => answer(++requests);

      const reports: Array<string> = [];
      const run = yield* session.send({
        message: "Start.",
        onGoal: (reported, continuing) =>
          Effect.sync(() => {
            reports.push(`${continuing ? "continue?" : "saved"} ${reported?.objective ?? "none"}`);
            return requests < 2;
          }),
      });
      assert.equal((yield* run.wait).status, "finished");
      assert.equal(requests, 2);
      assert.deepEqual(reports, [
        "saved none",
        "saved Ship it",
        "continue? Ship it",
        "continue? Ship it",
      ]);

      assert.deepEqual(yield* session.readGoal!, goal);

      // A steer sent while T3 decides runs first. The goal continues after it.
      requests = 0;
      backend.reply = () => answer(++requests < 3 ? 10 : 11);
      const asked = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<boolean>();
      const steered = yield* session.send({
        message: "Go on.",
        onGoal: (_, continuing) =>
          !continuing || requests > 2
            ? Effect.succeed(false)
            : requests === 2
              ? Effect.succeed(true)
              : Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answered))),
      });
      yield* Deferred.await(asked);
      assert.equal(yield* steered.steer!("Also this."), "complete_delivered");
      yield* Deferred.succeed(answered, true);
      assert.equal((yield* steered.wait).status, "finished");
      assert.equal(requests, 3);

      const cleared = (yield* session.clearGoal!)!;
      assert.deepEqual(cleared.goal, goal);
      assert.isNull(yield* session.readGoal!);
      assert.isNull(yield* session.clearGoal!);
      // The removal is a run of its own: a rewind can keep it or undo it.
      backend.reply = () => [protoField(1, protoField(14))];
      yield* (yield* session.send({ message: "Next." })).wait;
      yield* session.rewindAfterRun!(cleared.runId);
      assert.isNull(yield* session.readGoal!);
      yield* session.rewindAfterRun!(run.runId);
      assert.deepEqual(yield* session.readGoal!, goal);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("steers a run with images the backend fetches from the agent's blob store", () =>
    Effect.gen(function* () {
      const { home, backend } = yield* liveCursorEnv("cursor-steer-images-");
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provide(CursorSdk.layer),
      );
      const session = yield* Effect.acquireRelease(
        runner.open({
          operation: "create",
          options: liveAgentOptions("composer-2", home, "cursor-steer-images", "auto-accept-edits"),
          threadId: ThreadId.make("cursor-steer-images"),
          providerSessionId: ProviderSessionId.make("cursor-steer-images"),
        }),
        (session) => Effect.ignore(session.close),
      );
      const image = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
      const fetched = yield* Deferred.make<Buffer>();
      let steered: { readonly text: string; readonly mimeType: string } | undefined;
      backend.onClientMessage = (message, reply) => {
        // conversationAction (4) > injectContextAction (19) > userContext (3) > userMessage (1).
        const injection = protoPath(message, [4, 19]);
        if (injection !== undefined) {
          const userMessage = protoPath(injection, [3, 1]) ?? Buffer.alloc(0);
          // selectedContext (3) > selectedImages (1): blobId (1), mimeType (7).
          const selected = protoPath(userMessage, [3, 1]) ?? Buffer.alloc(0);
          steered = {
            text: protoGet(userMessage, 1)?.toString() ?? "",
            mimeType: protoGet(selected, 7)?.toString() ?? "",
          };
          // kvServerMessage (4) > getBlobArgs (2).
          reply(protoField(4, protoField(2, protoField(1, protoGet(selected, 1)))));
          // interactionUpdate (1) > contextInjectionState (23) > state (2) > delivered (2).
          const delivered = protoField(2, protoField(2));
          const state = Buffer.concat([protoField(1, protoGet(injection, 1)), delivered]);
          reply(protoField(1, protoField(23, state)));
        }
        // kvClientMessage (3) > getBlobResult (2) > blobData (1).
        const blob = protoPath(message, [3, 2, 1]);
        if (blob !== undefined) Deferred.doneUnsafe(fetched, Effect.succeed(blob));
      };

      const run = yield* session.send({ message: "Hello." });
      yield* Deferred.await(backend.requestContext);
      const outcome = yield* run.steer!("Look at this.", [
        { data: image.toString("base64"), mimeType: "image/png" },
      ]);
      assert.equal(outcome, "complete_delivered");
      assert.deepEqual(steered, { text: "Look at this.", mimeType: "image/png" });
      assert.isTrue(image.equals(yield* Deferred.await(fetched)));
      yield* run.cancel;
      yield* Effect.ignore(run.wait);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("maps runtime modes to the SDK sandbox, auto-review and approval controls", () => {
    const base = { interactionMode: "default" as const, cwd: "/tmp/cursor-adapter" };
    type Policy = Parameters<typeof cursorRuntimeAgentPolicy>[0];
    type Platform = Parameters<typeof cursorRuntimeAgentPolicy>[1];
    const cases: ReadonlyArray<
      readonly [Partial<Policy> & Pick<Policy, "runtimeMode">, Platform, boolean, boolean, boolean]
    > = [
      [{ runtimeMode: "full-access" }, "linux", false, false, false],
      [{ runtimeMode: "auto-accept-edits" }, "linux", false, true, true],
      [{ runtimeMode: "auto" }, "linux", true, true, true],
      [{ runtimeMode: "approval-required" }, "linux", true, true, true],
      [
        {
          runtimeMode: "full-access",
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        },
        "linux",
        false,
        true,
        false,
      ],
      [
        {
          runtimeMode: "approval-required",
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        },
        "linux",
        false,
        false,
        false,
      ],
      [{ runtimeMode: "auto-accept-edits" }, "win32", false, true, true],
      [{ runtimeMode: "auto", approvalPolicy: "never" }, "win32", false, true, false],
      // Auto-review can gate Windows execution without the unsupported SDK sandbox.
      [{ runtimeMode: "auto" }, "win32", true, false, true],
      [{ runtimeMode: "approval-required" }, "win32", true, false, true],
      [
        { runtimeMode: "auto", sandboxPolicy: { type: "workspaceWrite" } },
        "win32",
        true,
        true,
        true,
      ],
    ];
    for (const [override, platform, autoReview, sandboxEnabled, asksApproval] of cases) {
      assert.deepEqual(cursorRuntimeAgentPolicy({ ...base, ...override }, platform), {
        autoReview,
        sandboxEnabled,
        asksApproval,
      });
    }
  });

  it.effect("asks the user about tool approvals and settles them when the turn stops", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("cursor-approvals");
      yield* seedMcpSession(threadId);
      const handlers: Array<CursorAgentSdk.CursorToolApprovalHandler | undefined> = [];
      const finished = yield* Deferred.make<void>();
      const onSend = ({ input, agentId, runId }: CursorSendContext) =>
        Effect.sync(() => {
          handlers.push(input.onToolApproval);
          return {
            agentId,
            runId,
            wait: Deferred.await(finished).pipe(
              Effect.as(cursorRunResult("cancelled", { id: runId })),
            ),
            cancel: Deferred.succeed(finished, undefined).pipe(Effect.asVoid),
          };
        });

      const full = yield* openCursorHarness({ onSend });
      yield* full.thread.startTurn("Go.");
      assert.isUndefined(handlers[0]);

      const mcp = (serverName: string, toolName: string) =>
        ({ kind: "mcp", serverName, toolName, args: { city: "Oslo" } }) as const;

      // Auto-review flagged this T3 tool call, so the user decides.
      const reviewed = yield* openCursorHarness({
        threadId,
        runtimePolicy: { runtimeMode: "auto" },
        onSend,
      });
      const reviewedTurn = yield* reviewed.thread.startTurn("Go.");
      const flagged = yield* Effect.forkChild(handlers[1]!(mcp("t3-code", "delegate_task")));
      const flaggedRequest = yield* reviewedTurn.awaitRequest(() => true);
      yield* reviewedTurn.respond({ requestId: flaggedRequest.id, decision: "decline" });
      assert.equal((yield* Fiber.join(flagged)).kind, "rejected");

      const { workspace, harness, thread } = yield* openCursorHarness({
        threadId,
        runtimePolicy: { runtimeMode: "auto-accept-edits" },
        onSend,
      });
      const turn = yield* thread.startTurn("Go.");
      const ask = handlers[2]!;
      const shell = { kind: "shell", command: "git push", workingDirectory: workspace } as const;
      const seen = new Set<string>();
      const nextRequest = turn
        .awaitRequest((request) => !seen.has(request.id))
        .pipe(Effect.tap((request) => Effect.sync(() => seen.add(request.id))));
      const answer = Effect.fnUntraced(function* (
        request: ToolApprovalRequest,
        response: Omit<ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput, "requestId">,
      ) {
        const asked = yield* Effect.forkChild(ask(request));
        const pending = yield* nextRequest;
        yield* turn.respond({ requestId: pending.id, ...response });
        return yield* Fiber.join(asked);
      });

      assert.deepEqual(yield* ask(mcp("t3-code", "delegate_task")), { kind: "approved" });
      assert.equal(
        (yield* ask({ kind: "teleport" } as unknown as ToolApprovalRequest)).kind,
        "rejected",
      );
      assert.lengthOf(harness.requests(), 0);

      assert.deepEqual(yield* answer(shell, { decision: "accept" }), { kind: "approved" });
      assert.deepEqual(
        yield* answer(mcp("weather", "delegate_task"), {
          decision: "decline",
          feedback: "Use the staging remote",
        }),
        {
          kind: "rejected",
          reason: "The user declined this tool call and said:\nUse the staging remote",
        },
      );
      const write = {
        kind: "write",
        path: "/repo/.git/config",
        isNewFile: false,
        diff: "- bare = false\n+ bare = true",
        reason: "Protected config file: config",
      } as const;
      yield* answer(write, { decision: "decline" });
      yield* answer(
        { ...write, diff: `${"- line\n".repeat(5_000)}+ last` },
        { decision: "decline" },
      );
      const cards = harness
        .turnItems(turn)
        .flatMap((item) => (item.type === "approval_request" ? [item] : []));
      assert.deepEqual(
        cards.map((card) => [card.requestKind, card.appName, card.prompt?.split("\n")[0]]),
        [
          ["command", undefined, "git push"],
          ["permission", "weather", "delegate_task"],
          ["file-change", undefined, "edit /repo/.git/config"],
          ["file-change", undefined, "edit /repo/.git/config"],
        ],
      );
      assert.include(cards[2]?.prompt ?? "", write.diff);
      assert.equal(cards[2]?.reason, write.reason);
      assert.isBelow(cards[3]?.prompt?.length ?? Number.POSITIVE_INFINITY, 25_000);
      assert.isTrue(cards[3]?.prompt?.endsWith("+ last"));
      assert.include(cards[3]?.reason ?? "", "characters in the middle are not shown");
      assert.notInclude(
        cards[0]?.options?.map((option) => option.decision) ?? ["acceptForSession"],
        "acceptForSession",
      );

      // A request the run withdraws closes its card.
      const withdrawn = yield* Effect.forkChild(ask(shell));
      const withdrawnRequest = yield* nextRequest;
      yield* Fiber.interrupt(withdrawn);
      yield* harness.awaitEventOf(
        "runtime_request.updated",
        ({ runtimeRequest }) =>
          runtimeRequest.id === withdrawnRequest.id && runtimeRequest.status === "cancelled",
      );

      const stopped = yield* Effect.forkChild(ask(shell));
      const stoppedRequest = yield* nextRequest;
      yield* turn.interrupt();
      assert.equal((yield* Fiber.join(stopped)).kind, "rejected");
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.equal((yield* ask(shell)).kind, "rejected");
      const late = yield* Effect.exit(
        turn.respond({ requestId: stoppedRequest.id, decision: "accept" }),
      );
      assert.isTrue(Exit.isFailure(late));
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("asks the user the agent's questions and settles them when the turn stops", () =>
    Effect.gen(function* () {
      const finished = yield* Deferred.make<void>();
      let sent: CursorSendContext | undefined;
      const { harness, thread } = yield* openCursorHarness({
        onSend: (context) =>
          Effect.sync(() => {
            sent = context;
            const { agentId, runId } = context;
            return {
              agentId,
              runId,
              wait: Deferred.await(finished).pipe(
                Effect.as(cursorRunResult("cancelled", { id: runId })),
              ),
              cancel: Deferred.succeed(finished, undefined).pipe(Effect.asVoid),
            };
          }),
      });
      assert.isTrue(harness.capabilities.planning.supportsStructuredQuestions);
      const turn = yield* thread.startTurn("Go.");
      const ask = sent!.input.onQuestion!;
      const request: CursorQuestionRequest = {
        kind: "question",
        args: {
          questions: [
            {
              question: "Which database?",
              header: "Database",
              options: [
                { label: "SQLite", description: "One file" },
                { label: "Postgres", description: "A server" },
              ],
            },
            {
              question: "Which features?",
              options: [{ label: "Search" }, "Tags"],
              multiSelect: true,
            },
          ],
        },
      };
      const toolArgs = {
        providerIdentifier: "custom-user-tools",
        toolName: "ask_user_question",
        args: request.args,
      };

      assert.isTrue((yield* ask({ kind: "question", args: { questions: [] } })).isError);
      assert.lengthOf(harness.requests(), 0);

      yield* sent!.emitDelta(
        toolDelta("tool-call-started", "ask-1", { type: "mcp", args: toolArgs }),
      );
      const asked = yield* Effect.forkChild(ask(request));
      const pending = yield* turn.awaitRequest();
      assert.equal(pending.kind, "user_input");
      yield* turn.respond({
        requestId: pending.id,
        answers: { q1: "Postgres", q2: ["Search", "Tags"] },
      });
      assert.equal(
        (yield* Fiber.join(asked)).text,
        "The user answered:\n\nWhich database?\nPostgres\n\nWhich features?\nSearch, Tags",
      );
      yield* sent!.emitDelta(toolOk("ask-1", "mcp", toolArgs, { content: [], isError: false }));

      // The card is the only row for the call.
      const items = harness.turnItems(turn);
      assert.deepEqual(
        items.map((item) => item.type),
        ["user_input_request"],
      );
      const [card] = items;
      assert.deepEqual(card?.type === "user_input_request" ? card.questions[1] : undefined, {
        id: "q2",
        header: "Question 2",
        question: "Which features?",
        options: [
          { label: "Search", description: "Search" },
          { label: "Tags", description: "Tags" },
        ],
        multiSelect: true,
      });

      const stopped = yield* Effect.forkChild(ask(request));
      const stoppedRequest = yield* turn.awaitRequest(({ id }) => id !== pending.id);
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.equal(
        harness.requests().find(({ id }) => id === stoppedRequest.id)?.status,
        "cancelled",
      );
      // No made-up result for the SDK to replay on resume, and no new card.
      const late = yield* Effect.forkChild(ask(request), { startImmediately: true });
      assert.isUndefined(stopped.pollUnsafe());
      assert.isUndefined(late.pollUnsafe());
      assert.lengthOf(harness.requests(), 2);
      yield* Fiber.interruptAll([stopped, late]);
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it("injects thread-scoped MCP credentials without logging them", () => {
    const threadId = ThreadId.make("thread-cursor-mcp");
    const mcpSession = {
      environmentId: EnvironmentId.make("environment-cursor-mcp"),
      threadId,
      providerSessionId: "mcp-session-cursor",
      providerInstanceId: CURSOR_INSTANCE,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-cursor-mcp-token",
      browserToolsAvailable: true,
    };
    assert.deepEqual(cursorMcpServers(mcpSession), {
      "t3-code": {
        type: "http",
        url: "http://127.0.0.1:43123/mcp",
        headers: { Authorization: "Bearer secret-cursor-mcp-token" },
      },
    });
    const options = makeCursorAgentOptions({
      apiKey: "secret-cursor-api-key",
      modelSelection: { instanceId: CURSOR_INSTANCE, model: "composer-2.5" },
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/workspace" },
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

  it("keeps the agent from switching modes, whichever mode it opens in", () => {
    for (const interactionMode of ["default", "plan"] as const) {
      const options = makeCursorAgentOptions({
        modelSelection: { instanceId: CURSOR_INSTANCE, model: "composer-2.5" },
        runtimePolicy: { runtimeMode: "full-access", interactionMode, cwd: "/workspace" },
        threadId: ThreadId.make("cursor-mode-lock"),
        platform: "linux",
      });
      assert.include(options.disallowedTools ?? [], "switchMode");
    }
  });

  it("loads project settings only when runtime policy permits unrestricted execution", () => {
    const input = {
      modelSelection: { instanceId: CURSOR_INSTANCE, model: "composer-2.5" },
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
    for (const override of [
      {
        runtimeMode: "auto-accept-edits" as const,
        approvalPolicy: "never" as const,
        sandboxPolicy: { type: "dangerFullAccess" as const },
      },
      { runtimeMode: "full-access" as const, approvalPolicy: "on-request" as const },
      { runtimeMode: "full-access" as const, sandboxPolicy: { type: "readOnly" as const } },
    ]) {
      const options = makeCursorAgentOptions({
        ...input,
        runtimePolicy: { ...policy, ...override },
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
        // Cursor resolves the project root through symlinks, as git does.
        yield* fileSystem.makeDirectory(path.join(workspace, "packages", "app"), {
          recursive: true,
        });
        yield* fileSystem.symlink(workspace, path.join(scratch, "link"));
        const cwd = path.join(scratch, "link", "packages", "app");
        yield* spawnAndCollect("git", ChildProcess.make("git", ["init", workspace]));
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
        const projectDir = workspace.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
        const cursorData = path.join(scratch, "cursor-data");
        const disabledPath = path.join(cursorData, "projects", projectDir, "mcp-disabled.json");
        yield* fileSystem.makeDirectory(path.dirname(disabledPath), { recursive: true });
        yield* fileSystem.writeFileString(disabledPath, JSON.stringify(["off"]));

        const threadId = ThreadId.make("cursor-mcp-thread");
        const mcpSessions = yield* seedMcpSession(threadId, { browserToolsAvailable: false });
        const t3Servers = cursorMcpServers(yield* mcpSessions.read(threadId));
        let openedWith: CursorAgentSdk.CursorAgentSdkOpenInput["options"] | undefined;
        const sentWith: Array<Record<string, unknown> | undefined> = [];
        // The worker runs with the instance's environment, whatever the host's says.
        const withHomeEnv = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(HostProcess.HomeDirectory, path.join(scratch, "host")),
            Effect.provideService(HostProcess.Environment, {
              CURSOR_DATA_DIR: path.join(scratch, "host"),
            }),
          );

        const { thread } = yield* withHomeEnv(
          openCursorHarness({
            threadId,
            cwd,
            environment: {
              HOME: home,
              CURSOR_DATA_DIR: cursorData,
              DOCS_TOKEN: "docs-token",
              MCP_TYPE: "stdio",
            },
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
        );
        const sendTurn = (
          runtimeMode?: ProviderAdapter.ProviderAdapterRuntimePolicy["runtimeMode"],
        ) =>
          withHomeEnv(
            Effect.exit(
              thread.startTurn("Hello.", runtimeMode ? { runtimePolicy: { runtimeMode } } : {}),
            ),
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
        yield* sendTurn();
        assert.deepEqual(sentWith[0], { ...expectedServers, ...t3Servers });

        yield* fileSystem.writeFileString(disabledPath, JSON.stringify(["off", "repro"]));
        yield* sendTurn();
        const { repro: _disabled, ...stillEnabled } = expectedServers;
        assert.deepEqual(sentWith[1], { ...stillEnabled, ...t3Servers });

        yield* fileSystem.writeFileString(disabledPath, "[");
        yield* sendTurn();
        assert.deepEqual(sentWith[2], t3Servers);

        yield* fileSystem.writeFileString(disabledPath, "[]");
        for (const [index, runtimeMode] of (
          ["approval-required", "auto-accept-edits", "auto"] as const
        ).entries()) {
          yield* sendTurn(runtimeMode);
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
        assert.deepEqual(
          yield* withHomeEnv(
            cursorWorkspaceMcpServers(cwd, { MCP_TYPE: "stdio" }, { includeProject: true }),
          ),
          {},
        );
      }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect(
    "rewrites skills on live steers, confirms only those Cursor took and returns a decline at once",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const steered: Array<string> = [];
        let cancelled = 0;
        let outcome: "complete_delivered" | "revert_to_followup" = "complete_delivered";
        const finished = yield* Deferred.make<ReturnType<typeof cursorRunResult>>();

        const { workspace, harness, thread } = yield* openCursorHarness({
          agentId: "native-cursor-steer",
          onSend: ({ agentId }) =>
            Effect.succeed({
              agentId,
              runId: "native-cursor-steer-run",
              wait: Deferred.await(finished),
              cancel: Effect.sync(() => void (cancelled += 1)).pipe(
                Effect.andThen(
                  Deferred.succeed(
                    finished,
                    cursorRunResult("cancelled", { id: "native-cursor-steer-run" }),
                  ),
                ),
              ),
              steer: (text) =>
                Effect.sync(() => {
                  steered.push(text);
                  return outcome;
                }),
            }),
        });
        for (const [name, body] of [
          ["review", "# Review\nReview the code."],
          [
            "grill-me",
            "---\nname: grill-me\ndescription: Grill the plan.\ndisable-model-invocation: true\n---\nAsk one question at a time.",
          ],
        ] as const) {
          const dir = path.join(workspace, ".cursor", "skills", name);
          yield* fileSystem.makeDirectory(dir, { recursive: true });
          yield* fileSystem.writeFileString(path.join(dir, "SKILL.md"), body);
        }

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

        const turn = yield* thread.startTurn("Review the code.");
        const messageId = MessageId.make("cursor-taken-steer");
        yield* turn.steer("$review $acme-deploy $private Look at the tests instead.", {
          messageId,
        });
        assert.deepEqual(steered, ["/review /acme-deploy $private Look at the tests instead."]);
        assert.equal(cancelled, 0);

        const skillMessageId = MessageId.make("cursor-taken-skill-steer");
        yield* turn.steer("$grill-me My plan.", { messageId: skillMessageId });
        // Cursor hides `disable-model-invocation` skills from the model, so the SDK prompt carries them.
        assert.include(steered.at(-1), "Ask one question at a time.");

        outcome = "revert_to_followup";
        const declined = yield* Effect.exit(turn.steer("Stop and do this."));
        if (!Exit.isFailure(declined)) return yield* Effect.die("Expected a declined steer");
        assert.equal(steered.at(-1), "Stop and do this.");
        assert.equal(cancelled, 0);
        assert.instanceOf(
          Cause.squash(declined.cause),
          ProviderAdapter.ProviderAdapterSteerDeclinedError,
        );

        yield* turn.interrupt();
        assert.equal(cancelled, 1);
        yield* turn.awaitTerminal();
        // A declined steer stays unread, so the server still owes it to the agent.
        assert.isTrue(harness.session.reportsSteerAcceptance);
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((event) => [event.messageId, event.status]),
          [
            [messageId, "completed"],
            [skillMessageId, "completed"],
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("does not load a skill named only in handed-off history", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sent: Array<string> = [];
      const { workspace, thread } = yield* openCursorHarness({
        agentId: "native-cursor-handoff",
        onSend: ({ input, agentId, runId }) => {
          sent.push(typeof input.message === "string" ? input.message : input.message.text);
          return Effect.succeed({
            agentId,
            runId,
            wait: Effect.succeed(cursorRunResult("finished", { id: runId })),
            cancel: Effect.void,
          });
        },
      });
      for (const name of ["deploy", "review"]) {
        const dir = path.join(workspace, ".cursor", "skills", name);
        yield* fileSystem.makeDirectory(dir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(dir, "SKILL.md"),
          `---\nname: ${name}\ndisable-model-invocation: true\n---\nInstructions for ${name}.`,
        );
      }
      const userText = "**$review** this";
      const text = `Earlier conversation:\nUser: $deploy the release\n\nUser message:\n${userText}`;
      yield* thread.turn(text, { inlineContextLength: text.length - userText.length });
      assert.include(sent[0], "Instructions for review.");
      assert.notInclude(sent[0], "Instructions for deploy.");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("pursues a goal until Stop, a control or pending work ends the run", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("cursor-goal-thread");
      const mcpSessions = yield* seedMcpSession(threadId);
      let wakePending = false;
      yield* mcpSessions.set({
        ...(yield* mcpSessions.read(threadId))!,
        hasPendingWake: Effect.sync(() => wakePending),
      });
      const active: CursorNativeGoal = { id: "goal-1", objective: "Ship it", status: "active" };
      let native: CursorNativeGoal | null = null;
      // What the agent does to the goal in the next run, and whether that run stays open.
      let next: { creates?: CursorNativeGoal; open?: boolean; compacts?: boolean } = {};
      const sent: Array<string> = [];
      const continued: Array<boolean> = [];
      const rewound: Array<string | null> = [];

      const { harness, thread } = yield* openCursorHarness({
        threadId,
        agentId: "native-cursor-goal",
        readGoal: Effect.sync(() => native),
        clearGoal: Effect.sync(() => {
          const goal = native;
          native = null;
          return goal === null ? null : { goal, runId: "native-clear-run" };
        }),
        rewindAfterRun: (runId) =>
          Effect.sync(() => {
            rewound.push(runId);
            native = active;
            return true;
          }),
        onSend: Effect.fn("CursorGoal.onSend")(function* ({ input, emitDelta, agentId, runId }) {
          sent.push(typeof input.message === "string" ? input.message : input.message.text);
          const { creates, open, compacts } = next;
          next = {};
          const ended = yield* Deferred.make<"finished" | "cancelled">();
          yield* input.onGoal!(native, false);
          if (creates !== undefined) {
            native = creates;
            yield* input.onGoal!(native, false);
          }
          if (compacts) yield* emitDelta({ type: "summary-completed" });
          if (native?.status === "active") continued.push(yield* input.onGoal!(native, true));
          if (!open) yield* Deferred.succeed(ended, "finished");
          return {
            agentId,
            runId,
            wait: Deferred.await(ended).pipe(Effect.map((status) => cursorRunResult(status))),
            cancel: Deferred.succeed(ended, "cancelled"),
          };
        }),
      });
      const shown = () => {
        const goal = thread.currentProviderThread().goal;
        return goal == null ? null : `${goal.status}${goal.resumeOnWake ? " until wake" : ""}`;
      };
      const reply = (text: string) =>
        thread.turn(text).pipe(Effect.map(({ turn }) => harness.assistantText(turn)));
      const openTurn = Effect.fnUntraced(function* (text: string, runId: RunId) {
        next = { ...next, open: true };
        const seen = new Set(harness.eventsOf("provider_thread.updated"));
        const turn = yield* thread.startTurn(text, { runId });
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (event) => !seen.has(event) && event.providerThread.goal?.status === "active",
        );
        return turn;
      });

      assert.equal(yield* reply("/goal"), "No goal is set.");
      assert.equal(yield* reply("/goal clear"), "No goal is set.");
      assert.lengthOf(sent, 0);

      // Cursor saved none of these stopped runs. A steer of the same run carries the goal
      // request on; a later message does not, but resends what was lost with it.
      const stopEarly = Effect.fnUntraced(function* (text: string, runId?: RunId, steer = false) {
        next = { open: true };
        const turn = yield* thread.startTurn(text, runId === undefined ? {} : { runId });
        yield* turn.interrupt(steer ? {} : { requestRuntimeRestart: true });
        yield* turn.awaitTerminal();
      });
      const earlyRunId = RunId.make("cursor-goal-early-run");
      yield* stopEarly("/goal Drop this", earlyRunId, true);
      yield* stopEarly("Quickly.", earlyRunId);
      assert.include(sent[1], "Drop this");
      yield* thread.turn("Hello.");
      assert.notInclude(sent[2], "Drop this");
      assert.include(sent[2], "t3_background_wait");
      yield* stopEarly("Keep this.");
      yield* stopEarly("/goal Drop that");
      yield* thread.turn("Again.");
      assert.include(sent[5], "Keep this.");
      assert.notInclude(sent[5], "Drop that");

      next = { creates: active, compacts: true };
      const runId = RunId.make("cursor-goal-run");
      const first = yield* openTurn("/goal Ship it", runId);
      assert.include(sent[6], "CreateGoal");
      // A steer that restarts the run keeps the goal going.
      yield* first.interrupt();
      yield* first.awaitTerminal();
      // The compaction's snapshot kept the goal this run created.
      assert.deepEqual(
        harness
          .eventsOf("provider_thread.updated")
          .slice(-3)
          .map((event) => event.providerThread.goal?.status),
        ["active", "active", "paused"],
      );
      const restarted = yield* openTurn("Use the v2 API.", runId);
      yield* restarted.interrupt({ requestRuntimeRestart: true });
      yield* restarted.awaitTerminal();
      assert.equal(shown(), "paused");

      yield* thread.turn("What is 2 + 2?");
      assert.equal(shown(), "paused");
      assert.equal(yield* reply("/goal status"), "Goal paused: Ship it");
      const statusTurn = harness.providerTurns().at(-1)!;
      const beforeStatus = `native-cursor-run-${sent.length}`;

      wakePending = true;
      yield* thread.turn("/goal resume");
      assert.include(sent.at(-1), "Ship it");
      assert.equal(shown(), "paused until wake");
      wakePending = false;
      next = { creates: { ...active, status: "complete" } };
      yield* thread.turn("The delegated task finished.");
      assert.equal(shown(), "complete");
      assert.deepEqual(continued, [true, true, false, false]);

      // A new goal with the same objective starts its own clock.
      const startedAt = () => thread.currentProviderThread().goal?.startedAt;
      const firstStart = startedAt();
      yield* TestClock.adjust("1 minute");
      next = { creates: { ...active, id: "goal-2" } };
      yield* thread.turn("/goal Ship it");
      assert.notEqual(startedAt(), firstStart);

      // The load names the run that continues one a server restart cut off.
      const recovery = RunId.make("cursor-goal-recovery");
      const cut = thread.currentProviderThread();
      yield* harness.session.resumeThread({
        providerThread: { ...cut, goal: { ...cut.goal!, status: "active" } },
        restartContinuationRunId: recovery,
      });
      yield* thread.turn("Continue.", { runId: recovery });
      assert.isTrue(continued.at(-1));

      // A control turn that left no Cursor run rewinds onto the run before it.
      yield* thread.turn("/goal clear");
      assert.isNull(shown());
      assert.isNull(native);
      yield* thread.turn("/goal");
      const turns = harness.providerTurns();
      const rewindOnto = (turn: (typeof turns)[number]) =>
        thread.rollback({
          type: "provider_turn",
          checkpointId: CheckpointId.make("cursor-goal-checkpoint"),
          appRunOrdinal: turn.ordinal,
          providerTurn: turn,
        });
      assert.isNull(turns.at(-1)!.nativeTurnRef);
      yield* rewindOnto(turns.at(-1)!);
      yield* rewindOnto(statusTurn);
      assert.deepEqual(rewound, ["native-clear-run", beforeStatus]);
      assert.equal(shown(), "paused");

      wakePending = true;
      const { turn: held } = yield* thread.turn("/goal resume");
      assert.equal(shown(), "paused until wake");
      yield* held.interrupt({ requestRuntimeRestart: true });
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.sessionScoped === true,
      );
      assert.equal(shown(), "paused");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("reopens a fresh session when a cached worker session is no longer alive", () =>
    Effect.gen(function* () {
      let firstAlive = true;
      let secondAlive = true;
      const secondEnded = yield* Deferred.make<void>();
      let firstClosed = 0;
      const opens: Array<{ readonly operation: string; readonly agentId?: string }> = [];
      const sends: Array<number> = [];

      const { harness, thread } = yield* openCursorHarness({
        open: (input) => {
          const n = opens.length + 1;
          opens.push({
            operation: input.operation,
            ...(input.agentId ? { agentId: input.agentId } : {}),
          });
          return Effect.succeed({
            agentId: "native-cursor-reopen",
            isAlive: () => (n === 1 ? firstAlive : secondAlive),
            ...(n === 2 ? { ended: Deferred.await(secondEnded) } : {}),
            listMessages: Effect.succeed([]),
            close: Effect.sync(() => void (n === 1 && (firstClosed += 1))),
            send: () => {
              sends.push(n);
              return Effect.succeed({
                agentId: "native-cursor-reopen",
                runId: `run-${n}`,
                wait: Effect.succeed(
                  cursorRunResult("finished", {
                    id: `run-${n}`,
                    requestId: `req-${n}`,
                    result: "ok",
                  }),
                ),
                cancel: Effect.void,
              });
            },
          });
        },
      });
      assert.deepEqual(opens, [{ operation: "create" }]);

      // Simulate the first worker terminating after ensureThread.
      firstAlive = false;
      const { terminal } = yield* thread.turn("Continue on a fresh worker.");
      assert.equal(terminal.status, "completed");
      assert.equal(firstClosed, 1);
      assert.deepEqual(opens, [
        { operation: "create" },
        { operation: "resume", agentId: "native-cursor-reopen" },
      ]);
      assert.deepEqual(sends, [2]);

      // A worker that dies while the session is idle is reported before the next send.
      const seenSessions = new Set(harness.eventsOf("provider_session.updated"));
      secondAlive = false;
      yield* Deferred.succeed(secondEnded, undefined);
      const gone = yield* harness.awaitEventOf(
        "provider_session.updated",
        (e) => !seenSessions.has(e) && e.providerSession.startupPhase === "launch",
      );
      assert.equal(gone.providerSession.startupPhase, "launch");
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );

  it.effect("moves to changed workspace variables without ending background shells", () =>
    Effect.gen(function* () {
      const login = (token: string, account: string) => ({
        environment: { GH_TOKEN: Redacted.make(token, { label: `github.com/${account}` }) },
      });
      const opened: Array<string | undefined> = [];
      const wakes: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      let closed = 0;
      let startShell = false;
      let report: (event: CursorAgentSdk.CursorBackgroundShellEvent) => Effect.Effect<void> = () =>
        Effect.void;
      const shell = { id: "1", pid: 10, command: "sleep 60" };
      const runner = makeCursorRunner({
        agentId: "native-cursor-env",
        onSend: Effect.fn("CursorEnv.onSend")(function* ({ input, agentId, runId }) {
          report = input.onBackgroundShell!;
          if (startShell) {
            yield* report({ ...shell, type: "started", stop: () => {} });
            yield* report({ ...shell, id: "2", type: "started", stop: () => {} });
          }
          startShell = false;
          return {
            agentId,
            runId,
            wait: Effect.succeed(cursorRunResult("finished", { id: runId })),
            cancel: Effect.void,
          };
        }),
      });
      const { harness, thread } = yield* openCursorHarness({
        runtimePolicy: login("token-1", "work"),
        continuationRequests: {
          offer: (request) => Effect.sync(() => wakes.push(request)),
          take: Effect.never,
        },
        open: (input) =>
          runner.open(input).pipe(
            Effect.map((session) => {
              opened.push(
                ProviderAdapter.runtimePolicyEnvironment({ environment: input.env ?? {} }).GH_TOKEN,
              );
              return { ...session, close: Effect.sync(() => void (closed += 1)) };
            }),
          ),
      });

      yield* thread.turn("same token");
      assert.deepEqual(opened, ["token-1"]);
      yield* thread.turn("renewed", { runtimePolicy: login("token-2", "work") });
      // Reads outside a turn carry the session's opening policy and keep the live agent.
      yield* harness.session.resumeThread({ providerThread: thread.currentProviderThread() });
      assert.deepEqual(opened, ["token-1", "token-2"]);
      assert.equal(closed, 1);

      startShell = true;
      yield* thread.turn("start a shell", { runtimePolicy: login("token-2", "work") });
      yield* thread.turn("renewed again", { runtimePolicy: login("token-3", "work") });
      const endShell = (id: string, stopped: boolean) =>
        report({ ...shell, id, type: "ended", stopped, exitCode: 0, outputPath: undefined });
      const notification = {
        runtimePolicy: login("token-4", "home"),
        createdBy: "agent",
        creationSource: "server",
      } as const;
      // Nobody resends the wake for a finished shell, so it runs on the open agent.
      yield* endShell("2", false);
      yield* thread.turn(wakes[0]!.detail!, { ...notification, messageId: wakes[0]!.messageId! });
      // Other notifications, such as delegated results, wait for the new account.
      const refused = yield* Effect.flip(thread.startTurn("other account", notification));
      assert.equal(makeProviderFailure({ cause: refused }).code, "background_work_running");
      assert.deepEqual(opened, ["token-1", "token-2"]);
      assert.equal(closed, 1);

      yield* endShell("1", true);
      yield* thread.turn("other account", { runtimePolicy: login("token-4", "home") });
      assert.deepEqual(opened, ["token-1", "token-2", "token-4"]);
    }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
  );
});

const liveAgentOptions = (model: string, cwd: string, threadId: string, runtimeMode: RuntimeMode) =>
  makeCursorAgentOptions({
    apiKey: "synthetic-cursor-api-key",
    modelSelection: { instanceId: CURSOR_INSTANCE, model },
    runtimePolicy: { runtimeMode, interactionMode: "default", cwd },
    threadId: ThreadId.make(threadId),
    platform: "linux",
  });

const liveCursorEnv = Effect.fn("CursorTest.liveEnv")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix });
  const backend = yield* fakeCursorBackend;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      for (const [k, v] of Object.entries({
        HOME: home,
        USERPROFILE: home,
        CURSOR_CONFIG_DIR: path.join(home, ".cursor"),
      })) {
        vi.stubEnv(k, v);
      }
    }),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );
  return { fileSystem, path, home, backend };
});

// Runs one Cursor turn whose only tool is a Task streaming `taskUpdates`, then completes with `conversationSteps`.
const runCursorTaskTurn = Effect.fn("CursorTest.runTaskTurn")(function* (
  taskUpdates: ReadonlyArray<CursorTaskUpdate>,
  conversationSteps: ReadonlyArray<unknown>,
  afterTask: ReadonlyArray<InteractionUpdate> = [],
) {
  const args = {
    description: "Explore",
    prompt: "Read package.json.",
    subagentType: { kind: "unspecified" as const },
    agentId: "cursor-task-agent",
    mode: "unspecified" as const,
  };
  const { harness, thread } = yield* openCursorHarness({
    agentId: "native-cursor-task",
    onSend: Effect.fn("CursorTask.onSend")(function* ({ emitDelta, agentId }) {
      yield* emitDelta(
        toolDelta("tool-call-started", "task-call", { type: "task", args }, "model-call"),
      );
      for (const taskUpdate of taskUpdates) {
        yield* emitDelta({
          type: "tool-call-delta",
          modelCallId: "model-call",
          callId: "task-call",
          taskUpdate,
        });
      }
      yield* emitDelta(
        toolOk("task-call", "task", args, {
          conversationSteps: [...conversationSteps],
          isBackground: false,
          backgroundReason: "unspecified",
        }),
      );
      for (const update of afterTask) yield* emitDelta(update);
      return {
        agentId,
        runId: "native-cursor-run",
        wait: Effect.succeed(cursorRunResult("finished")),
        cancel: Effect.void,
      };
    }),
  });
  const { terminal } = yield* thread.turn("Spawn a subagent.");
  assert.equal(terminal.status, "completed");
  const childThreadId = harness.subagents().at(-1)?.childThreadId;
  assert.isDefined(childThreadId);
  return { events: harness.events(), childThreadId };
});

// Loopback stand-in for Cursor's backend: asks the SDK runtime for its RequestContext over RunSSE.
const fakeCursorBackend = Effect.gen(function* () {
  const requestContext = yield* Deferred.make<Buffer>();
  const requestContextExec = protoField(
    2,
    Buffer.concat([Buffer.from([0x08, 0x01]), protoField(15, Buffer.from("ctx")), protoField(10)]),
  );
  const models = ["composer-2"];
  const updates: Array<Buffer> = [];
  const frame = (message: Buffer) => {
    const framed = Buffer.alloc(5 + message.length);
    framed.writeUInt32BE(message.length, 1);
    message.copy(framed, 5);
    return framed;
  };
  const backend = {
    requestContext,
    models,
    updates,
    // When set, each agent request is answered with these server messages and ends.
    reply: undefined as (() => ReadonlyArray<Buffer>) | undefined,
    // Sees each AgentClientMessage and can answer on the run's stream.
    onClientMessage: undefined as
      | ((message: Buffer, reply: (message: Buffer) => void) => void)
      | undefined,
    teamPolicy: undefined as
      | { readonly blockAllMcp?: boolean; readonly allowOnly?: string }
      | undefined,
  };
  let runStream: NodeHttp.ServerResponse | undefined;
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
        case "/aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam":
          if (backend.teamPolicy === undefined) {
            response.statusCode = 404;
            response.end();
            return;
          }
          response.setHeader("content-type", "application/proto");
          // allowedMcpConfiguration (6): disableAll (1), or allowedMcpServers (2) by serverUrl (2).
          const { blockAllMcp, allowOnly } = backend.teamPolicy;
          response.end(
            protoField(
              6,
              blockAllMcp
                ? Buffer.from([0x08, 0x01])
                : allowOnly === undefined
                  ? undefined
                  : protoField(2, protoField(2, Buffer.from(allowOnly))),
            ),
          );
          return;
        case "/agent.v1.AgentService/RunSSE":
          response.writeHead(200, { "content-type": "application/connect+proto" });
          if (backend.reply !== undefined) {
            for (const message of backend.reply()) response.write(frame(message));
            const end = frame(Buffer.from("{}"));
            end.writeUInt8(2, 0);
            response.end(end);
            return;
          }
          runStream = response;
          response.write(frame(requestContextExec));
          for (const update of updates) response.write(frame(protoField(1, update)));
          return;
        case "/aiserver.v1.BidiService/BidiAppend": {
          const appended = protoGet(Buffer.concat(chunks), 1);
          const message = Buffer.from(appended?.toString() ?? "", "hex");
          backend.onClientMessage?.(message, (reply) => runStream?.write(frame(reply)));
          const success = protoPath(message, [2, 10, 1]);
          if (success !== undefined) {
            const context = protoGet(success, 1);
            Deferred.doneUnsafe(
              backend.requestContext,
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
  return backend;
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
    if (wireType === 0) readVarint();
    else if (wireType === 1) offset += 8;
    else if (wireType === 5) offset += 4;
    else {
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
