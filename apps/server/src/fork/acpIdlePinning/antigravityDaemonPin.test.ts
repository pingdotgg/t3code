import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeAntigravityAcpAdapterFlavor } from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { antigravityToolOutlivesPrompt } from "../../provider/acp/AntigravityProtocol.ts";
import { antigravityToolKeepsSessionAlive } from "./antigravityDaemonPin.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const withoutProfileHooks = ({
  onTurnRuntimeReady: _onTurnRuntimeReady,
  watchPromptOutcome: _watchPromptOutcome,
  readPromptHistoryEpoch: _readPromptHistoryEpoch,
  subagentsOutlivingPrompt: _subagentsOutlivingPrompt,
  toolMayChangeOutlivingSubagents: _toolMayChangeOutlivingSubagents,
  readSubagentTranscript: _readSubagentTranscript,
  hasPendingReply: _hasPendingReply,
  executedModel: _executedModel,
  readAccount: _readAccount,
  ...profileless
}: AcpAdapterV2Flavor): AcpAdapterV2Flavor => profileless;

function makeInMemoryAcpRuntime(options: {
  readonly sessionId: string;
  readonly onPrompt?: (
    send: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly onLoadSession?: (
    sessionId: string,
    send: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly onSessionUpdateRegistered?: (
    send: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
  ) => void;
}): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let updateHandler:
    | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
    | undefined;
  const emit = (notification: EffectAcpSchema.SessionNotification): Effect.Effect<void> =>
    updateHandler === undefined
      ? Effect.die("session update handler must be registered")
      : updateHandler(notification).pipe(Effect.asVoid, Effect.orDie);

  const initializeResult: EffectAcpSchema.InitializeResponse = {
    protocolVersion: 1,
    agentInfo: { name: "agy", version: "1.5.11" },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true },
    },
  };
  const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-test",
      options: [{ value: "gemini-test", name: "Gemini Test" }],
    },
  ];
  const makeStartResult = (sessionId: string): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
    sessionId,
    modelConfigId: "model",
    initializeResult,
    sessionSetupResult: { sessionId, configOptions },
  });

  return {
    handleRequestPermission: () => Effect.void,
    handleElicitation: () => Effect.void,
    handleMcpConnect: () => Effect.void,
    handleMcpMessage: () => Effect.void,
    handleMcpDisconnect: () => Effect.void,
    handleMcpNotification: () => Effect.void,
    handleReadTextFile: () => Effect.void,
    handleWriteTextFile: () => Effect.void,
    handleCreateTerminal: () => Effect.void,
    handleTerminalOutput: () => Effect.void,
    handleTerminalWaitForExit: () => Effect.void,
    handleTerminalKill: () => Effect.void,
    handleTerminalRelease: () => Effect.void,
    handleSessionUpdate: (
      handler: Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0],
    ) =>
      Effect.sync(() => {
        updateHandler = handler;
        options.onSessionUpdateRegistered?.(emit);
      }),
    handleElicitationComplete: () => Effect.void,
    handleUnknownExtRequest: () => Effect.void,
    handleUnknownExtNotification: () => Effect.void,
    handleExtRequest: () => Effect.void,
    handleExtNotification: () => Effect.void,
    initialize: () => Effect.succeed(initializeResult),
    start: () => Effect.succeed(makeStartResult(options.sessionId)),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed(configOptions),
    configOptionChanges: Stream.empty,
    loadSession: (sessionId: string) =>
      (options.onLoadSession?.(sessionId, emit) ?? Effect.void).pipe(
        Effect.as(makeStartResult(sessionId)),
      ),
    resumeSession: (sessionId: string) => Effect.succeed(makeStartResult(sessionId)),
    forkSession: (sessionId: string) => Effect.succeed(makeStartResult(`${sessionId}-fork`)),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: () => Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.succeed({ providers: [] }),
    setProvider: () => Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    prompt: () =>
      options.onPrompt === undefined
        ? Effect.succeed({ stopReason: "end_turn" as const })
        : options.onPrompt(emit),
    cancel: Effect.void,
    setMode: () => Effect.succeed({}),
    setModel: () => Effect.void,
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions }),
  } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
}

