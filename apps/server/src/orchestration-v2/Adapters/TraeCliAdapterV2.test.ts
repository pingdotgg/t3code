import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CodexSettings,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ProviderTurnId,
  type ModelSelection,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Client from "effect-codex-app-server/client";
import * as Stdio from "effect/Stdio";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { makeReplayServerConfig } from "../testkit/ProviderReplayHarness.ts";
import { makeTraeCliAdapterV2 } from "./TraeCliAdapterV2.ts";

const instanceId = ProviderInstanceId.make("traecli");
const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  cwd: "/workspace",
  runtimeMode: "full-access",
  interactionMode: "default",
});
const Frame = Schema.Struct({
  id: Schema.optionalKey(Schema.Number),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeFrame = Schema.decodeUnknownSync(Frame);
const decodeSettings = Schema.decodeSync(CodexSettings);

const makePeer = Effect.gen(function* () {
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const emit = (frame: unknown) =>
    Queue.offer(input, new TextEncoder().encode(JSON.stringify(frame) + "\n"));
  let backend = "standard";
  let model = "GPT-5.6-Luna";
  let ordinal = 0;
  let activeTurnId = "";
  let settingsAvailable = true;
  const nativeThreadId = "native-trae-replay";
  const nativeTurn = (status: "inProgress" | "completed") => ({
    id: activeTurnId,
    items: [],
    itemsView: "notLoaded",
    status,
    error: null,
    startedAt: 1782622440,
    completedAt: status === "completed" ? 1782622450 : null,
    durationMs: null,
  });
  const thread = () => ({
    id: nativeThreadId,
    sessionId: nativeThreadId,
    projectId: null,
    forkedFromId: null,
    preview: "",
    ephemeral: false,
    modelProvider: "trae",
    createdAt: 1782622440,
    updatedAt: 1782622440,
    status: { type: "idle" },
    path: "/tmp/trae-replay.jsonl",
    cwd: "/workspace",
    cliVersion: "0.144.0",
    source: "vscode",
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
  });
  const loaded = () => ({
    thread: thread(),
    model,
    modelProvider: "trae",
    modelBackendVariant: backend,
    serviceTier: null,
    cwd: "/workspace",
    instructionSources: [],
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    reasoningEffort: "medium",
  });
  const client = yield* Client.make(
    Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(input),
      stderr: () => Sink.drain,
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.gen(function* () {
            const frame = decodeFrame(
              JSON.parse(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)),
            );
            if (frame.id === undefined) return;
            const params = frame.params ?? {};
            let response: unknown = {};
            switch (frame.method) {
              case "initialize":
                response = {
                  userAgent: "traecli/0.144.0",
                  codexHome: "/tmp/trae-home",
                  platformFamily: "unix",
                  platformOs: "macos",
                };
                break;
              case "config/read":
                response = { config: {}, origins: {} };
                break;
              case "thread/start":
              case "thread/resume": {
                if (typeof params.model === "string") model = params.model;
                const config = params.config;
                if (Predicate.isObject(config) && typeof config.model_backend_variant === "string")
                  backend = config.model_backend_variant;
                response = loaded();
                break;
              }
              case "thread/settings/update":
                if (!settingsAvailable)
                  return yield* emit({
                    id: frame.id,
                    error: { code: -32601, message: "Method not found" },
                  });
                if (typeof params.model === "string") model = params.model;
                if (typeof params.modelBackendVariant === "string")
                  backend = params.modelBackendVariant;
                break;
              case "turn/start":
                activeTurnId = `native-turn-${++ordinal}`;
                response = { turn: nativeTurn("inProgress") };
                break;
              case "thread/name/set":
                break;
              case "turn/steer":
                response = { turnId: activeTurnId };
                break;
              default:
                return yield* emit({
                  id: frame.id,
                  error: { code: -32601, message: `Unexpected method: ${frame.method}` },
                });
            }
            yield* emit({ id: frame.id, result: response });
            if (frame.method === "turn/start") {
              const tokens = {
                totalTokens: 100,
                inputTokens: 80,
                cachedInputTokens: 0,
                outputTokens: 20,
                reasoningOutputTokens: 0,
              };
              yield* emit({
                method: "thread/tokenUsage/updated",
                params: {
                  threadId: nativeThreadId,
                  turnId: activeTurnId,
                  tokenUsage: {
                    total: tokens,
                    last: tokens,
                    modelContextWindow: backend === "max" ? 1_000_000 : 200_000,
                  },
                },
              });
              const userInput = params.input;
              if (
                Array.isArray(userInput) &&
                userInput.some((entry) => Predicate.isObject(entry) && entry.text === "hold")
              )
                return;
            }
            if (frame.method === "turn/start" || frame.method === "turn/steer") {
              yield* emit({
                method: "turn/completed",
                params: { threadId: nativeThreadId, turn: nativeTurn("completed") },
              });
            }
          }),
        ),
    }),
  );
  return {
    client,
    state: () => ({ backend, model }),
    turnCount: () => ordinal,
    disableSettings: () => {
      settingsAvailable = false;
    },
  };
});

