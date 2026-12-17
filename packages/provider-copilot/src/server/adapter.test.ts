import type { Model, PermissionRequest, SessionEvent } from "@microsoft/copilot-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  type RuntimeRequestId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { GitHubCopilotSettings } from "../settings.ts";
import { makeGitHubCopilotAdapterV2 } from "./adapter.ts";
import type { CopilotSdkClient, CopilotSdkSession } from "./copilotSdkClient.ts";
import { makeCopilotSdkRuntime } from "./copilotSdkRuntime.ts";

const SETTINGS = Schema.decodeSync(GitHubCopilotSettings)({});
const INSTANCE_ID = ProviderInstanceId.make("copilot-instance-1");
const MODEL_SELECTION: ModelSelection = {
  instanceId: INSTANCE_ID,
  model: "model-a",
};
const RUNTIME_POLICY: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
  cwd: "/repo",
  interactionMode: "default",
  runtimeMode: "auto",
};

const event = (type: string, data: unknown = {}, agentId?: string) =>
  ({ type, data, ...(agentId === undefined ? {} : { agentId }) }) as unknown as SessionEvent;

const makeTestLayer = () => {
  const hostLayer = Layer.effect(
    ProviderHost.ProviderHost,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-copilot-adapter-test-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const attachmentsDir = path.join(stateDir, "attachments");
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true }).pipe(Effect.orDie);
      return ProviderHost.ProviderHost.of({
        compatibility: noCompatibilityPolicy,
        paths: {
          cwd: "/repo",
          baseDir,
          stateDir,
          providerStatusCacheDir: path.join(baseDir, "caches"),
          attachmentsDir,
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(true),
        resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
        credentials: () =>
          Effect.succeed({
            binding: { owner: "t3" as const, key: "test" },
            get: Effect.succeedNone,
            set: () => Effect.void,
            remove: Effect.void,
          }),
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  return Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
    McpProviderSessions.layer,
    hostLayer,
  );
};

const AFTER_RESTART = "still there?";

function makeFakeSdkClient() {
  const calls: Array<string> = [];
  const firstSend = Deferred.makeUnsafe<void>();
  const sendAfterRestart = Deferred.makeUnsafe<void>();
  const steerInterrupted = Deferred.makeUnsafe<void>();
  let listener: (next: SessionEvent) => void = () => undefined;
  let sessionConfig: Parameters<CopilotSdkClient["createSession"]>[0] | undefined;
  let connected = true;
  let todos: Awaited<ReturnType<CopilotSdkSession["todos"]>> = [];
  let compaction = async () => ({ success: true });
  let abortCompaction = () => undefined;
  let commandsGate: { entered: () => void; released: Promise<void> } | undefined;
  const session: CopilotSdkSession = {
    sessionId: "copilot-session-1",
    on: (handler) => {
      listener = handler;
      return () => undefined;
    },
    send: async ({ prompt }) => {
      calls.push(`send:${prompt}`);
      Deferred.doneUnsafe(prompt.includes(AFTER_RESTART) ? sendAfterRestart : firstSend, Exit.void);
      return `msg:${prompt}`;
    },
    abort: async () => {
      calls.push("abort");
    },
    interruptMainTurn: async (flushQueued) => {
      calls.push(`interrupt:${flushQueued}`);
      Deferred.doneUnsafe(steerInterrupted, Exit.void);
    },
    currentModel: async () => ({ modelId: "model-a" }),
    currentMode: async () => "interactive",
    switchModel: async ({ modelId }) => {
      calls.push(`model:${modelId}`);
      return { modelId };
    },
    setReasoningEffort: async () => undefined,
    setAutoTier: async () => undefined,
    setMode: async () => undefined,
    permissionMode: async () => sessionConfig?.permissions?.mode ?? "manual",
    setPermissionMode: async (mode) => ({ mode, success: true }),
    history: async () => [{ ...event("session.start"), id: "start" }],
    disconnect: async () => undefined,
    truncate: async (eventId) => {
      calls.push(`truncate:${eventId}`);
    },
    compact: () => {
      calls.push("compact");
      return compaction();
    },
    abortCompaction: async () => abortCompaction(),
    reloadSkills: async () => ({ errors: [], warnings: [] }),
    commands: async () => {
      commandsGate?.entered();
      await commandsGate?.released;
      return [{ name: "grilling", kind: "skill", description: "" }];
    },
    resetSessionApprovals: async () => {
      calls.push("reset-approvals");
      return { success: true };
    },
    sandboxState: async () => ({ enabled: false, sessionChoice: false }),
    applySandbox: async ({ enabled }) => ({ enabled, sessionChoice: false }),
    schedules: async () => [{ id: 3, prompt: "say hi", nextRunAt: "2026-01-01T00:00:00Z" }],
    stopSchedule: async (id) => {
      calls.push(`stop-schedule:${id}`);
      return id === 3;
    },
    invokeCommand: async (name, input) => {
      calls.push(`invoke:${name}:${input ?? ""}`);
      return { kind: "agent-prompt", prompt: "skill prompt", displayPrompt: `/${name}` };
    },
    mcpServerStatus: async () => undefined,
    signInToMcpServer: async () => undefined,
    todos: async () => todos,
    mcpAppTools: async (server) => [{ name: `${server}:weather`, inputSchema: { type: "object" } }],
    callMcpAppTool: async ({ server, tool, arguments: toolArguments }) => ({
      content: [{ type: "text", text: `${server}:${tool}:${JSON.stringify(toolArguments)}` }],
    }),
    readMcpAppResource: async (server, uri) => ({
      contents: [{ uri, text: `resource:${server}` }],
    }),
    cancelTask: async (toolCallId) => {
      calls.push(`cancel:${toolCallId}`);
      return true;
    },
  };

  const client: CopilotSdkClient = {
    start: async () => {
      connected = true;
    },
    connected: () => connected,
    ping: async () => undefined,
    authStatus: async () => ({ isAuthenticated: true }),
    getQuota: async () => ({ quotaSnapshots: {} }),
    serverCommands: async () => [],
    discoverSkills: async () => [],
    savedSandbox: async () => undefined,
    listModels: async () => ({ models: [{ id: "model-a", name: "Model A" } as Model] }),
    createSession: async (config) => {
      sessionConfig = config;
      return session;
    },
    resumeSession: async (sessionId) => {
      calls.push(`resume:${sessionId}`);
      return session;
    },
    fork: async () => "copilot-session-2",
    sessionHistory: async () => [],
    generateText: async () => "",
    stop: async () => undefined,
    forceStop: async () => undefined,
  };

  return {
    calls,
    client,
    firstSend,
    sendAfterRestart,
    steerInterrupted,
    disconnect: () => {
      connected = false;
    },
    setTodos: (next: typeof todos) => {
      todos = next;
    },
    holdCommands: () => {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      commandsGate = { entered: entered.resolve, released: released.promise };
      return { entered: entered.promise, release: released.resolve };
    },
    refuseCompaction: () => {
      compaction = async () => {
        throw new Error("Request session.history.compact failed with message: Nothing to compact.");
      };
    },
    holdCompaction: () => {
      const entered = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<never>();
      compaction = () => {
        entered.resolve();
        return aborted.promise;
      };
      abortCompaction = () => {
        aborted.reject(
          new Error("Request session.history.compact failed with message: Compaction Cancelled"),
        );
        return undefined;
      };
      return entered.promise;
    },
    emit: (next: SessionEvent) => listener(next),
    sessionConfig: () => sessionConfig!,
  };
}

function makeTurnInput(
  threadId: ThreadId,
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]
  >[0]["providerThread"],
  runId: RunId,
  ordinal: number,
  text: string,
): ProviderAdapter.ProviderAdapterV2TurnInput {
  const now = DateTime.nowUnsafe();
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "Test thread",
      providerInstanceId: INSTANCE_ID,
      modelSelection: MODEL_SELECTION,
      runtimeMode: "auto",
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
    threadId,
    runId,
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt-${ordinal}`),
    rootNodeId: NodeId.make(`node-${ordinal}`),
    providerThread,
    message: {
      messageId: MessageId.make(`msg-${ordinal}`),
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: MODEL_SELECTION,
    runtimePolicy: RUNTIME_POLICY,
  };
}

it.layer(makeTestLayer(), { excludeTestServices: true })(
  "GitHub Copilot adapter v2 integration",
  (it) => {
    it.effect(
      "wires steering, approval feedback, compaction, MCP apps, and task cancellation through makeAcpAdapterV2",
      () =>
        Effect.gen(function* () {
          const fake = makeFakeSdkClient();
          let runtimes = 0;
          const adapter = yield* makeGitHubCopilotAdapterV2({
            instanceId: INSTANCE_ID,
            settings: SETTINGS,
            environment: {},
            fileSystem: yield* FileSystem.FileSystem,
            path: yield* Path.Path,
            selfInvocation: yield* resolveSelfInvocation(),
            makeRuntime: (runtimeInput) => {
              runtimes += 1;
              return makeCopilotSdkRuntime({
                ...runtimeInput,
                client: fake.client,
              });
            },
          });

          const threadId = ThreadId.make("thread-1");
          const providerSessionId = ProviderSessionId.make("provider-session-1");
          const session = yield* adapter.openSession({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });

          const received = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          const drain = yield* Stream.runForEach(session.events, (ev) =>
            Queue.offer(received, ev).pipe(Effect.asVoid),
          ).pipe(Effect.forkScoped);

          const providerThread = yield* session.ensureThread({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          });

          // Verify system instructions include pull request linking and were carried natively.
          assert.include(
            fake.sessionConfig().systemMessage?.content ?? "",
            "<pull_request_linking>",
          );

          const runId = RunId.make("run-1");
          const turn = makeTurnInput(threadId, providerThread, runId, 1, "$grilling build it");
          yield* session.startTurn(turn);

          let providerTurnId: ProviderTurnId | undefined;
          while (providerTurnId === undefined) {
            const next = yield* Queue.take(received);
            if (next.type === "provider_turn.updated") {
              assert.strictEqual(next.providerTurn.runAttemptId, turn.attemptId);
              providerTurnId = next.providerTurn.id;
            }
          }

          // Wait until the initial prompt has been dispatched to the fake SDK session.
          yield* Deferred.await(fake.firstSend);
          // The session listed `grilling` as a skill, so the picked skill ran as its command.
          assert.include(fake.calls, "invoke:grilling:build it");
          fake.emit(event("user.message", { messageId: "msg:skill prompt", delivery: "idle" }));
          fake.emit(event("assistant.turn_start"));

          assert.strictEqual(fake.sessionConfig().permissions?.mode, "assisted");
          const permission = fake.sessionConfig().permissions!.onRequest!;
          fake.emit(
            event("tool.execution_start", { toolCallId: "edit-1", toolName: "apply_patch" }),
          );
          const approved = yield* Effect.promise(async () =>
            permission(
              { kind: "write", toolCallId: "edit-1", fileName: "/repo/a.txt" } as PermissionRequest,
              {
                sessionId: "copilot-session-1",
                assistedApprovalAssessment: { status: "completed", recommendation: "approve" },
              },
            ),
          );
          assert.deepEqual(approved, { kind: "approve-once" });
          fake.emit(
            event("tool.execution_complete", {
              toolCallId: "edit-1",
              success: true,
              fileEdits: [{ path: "/repo/a.txt", kind: "create" }],
            }),
          );
          while (true) {
            const next = yield* Queue.take(received);
            if (next.type !== "turn_item.updated" || next.turnItem.status !== "completed") continue;
            assert.strictEqual(next.turnItem.runId, runId);
            assert.strictEqual(next.turnItem.type, "file_change");
            break;
          }

          for (const [id, assessment, managed] of [
            ["missing", undefined, false],
            ["review", { status: "completed", recommendation: "requireApproval" }, false],
            ["failed", { status: "failed", reason: "timeout" }, false],
            ["managed", { status: "completed", recommendation: "approve" }, true],
          ] as const) {
            const response = Promise.resolve(
              permission(
                {
                  kind: "shell",
                  toolCallId: id,
                  intention: "Run shell",
                  fullCommandText: `rm ${id}`,
                  managedApprovalRequired: managed,
                } as PermissionRequest,
                {
                  sessionId: "copilot-session-1",
                  ...(assessment && { assistedApprovalAssessment: assessment }),
                },
              ),
            );
            let requestId: RuntimeRequestId | undefined;
            let card: unknown;
            while (requestId === undefined || card === undefined) {
              const next = yield* Queue.take(received);
              if (
                next.type === "turn_item.updated" &&
                next.turnItem.type === "approval_request" &&
                next.turnItem.status === "waiting"
              ) {
                card = [
                  next.turnItem.prompt,
                  next.turnItem.options?.map(({ decision }) => decision),
                ];
              }
              if (
                next.type === "runtime_request.updated" &&
                next.runtimeRequest.status === "pending"
              ) {
                assert.strictEqual(next.runtimeRequest.providerTurnId, providerTurnId);
                requestId = next.runtimeRequest.id;
              }
            }
            assert.deepEqual(card, [`rm ${id}`, ["cancel", "decline", "accept"]]);
            yield* session.respondToRuntimeRequest({
              requestId,
              decision: "decline",
              feedback: "use pnpm instead",
            });
            assert.deepEqual(yield* Effect.promise(() => response), {
              kind: "reject",
              feedback: "use pnpm instead",
            });
          }

          // Copilot ignores a skill sent mid-turn, so the orchestrator has to queue it.
          // The skills it listed before still count while it lists them again.
          const listed = fake.holdCommands();
          fake.emit(event("commands.changed"));
          yield* Effect.promise(() => listed.entered);
          const declined = yield* session
            .steerTurn({
              threadId,
              runId,
              providerThread,
              providerTurnId,
              message: {
                messageId: MessageId.make("msg-steer-skill"),
                text: "$grilling again",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            })
            .pipe(Effect.flip);
          listed.release();
          assert.strictEqual(declined._tag, "ProviderAdapterSteerDeclinedError");
          assert.notInclude(fake.calls.join(), "grilling again");

          // Exercise active steering through typed CopilotSdkControls and confirm delivery.
          const steerFiber = yield* session
            .steerTurn({
              threadId,
              runId,
              providerThread,
              providerTurnId,
              message: {
                messageId: MessageId.make("msg-2"),
                text: "pivot now",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(fake.steerInterrupted);
          assert.include(fake.calls, "send:pivot now");
          fake.emit({
            type: "user.message",
            id: "evt-steer-1",
            data: { content: "pivot now", messageId: "msg:pivot now" },
          } as unknown as SessionEvent);
          yield* Fiber.join(steerFiber);

          // Exercise typed MCP App controls (no unsafe casts).
          const tools = yield* session.mcpApps!.listTools({ providerThread, server: "weather" });
          assert.deepEqual(tools, [{ name: "weather:weather", inputSchema: { type: "object" } }]);
          const callResult = yield* session.mcpApps!.callTool({
            providerThread,
            server: "weather",
            tool: "forecast",
            arguments: { city: "Berlin" },
          });
          assert.deepEqual(callResult, {
            content: [{ type: "text", text: 'weather:forecast:{"city":"Berlin"}' }],
          });
          const resource = yield* session.mcpApps!.readResource({
            providerThread,
            server: "weather",
            uri: "ui://weather/card",
          });
          assert.deepEqual(resource, {
            contents: [{ uri: "ui://weather/card", text: "resource:weather" }],
          });

          // Exercise subagent/task cancellation through typed CopilotSdkControls.
          yield* session.stopSubagent!({
            providerThread,
            nativeTaskId: "task-1",
          });
          assert.include(fake.calls, "cancel:task-1");

          // Output goes to open rows as it comes; a command killed without a result keeps it.
          const command = { toolCallId: "cmd-1" };
          fake.emit(
            event("tool.execution_start", {
              ...command,
              toolName: "bash",
              arguments: { command: "make" },
            }),
          );
          fake.emit(event("tool.shell_output", { ...command, text: "one\n" }));
          fake.emit(event("tool.shell_output", { ...command, text: "two" }));
          fake.emit(event("tool.execution_complete", { ...command, success: false }));

          // Finish the turn cleanly and verify terminal completion arrives.
          fake.emit(event("assistant.message_delta", { deltaContent: "done" }));
          fake.emit(event("assistant.idle"));
          fake.emit(event("session.idle"));
          let terminalStatus: string | undefined;
          const liveOutput: Array<string> = [];
          const storedOutput: Array<string | undefined> = [];
          while (terminalStatus === undefined) {
            const next = yield* Queue.take(received);
            if (next.type === "command_output.delta") liveOutput.push(next.chunk);
            if (next.type === "turn_item.updated" && next.turnItem.type === "command_execution") {
              storedOutput.push(next.turnItem.output);
            }
            if (next.type === "turn.terminal") {
              terminalStatus = next.status;
            }
          }
          assert.strictEqual(terminalStatus, "completed");
          assert.deepEqual(liveOutput, ["one\n", "two"]);
          assert.deepEqual(storedOutput, [undefined, "one\ntwo"]);

          // Exercise compaction through typed CopilotSdkControls.
          const compact = Effect.fnUntraced(function* (ordinal: number, stopAfter?: Promise<void>) {
            yield* session.compactThread!(
              makeTurnInput(
                threadId,
                providerThread,
                RunId.make(`run-${ordinal}`),
                ordinal,
                "/compact",
              ),
            );
            let compacted = false;
            let rewindsTo: string | undefined;
            while (true) {
              const next = yield* Queue.take(received);
              if (next.type === "provider_turn.updated") {
                rewindsTo = next.providerTurn.nativeTurnRef?.strength;
              }
              if (next.type === "turn_item.updated" && next.turnItem.type === "compaction") {
                compacted = true;
              }
              if (
                stopAfter !== undefined &&
                next.type === "provider_turn.updated" &&
                next.providerTurn.status === "running"
              ) {
                yield* Effect.promise(() => stopAfter);
                yield* session.interruptTurn({
                  providerThread,
                  providerTurnId: next.providerTurn.id,
                });
              }
              if (next.type === "turn.terminal") {
                // Without this, rewinding to the turn would replace the session.
                assert.strictEqual(rewindsTo, "strong");
                return { status: next.status, compacted };
              }
            }
          });
          assert.deepEqual(yield* compact(2), { status: "completed", compacted: true });
          fake.refuseCompaction();
          assert.deepEqual(yield* compact(3), { status: "completed", compacted: false });
          assert.deepEqual(yield* compact(4, fake.holdCompaction()), {
            status: "interrupted",
            compacted: false,
          });
          assert.include(fake.calls, "compact");

          // Copilot can settle a card itself, and can start a reply over.
          yield* session.startTurn(
            makeTurnInput(threadId, providerThread, RunId.make("run-5"), 5, "both"),
          );
          while (true) {
            const next = yield* Queue.take(received);
            if (next.type === "provider_turn.updated" && next.providerTurn.status === "running") {
              break;
            }
          }
          const ask = (toolCallId: string) =>
            Promise.resolve(
              permission(
                { kind: "shell", toolCallId, fullCommandText: toolCallId } as PermissionRequest,
                { sessionId: "copilot-session-1", requestId: `request-${toolCallId}` },
              ),
            );
          const aborts = () => fake.calls.filter((call) => call === "abort").length;
          const abortsBefore = aborts();
          const kept = ask("kept");
          const settled = ask("settled");
          const open = new Map<string, RuntimeRequestId>();
          while (open.size < 2) {
            const next = yield* Queue.take(received);
            if (next.type === "turn_item.updated" && next.turnItem.type === "approval_request") {
              open.set(next.turnItem.prompt ?? "", next.turnItem.requestId);
            }
          }
          fake.emit(event("permission.completed", { requestId: "request-settled" }));
          assert.deepEqual(yield* Effect.promise(() => settled), { kind: "no-result" });
          while (true) {
            const next = yield* Queue.take(received);
            if (next.type !== "runtime_request.updated") continue;
            assert.strictEqual(next.runtimeRequest.id, open.get("settled"));
            assert.strictEqual(next.runtimeRequest.status, "cancelled");
            break;
          }
          yield* session
            .respondToRuntimeRequest({ requestId: open.get("settled")!, decision: "decline" })
            .pipe(Effect.flip);
          yield* session.respondToRuntimeRequest({
            requestId: open.get("kept")!,
            decision: "accept",
          });
          assert.deepEqual(yield* Effect.promise(() => kept), { kind: "approve-once" });
          assert.strictEqual(aborts(), abortsBefore);

          fake.emit(event("assistant.message_delta", { messageId: "a", deltaContent: "Wrong" }));
          fake.emit(event("assistant.turn_retry", { reason: "streaming_error" }));
          fake.setTodos([{ id: "t", title: "Read files", status: "in_progress" }]);
          fake.emit(event("session.todos_changed"));
          fake.emit(event("assistant.message_delta", { messageId: "b", deltaContent: "Right." }));
          fake.emit(event("assistant.message", { messageId: "b", content: "Right." }));
          fake.emit(
            event("session.mcp_servers_loaded", {
              servers: [{ name: "tracker", status: "needs-auth" }],
            }),
          );
          const sent = fake.calls.findLast((call) => call.startsWith("send:"))!;
          fake.emit(event("user.message", { messageId: sent.replace("send:", "msg:") }));
          fake.emit(event("session.idle"));
          const replies = new Map<string, ReadonlyArray<string>>();
          const tasks: Array<unknown> = [];
          const signIns: Array<unknown> = [];
          while (true) {
            const next = yield* Queue.take(received);
            if (next.type === "turn.terminal") break;
            if (next.type === "plan.updated" && next.plan.kind === "todo_list") {
              tasks.push(next.plan.steps.map(({ text, status }) => [text, status]));
            }
            if (next.type !== "turn_item.updated") continue;
            if (next.turnItem.type === "assistant_message") {
              replies.set(next.turnItem.id, [next.turnItem.text, next.turnItem.status]);
            }
            if (next.turnItem.type === "system_notice") signIns.push(next.turnItem.mcpSignIn);
          }
          assert.deepEqual(
            [...replies.values()],
            [
              ["", "cancelled"],
              ["Right.", "completed"],
            ],
          );
          assert.deepEqual(tasks, [[["Read files", "running"]]]);
          assert.deepEqual(signIns, [{ server: "tracker" }]);

          // Cancel on one approval ends the turn at once, with its other cards and later messages.
          const cancelled = makeTurnInput(threadId, providerThread, RunId.make("run-6"), 6, "go");
          yield* session.startTurn(cancelled);
          const answers: Array<Promise<unknown>> = [];
          const cards = new Map<RuntimeRequestId, string>();
          let cancelledTurnId: ProviderTurnId | undefined;
          let outcome: string | undefined;
          while (outcome === undefined) {
            const next = yield* Queue.take(received);
            if (
              next.type === "provider_turn.updated" &&
              next.providerTurn.status === "running" &&
              cancelledTurnId === undefined
            ) {
              cancelledTurnId = next.providerTurn.id;
              for (const toolCallId of ["first", "second"]) {
                answers.push(
                  Promise.resolve(
                    permission(
                      {
                        kind: "shell",
                        toolCallId,
                        fullCommandText: toolCallId,
                      } as PermissionRequest,
                      { sessionId: "copilot-session-1" },
                    ),
                  ),
                );
              }
            }
            if (next.type === "runtime_request.updated") {
              cards.set(next.runtimeRequest.id, next.runtimeRequest.status);
              if (cards.size === 2 && next.runtimeRequest.status === "pending") {
                yield* session.respondToRuntimeRequest({
                  requestId: next.runtimeRequest.id,
                  decision: "cancel",
                });
                for (const answer of answers) yield* Effect.promise(() => answer);
                const late = yield* session
                  .steerTurn({
                    threadId,
                    runId: cancelled.runId,
                    providerThread,
                    providerTurnId: cancelledTurnId!,
                    message: cancelled.message,
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(late._tag, "ProviderAdapterSteerDeclinedError");
                // With only background agents left, this is the last event Copilot sends.
                fake.emit(event("assistant.idle", { aborted: true }));
              }
            }
            if (next.type === "turn.terminal") {
              outcome = next.status === "interrupted" ? next.reason : next.status;
            }
          }
          assert.strictEqual(outcome, "Stopped by user");
          assert.strictEqual([...cards.values()][0], "cancelled");

          // Copilot exiting between turns costs the next message nothing: a new process takes it.
          fake.disconnect();
          yield* session.startTurn(
            makeTurnInput(threadId, providerThread, RunId.make("run-7"), 7, AFTER_RESTART),
          );
          assert.strictEqual(runtimes, 2);
          yield* Deferred.await(fake.sendAfterRestart);
          assert.include(fake.calls, "resume:copilot-session-1");
          assert.lengthOf(
            fake.calls.filter((call) => call.startsWith("send:") && call.includes(AFTER_RESTART)),
            1,
          );
          fake.emit(
            event("session.error", { errorType: "query", statusCode: 402, message: "No credits" }),
          );
          while (true) {
            const next = yield* Queue.take(received);
            if (next.type !== "turn.terminal") continue;
            assert.strictEqual(next.status, "failed");
            assert.strictEqual(next.failure?.class, "usage_limit");
            break;
          }

          fake.disconnect();
          yield* session.ensureThread({
            threadId,
            providerSessionId,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
            forceNewNativeThread: true,
          });
          assert.strictEqual(runtimes, 3);

          yield* Fiber.interrupt(drain);
        }).pipe(Effect.scoped),
    );
  },
);