const openAntigravitySession = Effect.fnUntraced(function* (options: {
  readonly onPrompt?: (
    send: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly onLoadSession?: (
    sessionId: string,
    send: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly onContinuationOffer?: (
    request: ProviderContinuationRequests.ProviderContinuationRequest,
  ) => Effect.Effect<void>;
}) {
  const instanceId = ProviderInstanceId.make("antigravity-daemon-pin-test");
  const threadId = ThreadId.make("thread-antigravity-daemon-pin");
  const selfInvocation = yield* resolveSelfInvocation();
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  let runtimeCount = 0;
  let sendUpdate:
    | ((notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>)
    | undefined;
  let terminate: AcpAdapterV2RuntimeInput["onTermination"] | undefined;

  const fullFlavor = makeAntigravityAcpAdapterFlavor({
    instanceId,
    selfInvocation,
    profileDirectory: "antigravity-profile-unused",
    digest: yield* Digest.Digest,
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    makeRuntime: (input) =>
      Effect.sync(() => {
        runtimeCount += 1;
        terminate = input.onTermination;
        return makeInMemoryAcpRuntime({
          sessionId: `mock-session-${runtimeCount}`,
          ...(options.onPrompt === undefined ? {} : { onPrompt: options.onPrompt }),
          ...(options.onLoadSession === undefined ? {} : { onLoadSession: options.onLoadSession }),
          onSessionUpdateRegistered: (emit) => {
            sendUpdate = emit;
          },
        });
      }),
  });

  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: withoutProfileHooks(fullFlavor),
    selfInvocation,
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => {
          offers.push(request);
        }).pipe(Effect.andThen(options.onContinuationOffer?.(request) ?? Effect.void)),
    },
  });

  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "gemini-test" } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-daemon-pin"),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const throughTerminal = Effect.gen(function* () {
    const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
    while (true) {
      const event = yield* Queue.take(events);
      seen.push(event);
      if (event.type === "turn.terminal") return seen;
    }
  });
  const providerThread = yield* session.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  const startTurn = (ordinal: number, continuation: boolean) =>
    session.startTurn({
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-daemon-pin"),
        title: "Daemon pin",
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
      threadId,
      runId: RunId.make(`run-daemon-pin-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-daemon-pin-${ordinal}`),
      rootNodeId: NodeId.make(`node-daemon-pin-${ordinal}`),
      providerThread,
      message: {
        messageId: MessageId.make(`msg-daemon-pin-${ordinal}`),
        text: continuation ? "" : "Start the daemon.",
        attachments: [],
        ...(continuation
          ? { createdBy: "agent" as const, creationSource: "provider" as const }
          : { createdBy: "user" as const, creationSource: "web" as const }),
      },
      modelSelection,
      runtimePolicy,
    });

  const send = (
    update: EffectAcpSchema.SessionUpdate,
    sessionId = "mock-session-1",
    meta?: EffectAcpSchema.SessionNotification["_meta"],
  ) =>
    sendUpdate === undefined
      ? Effect.die("session update handler not ready")
      : sendUpdate({ sessionId, update, ...(meta === undefined ? {} : { _meta: meta }) });

  return {
    session,
    threadId,
    modelSelection,
    runtimePolicy,
    providerThread,
    offers,
    send,
    startTurn,
    throughTerminal,
    terminate: () =>
      terminate?.(new EffectAcpErrors.AcpTransportError({ detail: "crashed", cause: "exit" })) ??
      Effect.die("termination callback not registered"),
  };
});

describe("antigravityToolKeepsSessionAlive", () => {
  it("matches only execute calls with IsDaemon: true and excludes schedules and non-daemon commands", () => {
    const daemon: AcpToolCallState = {
      toolCallId: "d1",
      kind: "execute",
      title: "Run vite",
      data: { toolCallId: "d1", rawInput: { CommandLine: "vite", IsDaemon: true } },
    };
    const normalCommand: AcpToolCallState = {
      toolCallId: "c1",
      kind: "execute",
      title: "Run tests",
      data: { toolCallId: "c1", rawInput: { CommandLine: "vp test", IsDaemon: false } },
    };
    const schedule: AcpToolCallState = {
      toolCallId: "s1",
      kind: "execute",
      title: "Run schedule",
      data: { toolCallId: "s1", rawInput: { IsDaemon: true } },
    };
    const nonExecute: AcpToolCallState = {
      toolCallId: "r1",
      kind: "read",
      title: "Read file",
      data: { toolCallId: "r1", rawInput: { IsDaemon: true } },
    };
    const nullInput: AcpToolCallState = {
      toolCallId: "n1",
      kind: "execute",
      title: "Run vite",
      data: { toolCallId: "n1", rawInput: null },
    };

    assert.isTrue(antigravityToolKeepsSessionAlive(daemon));
    assert.isFalse(antigravityToolOutlivesPrompt(daemon));
    assert.isFalse(antigravityToolKeepsSessionAlive(normalCommand));
    assert.isFalse(antigravityToolKeepsSessionAlive(schedule));
    assert.isFalse(antigravityToolKeepsSessionAlive(nonExecute));
    assert.isFalse(antigravityToolKeepsSessionAlive(nullInput));
  });
});