it.effect(
  "restores Max before resume, switches models, and preserves it on a steer without a selection",
  () =>
    Effect.gen(function* () {
      const peer = yield* makePeer;
      const adapter = yield* makeTraeCliAdapterV2({
        instanceId,
        settings: decodeSettings({}),
        environment: {},
        clientFactory: { open: () => Effect.succeed(peer.client) },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* makeReplayServerConfig("trae-model-lifecycle"),
      });
      const threadId = ThreadId.make("trae-model-lifecycle");
      const selection = (maxMode: boolean, model = "GPT-5.6-Luna"): ModelSelection => ({
        instanceId,
        model,
        options: [{ id: "maxMode", value: maxMode }],
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("trae-replay-session"),
        modelSelection: selection(false),
        runtimePolicy: policy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: selection(false),
        runtimePolicy: policy,
      });
      const terminals = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const heldStarted = yield* Deferred.make<ProviderTurnId>();
      const updates: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            updates.push(event);
            if (
              event.type === "provider_turn.updated" &&
              event.providerTurn.runAttemptId === RunAttemptId.make("attempt-4") &&
              event.providerTurn.status === "running"
            ) {
              yield* Deferred.succeed(heldStarted, event.providerTurn.id);
            }
            if (event.type === "turn.terminal") yield* Queue.offer(terminals, event);
          }),
        ),
        Effect.forkScoped,
      );
      const makeInput = (
        modelSelection: ModelSelection,
        ordinal: number,
        text = "work",
      ): Effect.Effect<ProviderAdapter.ProviderAdapterV2TurnInput> =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const appThread: OrchestrationV2AppThread = {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("trae-project"),
            title: "TRAE replay",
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
          };
          return {
            appThread,
            threadId,
            runId: RunId.make(`run-${ordinal}`),
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: RunAttemptId.make(`attempt-${ordinal}`),
            rootNodeId: NodeId.make(`node-${ordinal}`),
            providerThread,
            modelSelection,
            runtimePolicy: policy,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`message-${ordinal}`),
              text,
              attachments: [],
            },
          };
        });
      yield* runtime.startTurn(yield* makeInput(selection(false), 1));
      yield* Queue.take(terminals);
      yield* runtime.resumeThread({
        providerThread,
        threadId,
        modelSelection: selection(true),
        runtimePolicy: policy,
      });
      assert.equal(peer.state().backend, "max");
      yield* runtime.startTurn(yield* makeInput(selection(true), 2));
      yield* Queue.take(terminals);
      yield* runtime.resumeThread({
        providerThread,
        threadId,
        modelSelection: selection(false),
        runtimePolicy: policy,
      });
      assert.equal(peer.state().backend, "standard");
      assert.isDefined(runtime.applyModelSelection);
      if (runtime.applyModelSelection)
        yield* runtime.applyModelSelection({
          providerThread,
          modelSelection: selection(false, "GPT-6.1-Sol"),
        });
      assert.deepEqual(peer.state(), { backend: "standard", model: "GPT-6.1-Sol" });
      yield* runtime.startTurn(yield* makeInput(selection(false, "GPT-6.1-Sol"), 3));
      yield* Queue.take(terminals);
      yield* runtime.resumeThread({
        providerThread,
        threadId,
        modelSelection: selection(false),
        runtimePolicy: policy,
      });
      assert.equal(peer.state().backend, "standard");
      const held = yield* makeInput(selection(true), 4, "hold");
      yield* runtime.startTurn(held);
      yield* runtime.steerTurn({
        threadId,
        runId: held.runId,
        providerThread,
        providerTurnId: yield* Deferred.await(heldStarted),
        message: { ...held.message, text: "continue" },
      });
      yield* Queue.take(terminals);
      assert.equal(peer.state().backend, "max");
      const contextWindows = updates.flatMap((event) =>
        event.type === "provider_turn.updated" && event.providerTurn.tokenUsage
          ? [event.providerTurn.tokenUsage.maxTokens]
          : [],
      );
      assert.include(contextWindows, 1_000_000);
      assert.include(contextWindows, 200_000);
      assert.isTrue(updates.every((event) => event.driver === ProviderDriverKind.make("traecli")));
      const restored = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("trae-restored-session"),
        modelSelection: selection(false),
        runtimePolicy: policy,
      });
      yield* restored.resumeThread({
        providerThread,
        threadId,
        modelSelection: selection(false),
        runtimePolicy: policy,
      });
      assert.equal(peer.state().backend, "standard");
      yield* restored.resumeThread({
        providerThread,
        threadId,
        modelSelection: selection(true),
        runtimePolicy: policy,
      });
      assert.equal(peer.state().backend, "max");
      yield* restored.resumeThread({ providerThread, threadId, runtimePolicy: policy });
      assert.equal(peer.state().backend, "max");
      peer.disableSettings();
      for (const maxMode of [false, true]) {
        const unsupported = yield* runtime
          .startTurn(yield* makeInput(selection(maxMode), maxMode ? 6 : 5))
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(unsupported));
        assert.equal(peer.turnCount(), 4);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
        ),
      ),
    ),
);
