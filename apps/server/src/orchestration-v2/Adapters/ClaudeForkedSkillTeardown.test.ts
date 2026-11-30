import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
const settings = Schema.decodeSync(ClaudeSettings)({});

it.effect.each(["Stop times out", "another query opens"] as const)(
  "keeps fork reports written during the final transcript drain when %s",
  (transition) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fs.makeTempDirectoryScoped();
      const sessionId = "native-fork-teardown";
      const taskId = "fork-teardown";
      const transcript = path.join(
        configDir,
        "projects",
        "-workspace",
        sessionId,
        "subagents",
        `agent-${taskId}.jsonl`,
      );
      yield* fs.makeDirectory(path.dirname(transcript), { recursive: true });

      const frames = yield* Queue.unbounded<SDKMessage, Cause.Done>();
      const replacementFrames = yield* Queue.unbounded<SDKMessage, Cause.Done>();
      const replacementOpened = yield* Deferred.make<void>();
      let opens = 0;
      const closeRequested = yield* Deferred.make<void>();
      const unused = () => Effect.die("unexpected Claude SDK request");
      const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
        settings,
        environment: { CLAUDE_CONFIG_DIR: configDir },
        attachmentsDir: configDir,
        fileSystem: fs,
        path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.succeed(sessionId),
          open: () =>
            Effect.gen(function* () {
              const replacing = opens++ > 0;
              if (replacing) yield* Deferred.succeed(replacementOpened, undefined);
              return {
                messages: Stream.fromQueue(replacing ? replacementFrames : frames),
                offer: () => Effect.void,
                setModel: unused,
                applyFlagSettings: unused,
                setPermissionMode: unused,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: unused,
                callMcpTool: unused,
                mcpAuthenticate: unused,
                mcpSubmitOAuthCallbackUrl: unused,
                reconnectMcpServer: unused,
                listPermissionRules: Effect.succeed([]),
                stopTask: unused,
                interrupt: Effect.void,
                close: Deferred.succeed(closeRequested, undefined).pipe(Effect.asVoid),
              };
            }),
          forkSession: unused,
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const threadId = ThreadId.make("thread-fork-teardown");
      const modelSelection = { instanceId: adapter.instanceId, model: "claude-sonnet-4-6" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("session-fork-teardown"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const firstTurn = {
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-fork-teardown"),
          title: "Fork teardown",
          providerInstanceId: modelSelection.instanceId,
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
        threadId,
        providerThread,
        modelSelection,
        runtimePolicy,
        runId: RunId.make("run-fork-teardown"),
        rootNodeId: NodeId.make("node-fork-teardown"),
        attemptId: RunAttemptId.make("attempt-fork-teardown"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("prompt-fork-teardown"),
          text: "/fork-probe",
          attachments: [],
        },
      } satisfies ProviderAdapter.ProviderAdapterV2TurnInput;
      yield* runtime.startTurn(firstTurn);
      const started = {
        type: "system",
        subtype: "task_started",
        task_id: taskId,
        description: "/fork-probe",
        task_type: "local_agent",
        uuid: "00000000-0000-4000-8000-000000000001",
        session_id: sessionId,
      } satisfies SDKMessage;
      yield* Queue.offer(frames, started);
      yield* Queue.offer(frames, {
        ...started,
        task_id: "second-fork",
        description: "/second",
        uuid: "00000000-0000-4000-8000-000000000006",
      });
      yield* Queue.offer(frames, {
        type: "result",
        subtype: "success",
        result: "Working.",
        duration_ms: 10,
        duration_api_ms: 10,
        is_error: false,
        num_turns: 1,
        total_cost_usd: 0,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
          inference_geo: "",
          iterations: [],
          server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
          service_tier: "standard",
          speed: "standard",
        },
        modelUsage: {},
        permission_denials: [],
        terminal_reason: "completed",
        stop_reason: "end_turn",
        uuid: "00000000-0000-4000-8000-000000000002",
        session_id: sessionId,
      } satisfies SDKMessage);
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert(terminal._tag === "Some");
      const stop = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: terminal.value.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(closeRequested);
      if (transition === "Stop times out") yield* TestClock.adjust("9750 millis");

      const transcriptLine = (text: string, final: boolean) =>
        JSON.stringify({
          type: "assistant",
          parent_tool_use_id: "forked-command-fork-probe",
          message: {
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            id: final ? "final-reply" : "partial-reply",
            stop_reason: final ? "end_turn" : "tool_use",
            content: [{ type: "text", text }],
          },
          uuid: final
            ? "00000000-0000-4000-8000-000000000005"
            : "00000000-0000-4000-8000-000000000004",
          session_id: sessionId,
        });
      const partial = transcriptLine("Working on the report.", false);
      yield* fs.writeFileString(transcript, `${partial}\n`);
      const notification = {
        type: "system",
        subtype: "task_notification",
        task_id: taskId,
        status: "completed",
        summary: "/fork-probe",
        output_file: "",
        uuid: "00000000-0000-4000-8000-000000000003",
        session_id: sessionId,
      } satisfies SDKMessage;
      yield* Queue.offer(frames, notification);
      yield* Queue.offer(frames, {
        ...notification,
        task_id: "second-fork",
        summary: "/second",
        uuid: "00000000-0000-4000-8000-000000000007",
      });
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "message.updated" && event.message.text === "Working on the report.",
        ),
        Stream.runHead,
      );
      const replacement = runtime.startTurn({
        ...firstTurn,
        resume: true,
        runId: RunId.make("run-replacement"),
        rootNodeId: NodeId.make("node-replacement"),
        attemptId: RunAttemptId.make("attempt-replacement"),
        providerTurnOrdinal: 2,
        message: { ...firstTurn.message, messageId: MessageId.make("prompt-replacement") },
      });
      const start =
        transition === "another query opens" ? yield* Effect.forkScoped(replacement) : undefined;
      if (start !== undefined) {
        yield* Deferred.await(replacementOpened);
      }
      yield* TestClock.adjust("250 millis");
      const timeoutReplacement =
        transition === "Stop times out" ? yield* Effect.forkScoped(replacement) : undefined;
      if (timeoutReplacement !== undefined) {
        yield* Fiber.join(timeoutReplacement);
        yield* Queue.offer(replacementFrames, {
          ...started,
          task_id: "replacement-fork",
          uuid: "00000000-0000-4000-8000-000000000008",
        });
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === "replacement-fork" &&
              event.subagent.status === "running",
          ),
          Stream.runHead,
        );
      }
      const report = "The complete fork report.";
      yield* fs.writeFileString(transcript, `${partial}\n${transcriptLine(report, true)}\n`);
      yield* TestClock.adjust("500 millis");
      if (start !== undefined) {
        yield* Fiber.join(start);
        yield* Queue.end(frames);
      }
      yield* Fiber.join(stop);
      const outcomes = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "subagent.updated"),
        Stream.map((event) => event.subagent),
        Stream.filter((task) => task.status !== "running"),
        Stream.take(2),
        Stream.runCollect,
      );
      assert.sameDeepMembers(
        outcomes.map((task) => [task.nativeTaskRef?.nativeId, task.status]),
        [
          [taskId, "completed"],
          ["second-fork", "completed"],
        ],
      );
      assert.equal(
        outcomes.find((task) => task.nativeTaskRef?.nativeId === taskId)?.result,
        report,
      );
      if (timeoutReplacement !== undefined) {
        yield* Queue.offer(replacementFrames, { ...notification, task_id: "replacement-fork" });
        yield* Queue.end(replacementFrames);
        const live = yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "subagent.updated"),
          Stream.filter((event) => event.subagent.nativeTaskRef?.nativeId === "replacement-fork"),
          Stream.runHead,
        );
        assert(live._tag === "Some");
        assert.equal(live.value.subagent.status, "completed");
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
);