describe("AntigravityAdapterV2 idle daemon pinning", () => {
  it.effect("omits idlePinState on ACP flavors that do not opt in via toolKeepsSessionAlive", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("generic-acp-test");
      const selfInvocation = yield* resolveSelfInvocation();
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ProviderDriverKind.make("opencode"),
          runtimeHarness: "GenericAcp",
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: () => Effect.succeed(makeInMemoryAcpRuntime({ sessionId: "generic-1" })),
        },
        selfInvocation,
      });
      const session = yield* adapter.openSession({
        threadId: ThreadId.make("thread-generic-acp"),
        providerSessionId: ProviderSessionId.make("provider-session-generic"),
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        }),
      });
      assert.isUndefined(session.idlePinState);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "pins idle sessions for IsDaemon commands without holding turns Working, polluting wakeBuffer, or blocking fresh context",
    () =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1000 millis");
        let sessionRef: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
        let providerThreadRef: OrchestrationV2ProviderThread | undefined;
        const {
          session,
          threadId,
          modelSelection,
          runtimePolicy,
          providerThread,
          offers,
          send,
          startTurn,
          throughTerminal,
        } = yield* openAntigravitySession({
          onPrompt: (emit) =>
            Effect.gen(function* () {
              yield* emit({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "daemon_1",
                  kind: "execute",
                  title: "vite dev",
                  status: "in_progress",
                  rawInput: { CommandLine: "vite dev", IsDaemon: true },
                },
              });
              // rawInput: null progress patch before prompt settles must neither drop the pin
              // nor turn the daemon into a turn-holding foreground command.
              yield* TestClock.adjust("500 millis");
              yield* emit({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "daemon_1",
                  status: "in_progress",
                  rawInput: null,
                },
              });
              // awaitBackgroundTasks must also ignore the tracked daemon even after rawInput: null.
              if (sessionRef !== undefined && providerThreadRef !== undefined) {
                const match = yield* sessionRef.awaitBackgroundTasks!({
                  providerThread: providerThreadRef,
                  taskIds: ["daemon_1"],
                  awaited: false,
                }).pipe(Effect.orDie);
                assert.deepEqual(match, { matched: [] });
              }
              yield* emit({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Started dev server." },
                },
              });
              yield* emit({
                sessionId: "mock-session-1",
                update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
              });
              return { stopReason: "end_turn" as const };
            }),
        });

        assert.isDefined(session.idlePinState);
        sessionRef = session;
        providerThreadRef = providerThread;
        yield* startTurn(1, false);
        const terminal = (yield* throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");

        // Pin is active with the latest activity timestamp, while hasPendingBackgroundWork is false.
        assert.deepEqual(yield* session.idlePinState!, { active: true, lastActivityAtMs: 1_500 });
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        // Idle non-terminal progress renews lastActivityAtMs without polluting wakeBuffer.
        yield* TestClock.adjust("2000 millis");
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon_1",
          status: "in_progress",
          rawInput: null,
          rawOutput: { combinedOutput: "ready on :5173" },
        });
        assert.deepEqual(yield* session.idlePinState!, { active: true, lastActivityAtMs: 3_500 });
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        assert.lengthOf(offers, 0);

        // Fresh context (forceNewNativeThread) must NOT be blocked by a running daemon and resets the pin.
        const freshThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
          forceNewNativeThread: true,
        });
        assert.equal(freshThread.nativeThreadRef?.nativeId, "mock-session-2");
        assert.deepEqual(yield* session.idlePinState!, { active: false });
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "hands off terminal daemon exit to wakeBuffer before clearing idlePinState and never resurrects via replay or stale patches",
    () =>
      Effect.gen(function* () {
        let observedDuringOffer: {
          readonly idlePinActive: boolean;
          readonly pendingBgWork: boolean;
        } | null = null;
        let sessionRef: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;

        const opened = yield* openAntigravitySession({
          onPrompt: (emit) =>
            Effect.gen(function* () {
              yield* emit({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "daemon_exit",
                  kind: "execute",
                  title: "long watcher",
                  status: "in_progress",
                  rawInput: { CommandLine: "watch.sh", IsDaemon: true },
                },
              });
              yield* emit({
                sessionId: "mock-session-1",
                update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
              });
              return { stopReason: "end_turn" as const };
            }),
          onContinuationOffer: () =>
            Effect.gen(function* () {
              if (sessionRef === undefined) return;
              const idlePin = yield* sessionRef.idlePinState!;
              const pendingBgWork = yield* sessionRef.hasPendingBackgroundWork!;
              observedDuringOffer = { idlePinActive: idlePin.active, pendingBgWork };
            }),
        });
        sessionRef = opened.session;

        yield* opened.startTurn(1, false);
        yield* opened.throughTerminal;
        assert.isTrue((yield* opened.session.idlePinState!).active);

        // Terminal wire "cancelled" with rawInput: null hands off to wakeBuffer BEFORE unpinning.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon_exit",
          status: "cancelled",
          rawInput: null,
        });
        assert.deepEqual(observedDuringOffer, { idlePinActive: true, pendingBgWork: true });
        assert.deepEqual(yield* opened.session.idlePinState!, { active: false });
        assert.isTrue(yield* opened.session.hasPendingBackgroundWork!);
        assert.lengthOf(opened.offers, 1);

        // Starting the continuation turn replays wakeBuffer; it must never resurrect the ended daemon.
        yield* opened.offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* opened.startTurn(2, true);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The daemon stopped." },
        });
        yield* opened.send({ sessionUpdate: "usage_update", used: 200, size: 1000 });
        yield* TestClock.adjust("3 seconds");
        yield* opened.throughTerminal;
        assert.deepEqual(yield* opened.session.idlePinState!, { active: false });

        // Stale out-of-order non-terminal update for daemon_exit must not resurrect the pin.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "daemon_exit",
          kind: "execute",
          status: "in_progress",
          rawInput: { CommandLine: "watch.sh", IsDaemon: true },
        });
        assert.deepEqual(yield* opened.session.idlePinState!, { active: false });
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "ignores replay and wrong-session updates, dismisses on idle Stop, and resets on crash",
    () =>
      Effect.gen(function* () {
        const opened = yield* openAntigravitySession({
          onLoadSession: (sessionId, emit) =>
            emit({
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "replayed_daemon",
                kind: "execute",
                title: "old daemon",
                status: "in_progress",
                rawInput: { CommandLine: "old.sh", IsDaemon: true },
              },
            }),
          onPrompt: (emit) =>
            Effect.gen(function* () {
              yield* emit({
                sessionId: "mock-session-1",
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "live_daemon",
                  kind: "execute",
                  title: "live daemon",
                  status: "in_progress",
                  rawInput: { CommandLine: "live.sh", IsDaemon: true },
                },
              });
              yield* emit({
                sessionId: "mock-session-1",
                update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
              });
              return { stopReason: "end_turn" as const };
            }),
        });

        // _meta.replay, wrong-session, and session/load history replay updates must never pin.
        yield* opened.session.resumeThread({
          providerThread: {
            ...opened.providerThread,
            nativeThreadRef: {
              ...opened.providerThread.nativeThreadRef!,
              nativeId: "loaded-session-1",
            },
          },
          threadId: opened.threadId,
          modelSelection: opened.modelSelection,
          runtimePolicy: opened.runtimePolicy,
        });
        assert.deepEqual(yield* opened.session.idlePinState!, { active: false });

        yield* opened.session.resumeThread({
          providerThread: opened.providerThread,
          threadId: opened.threadId,
          modelSelection: opened.modelSelection,
          runtimePolicy: opened.runtimePolicy,
        });
        yield* opened.send(
          {
            sessionUpdate: "tool_call",
            toolCallId: "meta_replay_daemon",
            kind: "execute",
            title: "replay",
            status: "in_progress",
            rawInput: { CommandLine: "replay.sh", IsDaemon: true },
          },
          "mock-session-1",
          { isReplay: true },
        );
        yield* opened.send(
          {
            sessionUpdate: "tool_call",
            toolCallId: "other_session_daemon",
            kind: "execute",
            title: "other",
            status: "in_progress",
            rawInput: { CommandLine: "other.sh", IsDaemon: true },
          },
          "other-session",
        );
        assert.deepEqual(yield* opened.session.idlePinState!, { active: false });

        // Start live daemon and let turn settle.
        yield* opened.startTurn(1, false);
        yield* opened.throughTerminal;
        assert.isTrue((yield* opened.session.idlePinState!).active);

        // Idle Stop (requestRuntimeRestart: true with no active turn) clears AND tombstones live_daemon.
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: ProviderTurnId.make("turn-already-settled"),
          requestRuntimeRestart: true,
        });
        assert.deepEqual(yield* opened.session.idlePinState!, { active: false });

        // Late progress patch for stopped live_daemon cannot re-pin.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          toolCallId: "live_daemon",
          kind: "execute",
          status: "in_progress",
          rawInput: { CommandLine: "live.sh", IsDaemon: true },
        });
        assert.deepEqual(yield* opened.session.idlePinState!, { active: false });

        // A newly launched daemon pins again, then runtime termination clears the pin.
        yield* opened.send({
          sessionUpdate: "tool_call",
          toolCallId: "live_daemon_2",
          kind: "execute",
          title: "live daemon 2",
          status: "in_progress",
          rawInput: { CommandLine: "live2.sh", IsDaemon: true },
        });
        assert.isTrue((yield* opened.session.idlePinState!).active);

        yield* opened.terminate();
        assert.deepEqual(yield* opened.session.idlePinState!, { active: false });
      }).pipe(Effect.provide(layerSession)),
  );
});
