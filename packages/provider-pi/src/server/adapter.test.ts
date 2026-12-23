import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  ChatAttachmentId,
  EnvironmentId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  OrchestrationV2UserInputQuestion,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as PlatformError from "effect/PlatformError";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { PROMPT_SUGGESTION_INSTRUCTION } from "@t3tools/provider-core/server/promptSuggestion";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { handoffBudget } from "@t3tools/provider-core/server/handoffBudget";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { toolOutputImages, compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import {
  makePiAdapterV2,
  PiAdapterV2Driver,
  PI_PROVIDER,
  type PiAdapterV2Options,
} from "./adapter.ts";
import { makePiRpcConnection, type PiRpcRecord, PiRpcTimeoutError } from "./rpc.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";
import { PI_T3_SERVICE_TIER_COMMAND } from "./mcpExtensionSource.ts";
import { turnItemOutputText } from "../../../client-runtime/src/work-log/itemDetail.ts";
import { PROMPT_OFFERED_FIRST, tryPromptOffer } from "@t3tools/provider-testing/promptOffer";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const decodeUserInputQuestions = Schema.decodeUnknownSync(
  Schema.Array(OrchestrationV2UserInputQuestion),
);

const isProviderProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const decodeJsonLine = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const PI_INSTANCE_ID = ProviderInstanceId.make("pi");
const THREAD_ID = ThreadId.make("thread-pi-test");
const SESSION_ID = ProviderSessionId.make("provider-session-pi-test");
const FAKE_SESSION_FILE = "/fake/.pi/agent/sessions/--workspace--/0001_abc.jsonl";
/** Deliberately outside the valid pid range so a group-kill can never land. */
const FAKE_PID = 999_999_999;

const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1000);

const sessionMessage = (
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  seconds: number,
) => ({
  type: "message",
  id,
  parentId,
  timestamp: DateTime.formatIso(at(seconds)),
  message: { role, content: [] },
});

const TURN_ONE_ENTRIES = [
  sessionMessage("u1", null, "user", 10),
  sessionMessage("a1", "u1", "assistant", 20),
  sessionMessage("steer1", "a1", "user", 30),
  sessionMessage("a1b", "steer1", "assistant", 40),
];
const UNCAPTURED_TURN_TREE = {
  entries: [
    ...TURN_ONE_ENTRIES,
    sessionMessage("u2", "a1b", "user", 110),
    sessionMessage("a2", "u2", "assistant", 120),
    sessionMessage("steer2", "a2", "user", 130),
    sessionMessage("a2b", "steer2", "assistant", 140),
  ],
  leafId: "a2b",
};

function uncapturedTurns(
  providerThreadId: ProviderThreadId,
  window = { startedAt: 150, completedAt: 200 },
): ReadonlyArray<OrchestrationV2ProviderTurn> {
  const turn = (
    ordinal: number,
    nativeTurnRef: OrchestrationV2ProviderTurn["nativeTurnRef"],
    status: OrchestrationV2ProviderTurn["status"],
    startedAt: number,
    completedAt: number,
  ): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make(`turn-${ordinal}`),
    providerThreadId,
    nodeId: NodeId.make(`node-${ordinal}`),
    runAttemptId: null,
    nativeTurnRef,
    ordinal,
    status,
    startedAt: at(startedAt),
    completedAt: at(completedAt),
  });
  return [
    turn(1, { driver: PI_PROVIDER, nativeId: "u1", strength: "strong" }, "completed", 0, 50),
    turn(
      2,
      { driver: PI_PROVIDER, nativeId: "synthetic-2", strength: "weak" },
      "cancelled",
      window.startedAt,
      window.completedAt,
    ),
  ];
}

const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});

const modelSelection = (model: string): ModelSelection => ({
  instanceId: PI_INSTANCE_ID,
  model,
});

interface FakePi {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly emit: (record: PiRpcRecord, chunkBytes?: number) => Effect.Effect<void>;
  readonly takeRequest: (type: string) => Effect.Effect<PiRpcRecord>;
  readonly queueEntries: (data: unknown) => void;
  readonly setSessionEntries: (
    entries: ReadonlyArray<ReturnType<typeof sessionMessage>>,
    forkFile: string,
  ) => void;
  readonly queueMessages: (data: unknown) => void;
  readonly vetoNextSwitch: () => void;
  readonly failNextFork: () => void;
  readonly queueState: (data: Record<string, unknown>) => void;
  readonly setStreaming: (streaming: boolean) => void;
  readonly setCompacting: (compacting: boolean) => void;
  readonly deferNextState: (started?: Deferred.Deferred<void>) => void;
  readonly resolveDeferredState: (data: unknown) => Effect.Effect<void>;
  readonly failNextState: (skip?: number) => void;
  readonly failNextThinking: () => void;
  readonly deferNextLifecycle: (
    type: "switch_session" | "new_session" | "fork" | "prompt" | "abort",
  ) => void;
  readonly deferNextModelSelection: () => void;
  readonly queueModels: (models: ReadonlyArray<unknown>) => void;
  readonly vetoNextNewSession: () => void;
  readonly allRequests: () => ReadonlyArray<PiRpcRecord>;
  readonly promptThinkingLevels: ReadonlyArray<string>;
  readonly promptModels: ReadonlyArray<string>;
  /** Simulates a native extension changing Pi's active selection. */
  readonly changeNatively: (change: {
    readonly model?: string;
    readonly thinking?: string;
  }) => void;
  /** T3 extension's service tier as each prompt was sent; Pi resets it with each session. */
  readonly promptServiceTiers: ReadonlyArray<string | null>;
  /** Pi reloads extensions without the adapter seeing it, e.g. a user extension's ctx.newSession(). */
  readonly reloadExtensions: (newSessionFile?: string) => void;
  /** Pi before 0.99 acknowledges prompts without a disposition. */
  readonly omitPromptDisposition: () => void;
  readonly queueStats: (data: unknown) => void;
  /** Pi before 0.84.4 answers clear_queue as an unknown command. */
  readonly setClearQueue: (
    result:
      | { readonly steering: ReadonlyArray<string>; readonly followUp: ReadonlyArray<string> }
      | "unknown_command",
  ) => void;
  readonly closeStdout: Effect.Effect<void>;
  readonly lastSpawn: () => {
    readonly args: ReadonlyArray<string>;
    readonly env: NonNullable<ChildProcess.CommandOptions["env"]>;
  };
}

/** Pi omits `model` when none is selected and `sessionName` until one is set. */
const recordedIdleState = (sessionFile: string) => ({
  thinkingLevel: "high",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  sessionFile,
  sessionId: "00000000-0000-4000-8000-000000000002",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
});

/** Pi 1.4.0 rejects every prompt while compaction runs, including steers. */
const PI_COMPACTING_PROMPT_ERROR =
  "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";

const makeFakePiWithResponses = Effect.fnUntraced(function* (
  override?: (request: PiRpcRecord, response: PiRpcRecord) => Effect.Effect<PiRpcRecord>,
) {
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const requests = yield* Queue.unbounded<PiRpcRecord>();
  const entriesQueue: Array<unknown> = [];
  let sessionEntries: ReadonlyArray<ReturnType<typeof sessionMessage>> | undefined;
  let forkFile: string | undefined;
  const messagesQueue: Array<unknown> = [];
  const stateQueue: Array<Record<string, unknown>> = [];
  const statsQueue: Array<unknown> = [];
  const allRequests: Array<PiRpcRecord> = [];
  let deferState = false;
  let deferredStateStarted: Deferred.Deferred<void> | undefined;
  let deferredStateRequest: PiRpcRecord | undefined;
  let failStateAfter: number | null = null;
  let failThinking = false;
  let vetoSwitch = false;
  let failFork = false;
  let vetoNewSession = false;
  let deferredLifecycle: string | undefined;
  let sessionFile = FAKE_SESSION_FILE;
  let sessionGeneration = 0;
  let models: ReadonlyArray<unknown> = [];
  let isStreaming: boolean | null = null;
  let isCompacting = false;
  let clearQueue: Parameters<FakePi["setClearQueue"]>[0] = { steering: [], followUp: [] };
  let stdinBuffer = "";
  let thinkingLevel = "high";
  const promptThinkingLevels: Array<string> = [];
  const promptModels: Array<string> = [];
  const promptServiceTiers: Array<string | null> = [];
  let serviceTier: string | null = null;
  let promptDisposition = true;
  let currentModel = "default";
  const serviceTierCommand = `/${PI_T3_SERVICE_TIER_COMMAND}`;

  const emit = (record: PiRpcRecord, chunkBytes?: number) =>
    Effect.gen(function* () {
      const bytes = new TextEncoder().encode(`${encodeJsonLine(record)}\n`);
      const size = chunkBytes ?? bytes.byteLength;
      for (let offset = 0; offset < bytes.byteLength; offset += size) {
        yield* Queue.offer(stdout, bytes.subarray(offset, offset + size));
      }
    });

  const respondTo = (record: PiRpcRecord): PiRpcRecord | null => {
    if (
      typeof record["id"] !== "string" &&
      !(record["type"] === "prompt" && (isStreaming !== null || isCompacting))
    )
      return null;
    const base = {
      type: "response",
      id: record["id"],
      command: String(record["type"]),
      success: true,
    };
    switch (record["type"]) {
      case "get_state":
        if (failStateAfter !== null && failStateAfter-- === 0) {
          failStateAfter = null;
          return { ...base, success: false, error: "state unavailable" };
        }
        return {
          ...base,
          data: {
            ...recordedIdleState(sessionFile),
            thinkingLevel,
            ...(currentModel === "default"
              ? {}
              : {
                  model: {
                    provider: currentModel.slice(0, currentModel.indexOf("/")),
                    id: currentModel.slice(currentModel.indexOf("/") + 1),
                  },
                }),
            isStreaming: isStreaming ?? false,
            ...stateQueue.shift(),
          },
        };
      case "set_model":
        // Pi reapplies the target model's configured thinking default.
        thinkingLevel = "low";
        currentModel = `${String(record["provider"])}/${String(record["modelId"])}`;
        return base;
      case "set_thinking_level":
        if (failThinking) {
          failThinking = false;
          return { ...base, success: false, error: "thinking unavailable" };
        }
        thinkingLevel = String(record["level"]);
        return base;
      case "prompt":
        if (String(record["message"]).startsWith(serviceTierCommand)) {
          serviceTier = String(record["message"]).slice(serviceTierCommand.length).trim() || null;
          return promptDisposition ? { ...base, data: { disposition: "handled" } } : base;
        }
        if (isCompacting) {
          return { ...base, success: false, error: PI_COMPACTING_PROMPT_ERROR };
        }
        if (isStreaming && record["streamingBehavior"] === undefined) {
          return {
            ...base,
            success: false,
            error:
              "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
          };
        }
        return promptDisposition && isStreaming
          ? { ...base, data: { disposition: "queued" } }
          : base;
      case "get_available_models":
        return { ...base, data: { models } };
      case "new_session": {
        const cancelled = vetoNewSession;
        vetoNewSession = false;
        if (!cancelled) {
          sessionFile = `/fake/new-${++sessionGeneration}.jsonl`;
          serviceTier = null;
        }
        return { ...base, data: { cancelled } };
      }
      case "switch_session": {
        const cancelled = vetoSwitch;
        vetoSwitch = false;
        if (!cancelled) serviceTier = null;
        return { ...base, data: { cancelled } };
      }
      case "get_entries":
        return {
          ...base,
          data: entriesQueue.shift() ?? {
            entries: sessionEntries ?? [],
            leafId: sessionEntries?.at(-1)?.id ?? null,
          },
        };
      case "get_messages":
        return { ...base, data: messagesQueue.shift() ?? { messages: [] } };
      case "get_session_stats":
        return { ...base, data: statsQueue.shift() ?? {} };
      case "fork":
        if (failFork) {
          failFork = false;
          return { ...base, success: false, error: "Invalid entry ID for forking" };
        }
        if (sessionEntries !== undefined && forkFile !== undefined) {
          const index = sessionEntries.findIndex((entry) => entry.id === record["entryId"]);
          if (index === -1)
            return { ...base, success: false, error: "Invalid entry ID for forking" };
          sessionEntries = sessionEntries.slice(0, index);
          sessionFile = forkFile;
        }
        serviceTier = null;
        return { ...base, data: { text: "Hello pi", cancelled: false } };
      case "clear_queue":
        return clearQueue === "unknown_command"
          ? { ...base, success: false, error: "Unknown command: clear_queue" }
          : { ...base, data: clearQueue };
      default:
        return base;
    }
  };

  const handleStdinChunk = (chunk: Uint8Array) =>
    Effect.gen(function* () {
      stdinBuffer += new TextDecoder().decode(chunk);
      while (true) {
        const newline = stdinBuffer.indexOf("\n");
        if (newline === -1) return;
        const line = stdinBuffer.slice(0, newline);
        stdinBuffer = stdinBuffer.slice(newline + 1);
        if (line.length === 0) continue;
        const record = decodeJsonLine(line) as PiRpcRecord;
        if (
          record["type"] === "prompt" &&
          !String(record["message"]).startsWith(serviceTierCommand)
        ) {
          promptThinkingLevels.push(thinkingLevel);
          promptModels.push(currentModel);
          promptServiceTiers.push(serviceTier);
        }
        allRequests.push(record);
        yield* Queue.offer(requests, record);
        if (record["type"] === "get_state" && deferState) {
          deferState = false;
          deferredStateRequest = record;
          if (deferredStateStarted !== undefined) {
            yield* Deferred.succeed(deferredStateStarted, undefined);
            deferredStateStarted = undefined;
          }
          continue;
        }
        if (record["type"] === deferredLifecycle) {
          deferredLifecycle = undefined;
          continue;
        }
        const response = respondTo(record);
        if (response !== null)
          yield* emit(override === undefined ? response : yield* override(record, response));
      }
    });

  let lastSpawn: ReturnType<FakePi["lastSpawn"]> = {
    args: [],
    env: {},
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (ChildProcess.isStandardCommand(command)) {
        lastSpawn = {
          args: command.args.map(String),
          env: command.options.env ?? {},
        };
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(FAKE_PID),
        exitCode: Effect.never,
        exitStatus: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach(handleStdinChunk),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const takeRequest = (type: string): Effect.Effect<PiRpcRecord> =>
    Effect.gen(function* () {
      while (true) {
        const record = yield* Queue.take(requests);
        if (record["type"] === type) return record;
      }
    });

  return {
    spawner,
    failNextThinking: () => {
      failThinking = true;
    },
    promptThinkingLevels,
    promptModels,
    changeNatively: (change) => {
      currentModel = change.model ?? currentModel;
      thinkingLevel = change.thinking ?? thinkingLevel;
    },
    promptServiceTiers,
    reloadExtensions: (newSessionFile) => {
      serviceTier = null;
      if (newSessionFile !== undefined) sessionFile = newSessionFile;
    },
    omitPromptDisposition: () => {
      promptDisposition = false;
    },
    emit,
    takeRequest,
    queueEntries: (data) => entriesQueue.push(data),
    setSessionEntries: (entries, file) => {
      sessionEntries = entries;
      forkFile = file;
    },
    queueMessages: (data) => messagesQueue.push(data),
    deferNextState: (started) => {
      deferState = true;
      deferredStateStarted = started;
    },
    resolveDeferredState: (data) =>
      Effect.gen(function* () {
        const record = deferredStateRequest;
        assert.isDefined(record);
        deferredStateRequest = undefined;
        yield* emit({
          type: "response",
          id: record!["id"],
          command: "get_state",
          success: true,
          data,
        });
      }),
    failNextState: (skip = 0) => {
      failStateAfter = skip;
    },
    deferNextLifecycle: (type) => {
      deferredLifecycle = type;
    },
    deferNextModelSelection: () => {
      deferredLifecycle = "set_model";
    },
    queueModels: (value) => {
      models = value;
    },
    vetoNextNewSession: () => {
      vetoNewSession = true;
    },
    allRequests: () => allRequests,
    vetoNextSwitch: () => {
      vetoSwitch = true;
    },
    failNextFork: () => {
      failFork = true;
    },
    queueState: (data) => stateQueue.push(data),
    setStreaming: (streaming) => {
      isStreaming = streaming;
    },
    setCompacting: (compacting) => {
      isCompacting = compacting;
    },
    queueStats: (data) => statsQueue.push(data),
    setClearQueue: (result) => {
      clearQueue = result;
    },
    closeStdout: Queue.end(stdout),
    lastSpawn: () => lastSpawn,
  } satisfies FakePi;
});

const makeFakePi: Effect.Effect<FakePi> = makeFakePiWithResponses();

const makeAdapter = Effect.fnUntraced(function* (
  fake: FakePi,
  launchArgs = "",
  forkFake?: FakePi,
  continuationRequests?: PiAdapterV2Options["continuationRequests"],
) {
  const spawner =
    forkFake === undefined
      ? fake.spawner
      : ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args.includes("--fork")
            ? forkFake.spawner.spawn(command)
            : fake.spawner.spawn(command),
        );
  if (continuationRequests !== undefined) {
    return yield* PiAdapterV2Driver.create({
      instanceId: PI_INSTANCE_ID,
      displayName: undefined,
      enabled: true,
      environment: [],
      config: { enabled: true, binaryPath: "pi", launchArgs, customModels: [] },
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
        ...continuationRequests,
        take: Effect.never,
      }),
    );
  }
  return yield* makePiAdapterV2({
    instanceId: PI_INSTANCE_ID,
    settings: { enabled: true, binaryPath: "pi", launchArgs, customModels: [] },
    environment: {},
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
});

const openRuntime = Effect.fnUntraced(function* (
  fake: FakePi,
  model = "default",
  threadId = THREAD_ID,
  providerSessionId = SESSION_ID,
  forkFake?: FakePi,
  continuationRequests?: PiAdapterV2Options["continuationRequests"],
  initialNativeThreadId?: string,
  promptSuggestions?: Effect.Effect<boolean>,
) {
  const adapter = yield* makeAdapter(fake, "", forkFake, continuationRequests);
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId,
    modelSelection: modelSelection(model),
    runtimePolicy,
    ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
    ...(promptSuggestions === undefined ? {} : { promptSuggestions }),
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeEvent = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (predicate(event)) return event;
      }
    });
  return { runtime, takeEvent };
});

const makeAppThread = Effect.fnUntraced(function* (model: string, threadId = THREAD_ID) {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: "project:fixture:pi" as OrchestrationV2AppThread["projectId"],
    title: "Pi test thread",
    providerInstanceId: PI_INSTANCE_ID,
    modelSelection: modelSelection(model),
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  } satisfies OrchestrationV2AppThread;
});

const startTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  providerThread: OrchestrationV2ProviderThread,
  model = "default",
  attachments: ReadonlyArray<ChatAttachment> = [],
  text = "Hello pi",
  selection?: ModelSelection,
  runOrdinal = 1,
  threadId = THREAD_ID,
  continuation = false,
  policy = runtimePolicy,
  source: Pick<
    ProviderAdapter.ProviderAdapterV2TurnMessage,
    "createdBy" | "creationSource"
  > = continuation
    ? { createdBy: "agent", creationSource: "provider" }
    : { createdBy: "user", creationSource: "web" },
) {
  const appThread = yield* makeAppThread(model, threadId);
  const runId = RunId.make(`run:${threadId}:${runOrdinal}`);
  yield* runtime.startTurn({
    appThread,
    threadId,
    runId,
    runOrdinal,
    providerTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread,
    message: {
      messageId: `message:${threadId}:${runOrdinal}` as never,
      text,
      attachments,
      ...source,
    },
    modelSelection: selection ?? modelSelection(model),
    runtimePolicy: policy,
  });
});

describe("PiAdapterV2", () => {
  it.effect("rejects unsupported Plan mode before opening a session or starting a turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const adapter = yield* makeAdapter(fake);
      const planPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        interactionMode: "plan",
      });
      const error = yield* adapter
        .openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy: planPolicy,
        })
        .pipe(Effect.flip);
      assert.match(error.message, /does not support dedicated Plan mode/);
      assert.isEmpty(fake.allRequests());

      const { runtime } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const turnError = yield* startTurn(
        runtime,
        thread,
        "default",
        [],
        "Plan request",
        undefined,
        1,
        THREAD_ID,
        false,
        planPolicy,
      ).pipe(Effect.flip);
      assert.include(turnError.cause, { detail: "Pi does not support dedicated Plan mode" });
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "prompt"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends no prompt whose offer cannot be recorded", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const offer = yield* tryPromptOffer({
        startTurn: (onPromptOffer) =>
          startTurn(
            {
              ...runtime,
              startTurn: (input) => runtime.startTurn({ ...input, onPromptOffer }),
            },
            providerThread,
          ).pipe(Effect.andThen(fake.takeRequest("prompt"))),
        sentPrompts: () =>
          fake.allRequests().filter((request) => request["type"] === "prompt").length,
      });
      assert.deepEqual(offer, PROMPT_OFFERED_FIRST);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "replaces keyed extension statuses while idle without producing conversation items",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const updates = [
          { statusKey: "watch", statusText: "\u001b[32mWatching 3 files\u001b[0m\u0007" },
          { statusKey: "lint", statusText: "Lint clean" },
          { statusKey: "watch", statusText: "Watching 4 files" },
          { statusKey: "watch", statusText: "Watching 4 files" },
          { statusKey: "watch", statusText: "\u001b[32mWatching 4 files\u001b[0m" },
          { statusKey: "lint", statusText: "" },
          { statusKey: "missing" },
          { statusKey: "watch" },
          { statusKey: "watch", statusText: "Watching 4 files" },
        ];
        for (const update of updates) {
          yield* fake.emit({ type: "extension_ui_request", method: "setStatus", ...update });
        }
        // The following dialog is an observable milestone after the preceding native notifications.
        yield* fake.emit({
          type: "extension_ui_request",
          id: "status-barrier",
          method: "input",
          title: "Continue?",
        });
        const observed: ProviderAdapter.ProviderAdapterV2Event[] = [];
        yield* takeEvent((event) => {
          observed.push(event);
          return event.type === "runtime_request.updated";
        });
        assert.deepInclude(runtime.providerSession, {
          extensionStatuses: [{ key: "watch", text: "Watching 4 files" }],
        });
        const snapshots = observed.filter((event) => event.type === "provider_session.updated");
        assert.lengthOf(snapshots, 6);
        assert.deepInclude(snapshots[0]?.providerSession, {
          extensionStatuses: [{ key: "watch", text: "Watching 3 files" }],
        });
        assert.deepInclude(snapshots[2]?.providerSession, {
          extensionStatuses: [
            { key: "watch", text: "Watching 4 files" },
            { key: "lint", text: "Lint clean" },
          ],
        });
        assert.isFalse(observed.some((event) => event.type === "message.updated"));
        assert.isFalse(
          observed.some(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type !== "user_input_request",
          ),
        );
        assert.isFalse(
          fake.allRequests().some((request) => request["type"] === "extension_ui_response"),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("bounds native extension statuses and lets cleared keys free capacity", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      for (let index = 0; index < 35; index++) {
        yield* fake.emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey: `key-${index}`,
          statusText: index === 1 ? "w".repeat(20000) : "Watching",
        });
      }
      for (const update of [
        { statusKey: "" },
        { statusKey: "x".repeat(257) },
        { statusKey: "malformed", statusText: null },
      ]) {
        yield* fake.emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusText: "Invalid",
          ...update,
        });
      }
      yield* fake.emit({ type: "extension_ui_request", method: "setStatus", statusKey: "key-0" });
      yield* fake.emit({
        type: "extension_ui_request",
        method: "setStatus",
        statusKey: "replacement",
        statusText: "New status",
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "status-barrier",
        method: "input",
        title: "Continue?",
      });
      yield* takeEvent((event) => event.type === "runtime_request.updated");
      const statuses = runtime.providerSession.extensionStatuses ?? [];
      assert.lengthOf(statuses, 32);
      assert.equal(statuses[0]?.key, "key-1");
      assert.equal(statuses[0]?.text.length, 4096);
      assert.deepEqual(statuses.at(-1), { key: "replacement", text: "New status" });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("publishes extension status while native work awaits adoption", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        { offer: (offer) => Queue.offer(offers, offer).pipe(Effect.asVoid) },
      );
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({ type: "agent_start" });
      yield* Queue.take(offers);
      yield* fake.emit({
        type: "extension_ui_request",
        method: "setStatus",
        statusKey: "watch",
        statusText: "Native wake",
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "status-barrier",
        method: "input",
        title: "Continue?",
      });
      yield* takeEvent((event) => event.type === "runtime_request.updated");
      assert.deepEqual(runtime.providerSession.extensionStatuses, [
        { key: "watch", text: "Native wake" },
      ]);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps extension status through turn settlement and clears it on native session replacement",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey: "watch",
          statusText: "Watching",
        });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.deepInclude(runtime.providerSession, {
          status: "ready",
          extensionStatuses: [{ key: "watch", text: "Watching" }],
        });
        yield* startTurn(
          runtime,
          providerThread,
          "anthropic/other-model",
          [],
          "Hello again",
          undefined,
          2,
        );
        assert.deepEqual(runtime.providerSession.extensionStatuses, [
          { key: "watch", text: "Watching" },
        ]);
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
        yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        assert.deepInclude(runtime.providerSession, { extensionStatuses: [] });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["model error", "rejected prompt", "failed compact"] as const)(
    "keeps extension status through a reusable %s and the next turn",
    (failure) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey: "watch",
          statusText: "Watching 3 files",
        });
        const command = failure === "failed compact" ? "compact" : "prompt";
        if (failure === "rejected prompt") fake.deferNextLifecycle("prompt");
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          command === "compact" ? "/compact" : "Hello pi",
        );
        yield* fake.takeRequest(command);
        if (failure === "model error") {
          yield* fake.emit({
            type: "message_end",
            message: { role: "assistant", stopReason: "error", errorMessage: "Rate limited" },
          });
          yield* fake.emit({ type: "agent_settled" });
        } else {
          yield* fake.emit({
            type: "response",
            command,
            success: false,
            error: "Request rejected",
          });
        }
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "failed");
        assert.deepInclude(runtime.providerSession, {
          status: "error",
          extensionStatuses: [{ key: "watch", text: "Watching 3 files" }],
        });

        yield* fake.emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey: "watch",
          statusText: "Watching 4 files",
        });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "failed-turn-status-barrier",
          method: "input",
          title: "Continue?",
        });
        yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.deepInclude(runtime.providerSession, {
          status: "error",
          extensionStatuses: [{ key: "watch", text: "Watching 4 files" }],
        });

        yield* startTurn(runtime, providerThread, "default", [], "Hello again", undefined, 2);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_settled" });
        const nextTerminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(nextTerminal.type === "turn.terminal" && nextTerminal.status === "completed");
        assert.deepInclude(runtime.providerSession, {
          id: SESSION_ID,
          status: "ready",
          extensionStatuses: [{ key: "watch", text: "Watching 4 files" }],
        });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("preserves extension statuses when a native session switch is vetoed", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        method: "setStatus",
        statusKey: "watch",
        statusText: "Watching",
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "status-barrier",
        method: "input",
        title: "Continue?",
      });
      yield* takeEvent((event) => event.type === "runtime_request.updated");
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.vetoNextSwitch();
      const exit = yield* runtime.resumeThread({ providerThread }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      assert.deepEqual(runtime.providerSession.extensionStatuses, [
        { key: "watch", text: "Watching" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["success", "cancelled", "error"] as const)(
    "handles native status publications during session switch hooks, outcome=%s",
    (outcome) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        for (const key of ["watch", "lint"])
          yield* fake.emit({
            type: "extension_ui_request",
            method: "setStatus",
            statusKey: key,
            statusText: key === "lint" ? "Lint clean" : "Watching",
          });
        fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
        fake.deferNextLifecycle("switch_session");
        const switching = yield* runtime
          .resumeThread({ providerThread })
          .pipe(Effect.exit, Effect.forkScoped);
        const request = yield* fake.takeRequest("switch_session");
        yield* fake.emit({ type: "extension_ui_request", method: "setStatus", statusKey: "watch" });
        yield* fake.emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey: "startup",
          statusText: "Fresh status",
        });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "switch-hook",
          method: "input",
          title: "Continue?",
        });
        yield* takeEvent((event) => event.type === "runtime_request.updated");
        yield* fake.emit({
          type: "response",
          id: request["id"],
          command: "switch_session",
          success: outcome !== "error",
          data: { cancelled: outcome === "cancelled" },
          ...(outcome === "error" ? { error: "Session replacement failed" } : {}),
        });
        const exit = yield* Fiber.join(switching);
        assert.equal(Exit.isFailure(exit), outcome !== "success");
        if (outcome === "error") {
          assert.deepEqual(runtime.providerSession.extensionStatuses, []);
          const reuse = yield* runtime.resumeThread({ providerThread }).pipe(Effect.exit);
          assert.isTrue(Exit.isSuccess(reuse));
          assert.equal(runtime.providerSession.status, "ready");
          return;
        }
        assert.deepEqual(runtime.providerSession.extensionStatuses, [
          ...(outcome === "cancelled" ? [{ key: "lint", text: "Lint clean" }] : []),
          { key: "startup", text: "Fresh status" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["stop", "transport death"] as const)(
    "clears extension statuses on %s",
    (retirement) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        const turnStarted = yield* takeEvent((event) => event.type === "provider_turn.updated");
        assert.equal(turnStarted.type, "provider_turn.updated");
        if (turnStarted.type !== "provider_turn.updated") return;
        yield* fake.emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey: "watch",
          statusText: "Watching",
        });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "status-barrier",
          method: "input",
          title: "Continue?",
        });
        yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.deepInclude(runtime.providerSession, {
          extensionStatuses: [{ key: "watch", text: "Watching" }],
        });
        if (retirement === "stop") {
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: turnStarted.providerTurn.id,
            requestRuntimeRestart: true,
          });
        } else yield* fake.closeStdout;
        yield* takeEvent(
          (event) =>
            event.type === "provider_session.updated" &&
            event.providerSession.status === (retirement === "stop" ? "stopped" : "error"),
        );
        assert.deepInclude(runtime.providerSession, { extensionStatuses: [] });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Session release interrupts open tool calls, such as a worktree handoff's, only with this flag.
  it.effect("declares that its tool calls end with its process", () =>
    Effect.gen(function* () {
      const { runtime } = yield* openRuntime(yield* makeFakePi);
      assert.isTrue(runtime.backgroundTasksEndWithProcess);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps native image bytes and the saved path in the prompt", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fileSystem = yield* FileSystem.FileSystem;
      const attachment: ChatAttachment = {
        id: ChatAttachmentId.make("image"),
        type: "image",
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const path = host.resolveAttachmentPath(attachment)!;
      yield* fileSystem.writeFile(path, new Uint8Array([1, 2, 3]));
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [attachment]);
      const prompt = yield* fake.takeRequest("prompt");
      assert.include(String(prompt["message"]), path);
      assert.deepEqual(prompt["images"], [{ type: "image", data: "AQID", mimeType: "image/png" }]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("sends an image with the media type its bytes have, not the declared one", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fileSystem = yield* FileSystem.FileSystem;
      const attachment: ChatAttachment = {
        id: ChatAttachmentId.make("mislabelled"),
        type: "image",
        name: "screenshot.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 8,
      };
      const path = host.resolveAttachmentPath(attachment)!;
      yield* fileSystem.writeFile(
        path,
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [attachment]);
      const prompt = yield* fake.takeRequest("prompt");
      assert.deepEqual(prompt["images"], [
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("lists unavailable attachments alongside resolvable files in the native prompt", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake).pipe(
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          resolveAttachmentPath: (attachment) =>
            attachment.id === "available" ? host.resolveAttachmentPath(attachment) : null,
        }),
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const attachments: ReadonlyArray<ChatAttachment> = [
        {
          id: ChatAttachmentId.make("available"),
          type: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 1,
        },
        {
          id: ChatAttachmentId.make("missing-file"),
          type: "file",
          name: "missing.txt",
          mimeType: "text/plain",
          sizeBytes: 1,
        },
        {
          id: ChatAttachmentId.make("missing-image"),
          type: "image",
          name: "missing.png",
          mimeType: "image/png",
          sizeBytes: 1,
        },
        {
          id: ChatAttachmentId.make("missing-future"),
          type: "future",
          name: "future.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 1,
        },
      ];
      yield* startTurn(runtime, providerThread, "default", attachments);
      const prompt = yield* fake.takeRequest("prompt");
      assert.isString(prompt["message"]);
      const message = String(prompt["message"]);
      assert.include(message, host.resolveAttachmentPath(attachments[0]!)!);
      for (const attachment of attachments.slice(1)) {
        assert.include(message, attachment.name);
        assert.include(message, attachment.id);
      }
      assert.equal((message.match(/unavailable/g) ?? []).length, 3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "completes a resumed user turn before native wake events arrive, Pi streaming=%s",
    (streaming) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        fake.setStreaming(streaming);
        yield* runtime.resumeThread({ providerThread });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Resumed prompt completed" }],
            stopReason: "stop",
          },
        });
        fake.queueState({ isStreaming: false });
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "serializes rollback fork hooks with native wake ownership, wake=%s",
    (nativeWake) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        fake.deferNextLifecycle("fork");
        const rollingBack = yield* runtime
          .rollbackThread({
            providerThread,
            target: {
              type: "thread_start",
              checkpointId: CheckpointId.make("checkpoint-start"),
              appRunOrdinal: 0,
            },
            providerThreadTurns: [
              {
                id: ProviderTurnId.make("previous-turn"),
                providerThreadId: providerThread.id,
                nodeId: NodeId.make("previous-node"),
                runAttemptId: null,
                nativeTurnRef: {
                  driver: PI_PROVIDER,
                  nativeId: "user-before-wake",
                  strength: "strong",
                },
                ordinal: 1,
                status: "completed",
                startedAt: providerThread.createdAt,
                completedAt: providerThread.createdAt,
              },
            ],
          })
          .pipe(Effect.result, Effect.forkScoped);
        const fork = yield* fake.takeRequest("fork");
        const overlappingTurn = yield* startTurn(runtime, providerThread).pipe(Effect.result);
        assert.equal(overlappingTurn._tag, "Failure");
        const overlappingRegistration = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection("default"),
            runtimePolicy,
          })
          .pipe(Effect.result);
        assert.equal(overlappingRegistration._tag, "Failure");
        yield* fake.emit({
          type: "extension_ui_request",
          id: "fork-hook-dialog",
          method: "confirm",
          title: "Restore this branch?",
        });
        const forkDialog = yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.isTrue(forkDialog.type === "runtime_request.updated");
        if (forkDialog.type !== "runtime_request.updated") return;
        assert.isNull(forkDialog.runtimeRequest.providerTurnId);
        yield* runtime.respondToRuntimeRequest({
          requestId: forkDialog.runtimeRequest.id,
          decision: "accept",
        });
        yield* fake.takeRequest("extension_ui_response");
        if (nativeWake) {
          yield* fake.emit({ type: "agent_start" });
          yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
          yield* fake.emit({
            type: "message_update",
            assistantMessageEvent: {
              type: "text_end",
              contentIndex: 0,
              content: "Discarded branch wake output",
            },
          });
          yield* fake.emit({ type: "agent_settled" });
          const retired = yield* takeEvent(
            (event) =>
              event.type === "provider_session.updated" &&
              event.providerSession.status === "stopped",
          ).pipe(Effect.as(true), Effect.raceFirst(Queue.take(offers).pipe(Effect.as(false))));
          assert.isTrue(retired, "Pi offered native work while rollback was changing its binding");
          const result = yield* Fiber.join(rollingBack);
          assert.equal(result._tag, "Failure");
          assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
          const staleTurn = yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            "Synthetic wake",
            undefined,
            1,
            THREAD_ID,
            true,
          ).pipe(Effect.result);
          assert.equal(staleTurn._tag, "Failure");
          assert.isFalse(fake.allRequests().some((request) => request["type"] === "prompt"));
          return;
        }
        fake.queueState({ sessionFile: "/fake/rolled-back-session.jsonl" });
        yield* fake.emit({
          type: "response",
          id: fork["id"],
          command: "fork",
          success: true,
          data: { cancelled: false },
        });
        const result = yield* Fiber.join(rollingBack);
        assert.equal(result._tag, "Success");
        if (result._tag !== "Success") return;
        assert.equal(
          result.success.providerThread.nativeThreadRef?.nativeId,
          "/fake/rolled-back-session.jsonl",
        );
        yield* startTurn(runtime, result.success.providerThread);
        const prompt = yield* fake.takeRequest("prompt");
        assert.equal(prompt["message"], "Hello pi");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "retains native wake ownership and delivers a joining prompt held through compaction, aborted=%s",
    (aborted) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.takeRequest("get_state");
        yield* fake.emit({ type: "agent_start" });
        yield* Queue.take(offers);
        yield* fake.emit({ type: "agent_settled" });
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread);
        yield* fake.emit({
          type: "extension_ui_request",
          id: "native-compaction-dialog",
          method: "confirm",
          title: "Continue native work?",
        });
        const dialog = yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.isTrue(dialog.type === "runtime_request.updated");
        if (dialog.type !== "runtime_request.updated") return;
        assert.isNotNull(dialog.runtimeRequest.providerTurnId);
        yield* runtime.respondToRuntimeRequest({
          requestId: dialog.runtimeRequest.id,
          decision: "accept",
        });
        yield* fake.takeRequest("extension_ui_response");
        assert.isFalse(fake.allRequests().some((request) => request["type"] === "prompt"));
        yield* fake.emit(
          aborted
            ? { type: "compaction_end", result: null, aborted: true }
            : {
                type: "compaction_end",
                result: { summary: "Native compaction finished" },
                willRetry: true,
              },
        );
        const prompt = yield* fake.takeRequest("prompt");
        assert.equal(prompt["message"], "Hello pi");
        fake.queueState({ isStreaming: true });
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.takeRequest("get_state");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: {
            type: "text_end",
            contentIndex: 0,
            content: "Native work completed",
          },
        });
        const message = yield* takeEvent((event) => event.type === "message.updated");
        assert.isTrue(message.type === "message.updated" && message.message.runId !== null);
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
        assert.equal(
          fake.allRequests().filter((request) => request["type"] === "prompt").length,
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects rollback while native wake output is awaiting ownership", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({ type: "agent_start" });
      yield* Queue.take(offers);
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "Current branch wake output",
        },
      });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "ready",
      );
      const rolledBack = yield* runtime
        .rollbackThread({
          providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [
            {
              id: ProviderTurnId.make("previous-turn"),
              providerThreadId: providerThread.id,
              nodeId: NodeId.make("previous-node"),
              runAttemptId: null,
              nativeTurnRef: {
                driver: PI_PROVIDER,
                nativeId: "user-before-wake",
                strength: "strong",
              },
              ordinal: 1,
              status: "completed",
              startedAt: providerThread.createdAt,
              completedAt: providerThread.createdAt,
            },
          ],
        })
        .pipe(Effect.result);
      assert.equal(
        rolledBack._tag,
        "Failure",
        "Rollback changed the native session while its wake was still buffered",
      );
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "fork"));
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Synthetic wake",
        undefined,
        1,
        THREAD_ID,
        true,
      );
      const message = yield* takeEvent((event) => event.type === "message.updated");
      assert.equal(
        message.type === "message.updated" && message.message.text,
        "Current branch wake output",
      );
      yield* takeEvent((event) => event.type === "turn.terminal");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers model-selection dialogs before a user turn claims a native wake", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        { offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid) },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({ type: "agent_start" });
      yield* Queue.take(offers);
      const requests: Array<
        Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "runtime_request.updated" }>
      > = [];
      fake.deferNextModelSelection();
      const starting = yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Continue the review",
        modelSelection("xai/grok-4.6"),
      ).pipe(Effect.forkScoped);
      const modelRequest = yield* fake.takeRequest("set_model");
      yield* fake.emit({
        type: "extension_ui_request",
        id: "model-selection-dialog",
        method: "confirm",
        title: "Use this model?",
      });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => {
        if (event.type === "runtime_request.updated") requests.push(event);
        return (
          event.type === "provider_session.updated" && event.providerSession.status === "ready"
        );
      });
      const dialog = requests[0]?.runtimeRequest;
      assert.isDefined(dialog, "Pi buffered the dialog needed to finish model selection");
      assert.equal(requests[0]?.threadId, THREAD_ID);
      assert.isNull(dialog!.providerTurnId);
      yield* runtime.respondToRuntimeRequest({ requestId: dialog!.id, decision: "accept" });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["id"], "model-selection-dialog");
      assert.isTrue(response["confirmed"]);
      yield* fake.emit({
        type: "response",
        id: modelRequest["id"],
        command: "set_model",
        success: true,
        data: { provider: "xai", id: "grok-4.6" },
      });
      yield* Fiber.join(starting);
      const prompt = yield* fake.takeRequest("prompt");
      assert.equal(prompt["message"], "Continue the review");
      assert.equal(prompt["streamingBehavior"], "steer");
      const resolved = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.id === dialog!.id,
      );
      assert.isTrue(
        resolved.type === "runtime_request.updated" &&
          resolved.runtimeRequest.status === "resolved",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adopts a wake during same-file registration without a prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* fake.emit({ type: "agent_start" });
      const offer = yield* Queue.take(offers).pipe(
        Effect.raceFirst(
          takeEvent(
            (event) =>
              event.type === "provider_session.updated" && event.providerSession.status === "error",
          ).pipe(
            Effect.andThen(Effect.sync(() => assert.fail("Pi killed a routable native wake"))),
          ),
        ),
      );
      assert.equal(offer.threadId, THREAD_ID);
      assert.equal(offer.providerThreadId, providerThread.id);
      assert.equal(offer.delivery, "adapter_buffered");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      yield* Fiber.join(registering);
      let dispatchCommitted = false;
      yield* offer.dispatchIfCurrent!(
        Effect.sync(() => {
          dispatchCommitted = true;
        }),
      );
      assert.isTrue(dispatchCommitted);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "Background review finished",
        },
      });
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "ready",
      );
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Synthetic wake",
        undefined,
        1,
        THREAD_ID,
        true,
      );
      const message = yield* takeEvent((event) => event.type === "message.updated");
      assert.equal(
        message.type === "message.updated" && message.message.text,
        "Background review finished",
      );
      yield* takeEvent((event) => event.type === "turn.terminal");
      assert.equal(fake.allRequests().filter((request) => request["type"] === "prompt").length, 0);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      let dispatched = false;
      yield* offer.dispatchIfCurrent!(
        Effect.sync(() => {
          dispatched = true;
        }),
      );
      assert.isFalse(dispatched);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "a user prompt takes the wake without premature settlement, native wake settled=%s",
    (settled) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        const offer = yield* Queue.take(offers);
        if (settled) {
          yield* fake.emit({ type: "agent_settled" });
          yield* takeEvent(
            (event) =>
              event.type === "provider_session.updated" && event.providerSession.status === "ready",
          );
        }
        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread);
        const prompt = yield* fake.takeRequest("prompt");
        assert.equal(prompt["message"], "Hello pi");
        assert.equal(prompt["streamingBehavior"], "steer");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "owned-dialog",
          method: "confirm",
          title: "Continue?",
        });
        const dialog = yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.isTrue(dialog.type === "runtime_request.updated");
        if (dialog.type !== "runtime_request.updated") return;
        assert.isNotNull(dialog.runtimeRequest.providerTurnId);
        yield* offer.clearIfCurrent!();
        yield* runtime.respondToRuntimeRequest({
          requestId: dialog.runtimeRequest.id,
          decision: "accept",
        });
        const response = yield* fake.takeRequest("extension_ui_response");
        assert.isTrue(response["confirmed"]);
        yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: {
            type: "text_end",
            contentIndex: 0,
            content: "User prompt completed",
          },
        });
        yield* fake.emit({ type: "agent_settled" });
        const message = yield* takeEvent(
          (event) =>
            event.type === "message.updated" && event.message.text === "User prompt completed",
        );
        assert.isTrue(message.type === "message.updated" && message.message.runId !== null);
        yield* takeEvent((event) => event.type === "turn.terminal");
        let dispatched = false;
        yield* offer.dispatchIfCurrent!(
          Effect.sync(() => {
            dispatched = true;
          }),
        );
        assert.isFalse(dispatched);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "defers a wake's late settlement until the joined user prompt is acknowledged, aborted=%s",
    (aborted) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        yield* Queue.take(offers);
        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_settled", aborted });
        yield* fake.emit({
          type: "extension_ui_request",
          method: "notify",
          message: "Ordering barrier",
        });
        yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        );
        assert.equal(runtime.providerSession.status, "running");
        fake.queueState({ isStreaming: true });
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.takeRequest("get_state");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { aborted: false, resumes: false, expected: "completed" },
    { aborted: true, resumes: false, expected: "interrupted" },
    { aborted: true, resumes: true, expected: "completed" },
  ])(
    "settles a completed wake, aborted=$aborted, resumes=$resumes",
    ({ aborted, resumes, expected }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        yield* Queue.take(offers);
        yield* fake.emit({ type: "agent_settled", aborted });
        yield* takeEvent(
          (event) =>
            event.type === "provider_session.updated" && event.providerSession.status === "ready",
        );
        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread, "default", [], "/hello");
        yield* fake.takeRequest("prompt");
        if (resumes) yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        if (resumes) yield* fake.emit({ type: "agent_settled", aborted: false });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === expected);
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Stale continuation",
          undefined,
          2,
          THREAD_ID,
          true,
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.equal(
          fake.allRequests().filter((request) => request["type"] === "prompt").length,
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a pending wake on its thread and lets Stop retire its process", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
      );
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const otherThread = {
        ...providerThread,
        appThreadId: ThreadId.make("other-thread"),
        id: ProviderThreadId.make("other-provider-thread"),
      };
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime
        .resumeThread({ providerThread: otherThread })
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(reading);
      yield* fake.emit({ type: "agent_start" });
      const offer = yield* Queue.take(offers);
      yield* fake.resolveDeferredState(recordedIdleState("/fake/other-session.jsonl"));
      assert.equal((yield* Fiber.join(registering))._tag, "Failure");
      assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(otherThread));
      const failure = yield* runtime
        .resumeThread({ providerThread: otherThread })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterResumeThreadError");
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: ProviderTurnId.make("settled-turn"),
        requestRuntimeRestart: true,
      });
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "stopped",
      );
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      let dispatched = false;
      yield* offer.dispatchIfCurrent!(
        Effect.sync(() => {
          dispatched = true;
        }),
      );
      assert.isFalse(dispatched);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["archive", "stop", "transport death"] as const)(
    "retiring a wake by %s cancels visible dialogs and invalidates its offer",
    (retirement) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        const offer = yield* Queue.take(offers);
        yield* fake.emit({
          type: "extension_ui_request",
          id: "wake-dialog",
          method: "confirm",
          title: "Continue background work?",
        });
        const dialog = yield* takeEvent((event) => event.type === "runtime_request.updated");
        assert.isTrue(dialog.type === "runtime_request.updated");
        if (dialog.type !== "runtime_request.updated") return;
        assert.isNull(dialog.runtimeRequest.providerTurnId);
        if (retirement === "archive") yield* offer.clearIfCurrent!();
        else if (retirement === "stop") {
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: ProviderTurnId.make("settled-turn"),
            requestRuntimeRestart: true,
          });
        } else yield* fake.closeStdout;
        let requestCancelled = false;
        let nodeCancelled = false;
        let itemCancelled = false;
        yield* takeEvent((event) => {
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.id === dialog.runtimeRequest.id
          )
            requestCancelled = event.runtimeRequest.status === "cancelled";
          if (event.type === "node.updated" && event.node.id === dialog.runtimeRequest.nodeId)
            nodeCancelled = event.node.status === "cancelled";
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nodeId === dialog.runtimeRequest.nodeId
          )
            itemCancelled = event.turnItem.status === "cancelled";
          return (
            event.type === "provider_session.updated" &&
            event.providerSession.status ===
              (retirement === "transport death" ? "error" : "stopped")
          );
        });
        assert.isTrue(requestCancelled, "Retired wake left a pending runtime request");
        assert.isTrue(nodeCancelled);
        assert.isTrue(itemCancelled);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        let dispatched = false;
        yield* offer.dispatchIfCurrent!(
          Effect.sync(() => {
            dispatched = true;
          }),
        );
        assert.isFalse(dispatched);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops provider-initiated work that has no T3 turn owner", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });

      yield* fake.emit({ type: "agent_start" });

      const sessionError = yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "error",
      );
      assert.isTrue(
        sessionError.type === "provider_session.updated" &&
          sessionError.providerSession.lastError?.includes("invisible tool execution") === true,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["session", "process"] as const)("cleans up detached work on Pi %s exit", (exit) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const scopeStopped = yield* Deferred.make<void>();
      let processReleased = false;
      const stopped: Array<{ unit: string; processReleased: boolean }> = [];
      yield* Effect.gen(function* () {
        yield* openRuntime({
          ...fake,
          spawner: ChildProcessSpawner.make((command) =>
            Effect.acquireRelease(
              fake.spawner
                .spawn(command)
                .pipe(
                  Effect.map((child) =>
                    ChildProcessSpawner.makeHandle({ ...child, exitCode: Deferred.await(exited) }),
                  ),
                ),
              () =>
                Effect.sync(() => {
                  processReleased = true;
                }),
            ),
          ),
        });
        assert.deepStrictEqual(stopped, []);
        if (exit === "process") {
          // Stdout stays open as it would for a child holding the inherited pipe.
          yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(19));
          yield* Deferred.await(scopeStopped);
          assert.isFalse(processReleased);
        }
      }).pipe(
        Effect.scoped,
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "t3code-pi-test.scope" }),
          stop: (unit) =>
            Effect.sync(() => void stopped.push({ unit, processReleased })).pipe(
              Effect.andThen(Deferred.succeed(scopeStopped, undefined)),
              Effect.asVoid,
            ),
        }),
      );
      assert.deepStrictEqual(stopped, [
        { unit: "t3code-pi-test.scope", processReleased: exit === "session" },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ends the session as stopped when Pi exits while no turn is running", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const adapter = yield* makeAdapter(fake, "");
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const statuses: Array<{ status: string; lastError: string | null | undefined }> = [];
      const drained = yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.type === "provider_session.updated")
              statuses.push({
                status: event.providerSession.status,
                lastError: event.providerSession.lastError,
              });
          }),
        ),
        Effect.exit,
        Effect.forkScoped,
      );
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.closeStdout;
      const exit = yield* Fiber.join(drained);
      assert.isTrue(Exit.isSuccess(exit));
      assert.deepEqual(statuses.at(-1), { status: "stopped", lastError: null });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("counts a running Pi for port discovery until its session closes", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      let running = 0;
      yield* Effect.gen(function* () {
        const fake = yield* makeFakePi;
        yield* openRuntime(fake);
        assert.equal(running, 1);
      }).pipe(
        Effect.scoped,
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          trackAgent: () => {
            running += 1;
            return () => {
              running -= 1;
            };
          },
        }),
      );
      assert.equal(running, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("gives notify and extension-error items distinct ids in each thread", () =>
    Effect.gen(function* () {
      const itemIds = new Set<string>();
      for (const [threadId, extensionPath] of [
        [THREAD_ID, "/ext/a.ts"],
        [ThreadId.make("thread-pi-test-2"), "/ext/a/index.ts"],
      ] as const) {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake, "default", threadId);
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Hello pi",
          undefined,
          1,
          threadId,
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({
          type: "extension_ui_request",
          id: "ui-notify",
          method: "notify",
          message: "note",
        });
        yield* fake.emit({ type: "extension_error", extensionPath, error: "boom" });
        for (const prefix of ["notify:", "extension-error:"]) {
          const item = yield* takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId?.startsWith(prefix) === true,
          );
          if (item.type === "turn_item.updated") itemIds.add(item.turnItem.id);
          if (item.type === "turn_item.updated" && prefix === "extension-error:") {
            assert.equal(item.turnItem.title, "a");
          }
        }
      }
      assert.equal(itemIds.size, 4);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("injects the T3 MCP extension and bearer when a session exists", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-pi-mcp"),
        threadId: THREAD_ID,
        providerSessionId: "mcp-session-pi",
        providerInstanceId: PI_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-pi-token",
        browserToolsAvailable: true,
      });
      const fake = yield* makeFakePi;
      yield* openRuntime(fake);
      const spawn = fake.lastSpawn();
      assert.isTrue(spawn.args.includes("--extension"));
      const extensions = spawn.args.flatMap((arg, index) =>
        arg === "--extension" ? [spawn.args[index + 1]] : [],
      );
      assert.isFalse(spawn.args.includes("--no-extensions"));
      // A thread's long-lived process keeps Pi's startup model refresh unless the user opts out.
      assert.notInclude(spawn.args, "--offline");
      assert.isUndefined(spawn.env.PI_OFFLINE);
      assert.isTrue(extensions.some((path) => path?.endsWith("pi-t3-mcp-extension.ts")));
      assert.equal(spawn.env.T3_MCP_URL, "http://127.0.0.1:43123/mcp");
      assert.equal(spawn.env.T3_MCP_BEARER_TOKEN, "secret-pi-token");
      assert.equal(spawn.env.T3_PI_RUNTIME_MODE, "full-access");
      assert.equal(spawn.env.T3CODE_THREAD_ID, THREAD_ID);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "resumes a persisted session at spawn without replacing it or clearing model selection",
    () =>
      Effect.gen(function* () {
        const original = yield* openRuntime(yield* makeFakePi);
        const persisted = yield* original.runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          undefined,
          FAKE_SESSION_FILE,
        );
        const args = fake.lastSpawn().args;
        assert.include(args, "--session");
        assert.equal(args[args.indexOf("--session") + 1], FAKE_SESSION_FILE);
        assert.notInclude(args, "--no-session");
        assert.notInclude(args, "--no-extensions");
        assert.include(args, "--extension");

        // Startup extensions can hold Pi's first reply past the ordinary request deadline.
        const reading = yield* Deferred.make<void>();
        fake.deferNextState(reading);
        const registering = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection("default"),
            runtimePolicy,
            existingProviderThread: persisted,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        yield* TestClock.adjust(Duration.millis(16_820));
        yield* fake.resolveDeferredState({
          ...recordedIdleState(FAKE_SESSION_FILE.replace("/--workspace--/", "/--workspace--/./")),
        });
        const providerThread = yield* Fiber.join(registering);
        assert.equal(providerThread.id, persisted.id);
        assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
        yield* startTurn(runtime, providerThread, "anthropic/claude-sonnet");
        assert.equal((yield* fake.takeRequest("prompt"))["message"], "Hello pi");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        const resumed = yield* runtime.resumeThread({ providerThread });
        yield* startTurn(runtime, resumed, "anthropic/claude-sonnet", [], "Continue", undefined, 2);
        assert.equal((yield* fake.takeRequest("prompt"))["message"], "Continue");
        assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
        assert.equal(
          fake.allRequests().filter((request) => request.type === "set_model").length,
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("creates a fresh session when cold resume is bypassed before registration", () =>
    Effect.gen(function* () {
      const original = yield* openRuntime(yield* makeFakePi);
      const persisted = yield* original.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        undefined,
        undefined,
        FAKE_SESSION_FILE,
      );
      const fresh = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...persisted, nativeThreadRef: null },
      });
      assert.equal(fresh.id, persisted.id);
      assert.notEqual(fresh.nativeThreadRef?.nativeId, persisted.nativeThreadRef?.nativeId);
      assert.equal(
        fake.allRequests().filter((request) => request.type === "new_session").length,
        1,
      );
      assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reserves registration during its state read and releases it on interruption", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "anthropic/claude-sonnet");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");

      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      const overlappingTurn = yield* startTurn(runtime, providerThread).pipe(Effect.result);
      assert.equal(overlappingTurn._tag, "Failure", "A turn was accepted during registration");
      const overlappingResume = yield* runtime.resumeThread({ providerThread }).pipe(Effect.result);
      assert.equal(overlappingResume._tag, "Failure");
      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      const resumed = yield* Fiber.join(registering);

      const interruptedRead = yield* Deferred.make<void>();
      fake.deferNextState(interruptedRead);
      const interrupted = yield* runtime
        .resumeThread({ providerThread: resumed })
        .pipe(Effect.forkChild);
      yield* Deferred.await(interruptedRead);
      yield* Fiber.interrupt(interrupted);
      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      fake.failNextState();
      const failedRead = yield* runtime
        .resumeThread({ providerThread: resumed })
        .pipe(Effect.result);
      assert.equal(failedRead._tag, "Failure");

      yield* startTurn(runtime, resumed, "anthropic/claude-sonnet", [], "Continue", undefined, 2);
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Continue");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      assert.isFalse(fake.allRequests().some((request) => request.type === "switch_session"));
      assert.equal(fake.allRequests().filter((request) => request.type === "set_model").length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("respawns without the session when Pi exits on an unusable spawn session", () =>
    Effect.gen(function* () {
      const original = yield* openRuntime(yield* makeFakePi);
      const persisted = yield* original.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // A cleared ref takes the new_session path, which must also run the recovery.
      for (const providerThread of [persisted, { ...persisted, nativeThreadRef: null }]) {
        const failed = yield* makeFakePi;
        const replacement = yield* makeFakePi;
        // The transport fails stdin and events together; awaiting this orders registration after both.
        const transportDown = yield* Deferred.make<void>();
        let spawnCount = 0;
        const fake = {
          ...replacement,
          spawner: ChildProcessSpawner.make((command) => {
            spawnCount++;
            if (spawnCount > 1) return replacement.spawner.spawn(command);
            // Exits at once so the transport is already down before registration runs.
            return failed.spawner.spawn(command).pipe(
              Effect.map((child) =>
                ChildProcessSpawner.makeHandle({
                  ...child,
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(1),
                  }),
                  stdin: child.stdin.pipe(
                    Sink.ensuring(Deferred.succeed(transportDown, undefined)),
                  ),
                }),
              ),
            );
          }),
        };
        yield* failed.closeStdout;
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          undefined,
          FAKE_SESSION_FILE,
        );
        assert.include(failed.lastSpawn().args, "--session");
        yield* Deferred.await(transportDown);
        replacement.queueState({ sessionFile: "/fake/default-session.jsonl" });
        const resumed = yield* runtime.resumeThread({ providerThread });
        assert.equal(spawnCount, 2);
        assert.notInclude(replacement.lastSpawn().args, "--session");
        assert.include(replacement.lastSpawn().args, "--extension");
        const switched = replacement.allRequests().find((r) => r.type === "switch_session");
        if (providerThread.nativeThreadRef === null) {
          assert.isUndefined(switched);
          assert.notEqual(resumed.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
        } else {
          assert.equal(switched?.sessionPath, FAKE_SESSION_FILE);
          assert.equal(resumed.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
        }
        yield* startTurn(runtime, resumed);
        yield* replacement.takeRequest("prompt");
        yield* replacement.emit({ type: "agent_start" });
        yield* replacement.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects a resume while a turn is active", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const error = yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterResumeThreadError");
      assert.match(String(error.cause), /while a turn is active/);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("forks a resumed session recorded in another cwd into the runtime cwd", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fileSystem = yield* FileSystem.FileSystem;
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked-into-worktree.jsonl";
      const { runtime } = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, forkFake);
      // A relative --session-dir makes Pi report a cwd-relative file; another cwd must not reread it.
      fake.queueState({ sessionFile: ".pi-sessions/source.jsonl" });
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      assert.equal(
        providerThread.nativeThreadRef?.nativeId,
        (yield* Path.Path).resolve(host.paths.cwd, ".pi-sessions/source.jsonl"),
      );
      const dir = yield* fileSystem.makeTempDirectoryScoped();
      const sessionAt = (sessionCwd: string) =>
        Effect.gen(function* () {
          const file = `${dir}/${sessionCwd.length}.jsonl`;
          yield* fileSystem.writeFileString(
            file,
            `${JSON.stringify({ type: "session", version: 3, id: "s", cwd: sessionCwd })}\n{}\n`,
          );
          return {
            ...providerThread,
            nativeThreadRef: { driver: PI_PROVIDER, nativeId: file, strength: "strong" as const },
          };
        });
      const lastSwitch = () =>
        fake.allRequests().findLast((request) => request.type === "switch_session")?.sessionPath;

      const sameCwd = yield* sessionAt(host.paths.cwd);
      yield* runtime.resumeThread({ providerThread: sameCwd });
      assert.equal(lastSwitch(), sameCwd.nativeThreadRef?.nativeId);
      assert.isFalse(forkFake.allRequests().some((request) => request.type === "get_state"));

      const otherCwd = yield* sessionAt(`${host.paths.cwd}-original-checkout`);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: FAKE_SESSION_FILE });
      fake.queueState({ sessionFile: forkFile });
      const resumed = yield* runtime.resumeThread({ providerThread: otherCwd });
      const args = forkFake.lastSpawn().args;
      assert.equal(args[args.indexOf("--fork") + 1], otherCwd.nativeThreadRef?.nativeId);
      assert.equal(lastSwitch(), forkFile);
      assert.equal(resumed.nativeThreadRef?.nativeId, forkFile);

      // A cold start may attach only a session recorded in this cwd; others take the fork above.
      for (const thread of [sameCwd, otherCwd]) {
        const coldFake = yield* makeFakePi;
        yield* openRuntime(
          coldFake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          undefined,
          thread.nativeThreadRef?.nativeId,
        );
        const coldArgs = coldFake.lastSpawn().args;
        assert.equal(
          coldArgs.includes("--session") ? coldArgs[coldArgs.indexOf("--session") + 1] : undefined,
          thread === sameCwd ? sameCwd.nativeThreadRef?.nativeId : undefined,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("creates a distinct native session after a failed resume", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.vetoNextSwitch();
      const error = yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip);
      assert.match(String(error.cause), /cancelled the session switch/);
      const replacement = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      assert.equal(replacement.id, providerThread.id);
      assert.notEqual(
        replacement.nativeThreadRef?.nativeId,
        providerThread.nativeThreadRef?.nativeId,
      );
      assert.equal(
        fake.allRequests().filter((request) => request.type === "new_session").length,
        1,
      );
      yield* startTurn(runtime, replacement, "default");
      yield* fake.takeRequest("prompt");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["veto", "same identity"] as const)(
    "rejects a replacement with %s",
    (invalidReplacement) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        if (invalidReplacement === "veto") fake.vetoNextNewSession();
        else fake.queueState({ sessionFile: FAKE_SESSION_FILE });
        const error = yield* runtime
          .ensureThread({
            threadId: THREAD_ID,
            modelSelection: modelSelection("default"),
            runtimePolicy,
            existingProviderThread: { ...providerThread, nativeThreadRef: null },
          })
          .pipe(Effect.flip);
        assert.equal(error._tag, "ProviderAdapterEnsureThreadError");
        assert.match(
          String(error.cause),
          invalidReplacement === "veto" ? /cancelled/ : /distinct session/,
        );
        yield* startTurn(runtime, providerThread, "default").pipe(Effect.flip);
        assert.isFalse(fake.allRequests().some((request) => request.type === "prompt"));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reports resuming while Pi switches to the thread's session", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      yield* runtime.resumeThread({ providerThread });
      yield* fake.takeRequest("switch_session");
      const phases: Array<string | null> = [];
      for (let index = 0; index < 2; index += 1) {
        const event = yield* takeEvent(
          (candidate) => candidate.type === "provider_session.updated",
        );
        if (event.type === "provider_session.updated") {
          phases.push(event.providerSession.startupPhase ?? null);
        }
      }
      assert.deepEqual(phases, ["resume", null]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("retires an interrupted switch before accepting further requests", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.deferNextLifecycle("switch_session");
      const resumed = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      yield* fake.takeRequest("switch_session");
      yield* Fiber.interrupt(resumed);
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" && event.providerSession.status === "error",
      );
      yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: { ...providerThread, nativeThreadRef: null },
        })
        .pipe(Effect.flip);
      assert.isFalse(fake.allRequests().some((request) => request.type === "new_session"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("creates a fresh native session after a resume Pi rejects", () =>
    Effect.gen(function* () {
      // Pi rejects an unreadable session file; the adapter then terminates that Pi process.
      const failing = yield* makeFakePiWithResponses((request, response) =>
        Effect.succeed(
          request.type === "switch_session"
            ? {
                ...response,
                success: false,
                error: "Session file is not a valid pi session",
              }
            : response,
        ),
      );
      const replacement = yield* makeFakePi;
      let spawnCount = 0;
      const fake = {
        ...failing,
        spawner: ChildProcessSpawner.make((command) =>
          ++spawnCount === 1 ? failing.spawner.spawn(command) : replacement.spawner.spawn(command),
        ),
      };
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      failing.queueState({ sessionFile: "/fake/other-session.jsonl" });
      yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip);

      // The turn's recovery path starts the thread over in a new native session.
      const fresh = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: { ...providerThread, nativeThreadRef: null },
        })
        .pipe(Effect.result);
      assert.equal(
        fresh._tag === "Failure" ? String(fresh.failure.cause) : "succeeded",
        "succeeded",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not hold prompts for a replaced Pi's unfinished compaction", () =>
    Effect.gen(function* () {
      const failing = yield* makeFakePiWithResponses((request, response) =>
        Effect.succeed(
          request.type === "switch_session"
            ? { ...response, success: false, error: "Session file is not a valid pi session" }
            : response,
        ),
      );
      const replacement = yield* makeFakePi;
      let spawnCount = 0;
      const fake = {
        ...failing,
        spawner: ChildProcessSpawner.make((command) =>
          ++spawnCount === 1 ? failing.spawner.spawn(command) : replacement.spawner.spawn(command),
        ),
      };
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* failing.emit({ type: "compaction_start", reason: "manual" });
      // The dialog proves the pump observed compaction_start.
      yield* failing.emit({
        type: "extension_ui_request",
        id: "detached-compaction-dialog",
        method: "confirm",
        title: "Continue?",
      });
      yield* takeEvent((event) => event.type === "runtime_request.updated");
      failing.queueState({ sessionFile: "/fake/other-session.jsonl" });
      yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip);

      const fresh = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      yield* startTurn(runtime, fresh);
      yield* replacement.takeRequest("prompt");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("budgets legacy native history with Pi's selected model capacity", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueState({
        sessionFile: FAKE_SESSION_FILE,
        model: { provider: "anthropic", id: "large", contextWindow: 1_000_000 },
      });
      fake.queueModels([{ provider: "anthropic", id: "small", contextWindow: 32_000 }]);
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const budget = (model: string) =>
        handoffBudget({
          tokenCap: 16_000,
          userText: "$handoff",
          attachments: [],
          providerThread,
          nativeContextEstimate: 307_543,
          modelContextWindow: runtime.getModelContextWindow?.(modelSelection(model)),
        });
      assert.equal(budget("default"), 64_000);
      assert.equal(budget("anthropic/large"), 64_000);
      assert.equal(runtime.getModelContextWindow?.(modelSelection("anthropic/small")), 32_000);
      assert.equal(budget("anthropic/small"), 0);
      assert.isUndefined(runtime.getModelContextWindow?.(modelSelection("anthropic/unknown")));
      assert.isUndefined(
        runtime.getModelContextWindow?.({
          instanceId: ProviderInstanceId.make("other-pi"),
          model: "anthropic/large",
        }),
      );
      fake.queueState({
        sessionFile: "/fake/replacement.jsonl",
        model: { provider: "anthropic", id: "small", contextWindow: 32_000 },
      });
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      assert.equal(runtime.getModelContextWindow?.(modelSelection("default")), 32_000);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adopts the run's provider thread identity even when Pi starts slowly", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const now = yield* DateTime.now;
      const placeholder: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("thread:provider:pi:native-thread:pending:run:thread-pi-test:1"),
        driver: PI_PROVIDER,
        providerInstanceId: PI_INSTANCE_ID,
        providerSessionId: SESSION_ID,
        appThreadId: THREAD_ID,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: placeholder,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* TestClock.adjust("20 seconds");
      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      const providerThread = yield* Fiber.join(registering);
      assert.equal(providerThread.id, placeholder.id);
      assert.equal(providerThread.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      assert.isFalse(fake.allRequests().some((request) => request.type === "new_session"));
      const updated = yield* takeEvent((event) => event.type === "provider_thread.updated");
      assert.isTrue(
        updated.type === "provider_thread.updated" && updated.providerThread.id === placeholder.id,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("selects the provider and id Pi reported when either contains a slash", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const hub = "hub=https://hub.example:8318/v1";
      fake.queueModels([{ provider: "openrouter", id: "openrouter/auto" }]);
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });

      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "First",
        modelSelection("openrouter/openrouter/auto"),
      );
      const openRouterRequest = yield* fake.takeRequest("set_model");
      assert.deepEqual(
        { provider: openRouterRequest["provider"], modelId: openRouterRequest["modelId"] },
        { provider: "openrouter", modelId: "openrouter/auto" },
      );
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");

      // A provider registered after the session started, e.g. by an extension reload.
      fake.queueModels([
        { provider: "openrouter", id: "openrouter/auto" },
        { provider: hub, id: "claude-haiku-4-5" },
      ]);
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Second",
        modelSelection(`${hub}/claude-haiku-4-5`),
        2,
      );
      const hubRequest = yield* fake.takeRequest("set_model");
      assert.deepEqual(
        { provider: hubRequest["provider"], modelId: hubRequest["modelId"] },
        { provider: hub, modelId: "claude-haiku-4-5" },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["anthropic/model-b", "default"])(
    "preserves explicit thinking when switching models to %s in the same runtime",
    (targetModel) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        fake.queueState({
          model: { provider: "anthropic", id: "model-b" },
          thinkingLevel: "high",
          sessionFile: FAKE_SESSION_FILE,
        });
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const selection = (model: string): ModelSelection => ({
          instanceId: PI_INSTANCE_ID,
          model,
          options: [{ id: "thinking", value: "high" }],
        });

        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "First",
          selection("anthropic/model-a"),
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Second",
          selection(targetModel),
          2,
        );
        yield* fake.takeRequest("prompt");
        assert.deepEqual(fake.promptThinkingLevels, ["high", "high"]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("applies the selected service tier without changing thinking", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const turn = (text: string, serviceTier: string | undefined, ordinal: number) =>
        Effect.gen(function* () {
          yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            text,
            {
              instanceId: PI_INSTANCE_ID,
              model: "columbia-codex/gpt-6.1-sol",
              options: [
                { id: "thinking", value: "high" },
                ...(serviceTier === undefined ? [] : [{ id: "serviceTier", value: serviceTier }]),
              ],
            },
            ordinal,
          );
          while (String((yield* fake.takeRequest("prompt"))["message"]).startsWith("/")) {}
          yield* fake.emit({ type: "agent_start" });
          yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
          yield* fake.emit({ type: "agent_settled" });
          yield* takeEvent((event) => event.type === "turn.terminal");
        });

      yield* turn("Fast", "priority", 1);
      fake.reloadExtensions();
      yield* turn("Still fast", "priority", 2);
      yield* turn("Ultrafast", "ultrafast", 3);
      fake.omitPromptDisposition();
      yield* turn("Standard", "default", 4);
      yield* turn("Unset", undefined, 5);

      assert.deepEqual(fake.promptServiceTiers, ["priority", "priority", "ultrafast", null, null]);
      assert.deepEqual(fake.promptThinkingLevels, ["high", "high", "high", "high", "high"]);
      assert.deepEqual(
        fake
          .allRequests()
          .flatMap((request) =>
            String(request["message"]).startsWith(`/${PI_T3_SERVICE_TIER_COMMAND}`)
              ? [request["message"]]
              : [],
          ),
        [
          `/${PI_T3_SERVICE_TIER_COMMAND} priority`,
          `/${PI_T3_SERVICE_TIER_COMMAND} priority`,
          `/${PI_T3_SERVICE_TIER_COMMAND} ultrafast`,
          `/${PI_T3_SERVICE_TIER_COMMAND}`,
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("tracks the session file a user extension switches to during a turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      assert.equal(providerThread.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      const childFile = "/fake/extension-child.jsonl";

      // An extension command such as /handoff calls ctx.newSession(); later prompts go to its file.
      yield* startTurn(runtime, providerThread, "default", [], "/handoff", undefined, 1);
      yield* fake.takeRequest("prompt");
      fake.reloadExtensions(childFile);
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* takeEvent((event) => event.type === "turn.terminal");

      yield* startTurn(runtime, providerThread, "default", [], "prompt B", undefined, 2);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      const completed = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(
        completed.type === "provider_turn.updated"
          ? completed.providerTurn.nativeThreadRef?.nativeId
          : undefined,
        childFile,
      );
      const idle = yield* takeEvent(
        (event) =>
          event.type === "provider_thread.updated" && event.providerThread.status === "idle",
      );
      yield* takeEvent((event) => event.type === "turn.terminal");

      // The persisted ref is what a later resume passes to switch_session.
      assert.equal(
        idle.type === "provider_thread.updated"
          ? idle.providerThread.nativeThreadRef?.nativeId
          : undefined,
        childFile,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["abort", "runtime restart"] as const)(
    "keeps the extension's session file when its handoff turn is stopped (%s)",
    (stop) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread, "default", [], "/handoff");
        yield* fake.takeRequest("prompt");
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        if (running.type !== "provider_turn.updated") return yield* Effect.die("Missing turn");
        const childFile = "/fake/extension-child.jsonl";
        fake.reloadExtensions(childFile);
        fake.setStreaming(true);
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: running.providerTurn.id,
          requestRuntimeRestart: stop === "runtime restart",
        });
        if (stop === "abort") {
          fake.setStreaming(false);
          yield* fake.emit({ type: "agent_settled", aborted: true });
        }
        const idle = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.equal(
          terminal.type === "turn.terminal" ? terminal.status : undefined,
          "interrupted",
        );
        assert.equal(
          idle.type === "provider_thread.updated"
            ? idle.providerThread.nativeThreadRef?.nativeId
            : undefined,
          childFile,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Extensions such as pi-claude-code run `claude auth status` (allowed 20 s) inside set_model.
  it.effect("starts the turn when Pi answers set_model after a slow extension hook", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });

      fake.deferNextModelSelection();
      const starting = yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Hello pi",
        modelSelection("anthropic/claude-sonnet"),
      ).pipe(Effect.exit, Effect.forkChild);
      const modelRequest = yield* fake.takeRequest("set_model");
      yield* TestClock.adjust(Duration.seconds(20));
      yield* fake.emit({
        type: "response",
        id: modelRequest["id"],
        command: "set_model",
        success: true,
        data: { provider: "anthropic", id: "claude-sonnet" },
      });

      const started = yield* Fiber.join(starting);
      assert.equal(started._tag, "Success");
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Hello pi");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true, "previous"] as const)(
    "resets applied thinking when returning to Pi default (failed first restore: %s)",
    (failFirstRestore) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        fake.queueState({
          model: { provider: "xai", id: "grok-4.6" },
          thinkingLevel: "medium",
          sessionFile: FAKE_SESSION_FILE,
          sessionId: "abc",
        });
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });

        yield* startTurn(runtime, providerThread, "default", [], "Hello pi", {
          instanceId: PI_INSTANCE_ID,
          model: "anthropic/model-a",
          options: [{ id: "thinking", value: "high" }],
        });
        const modelRequest = yield* fake.takeRequest("set_model");
        assert.equal(modelRequest["provider"], "anthropic");
        assert.equal(modelRequest["modelId"], "model-a");
        const levelRequest = yield* fake.takeRequest("set_thinking_level");
        assert.equal(levelRequest["level"], "high");
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        if (failFirstRestore) {
          fake.failNextThinking();
          const result = yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            "Hello pi",
            {
              instanceId: PI_INSTANCE_ID,
              model: "default",
            },
            2,
          ).pipe(Effect.exit);
          assert.equal(result._tag, "Failure");
          yield* fake.takeRequest("set_model");
          yield* fake.takeRequest("set_thinking_level");
        }

        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "Hello pi",
          {
            instanceId: PI_INSTANCE_ID,
            model: failFirstRestore === "previous" ? "anthropic/model-a" : "default",
            ...(failFirstRestore === "previous"
              ? { options: [{ id: "thinking", value: "high" }] }
              : {}),
          },
          2,
        );
        yield* fake.takeRequest("prompt");
        assert.deepEqual(fake.promptThinkingLevels, [
          "high",
          failFirstRestore === "previous" ? "high" : "medium",
        ]);
        assert.deepEqual(fake.promptModels, [
          "anthropic/model-a",
          failFirstRestore === "previous" ? "anthropic/model-a" : "xai/grok-4.6",
        ]);
        const replayModel = fake
          .allRequests()
          .findLast((request) => request["type"] === "set_model")!;
        assert.equal(
          replayModel["provider"],
          failFirstRestore === "previous" ? "anthropic" : "xai",
        );
        assert.equal(
          replayModel["modelId"],
          failFirstRestore === "previous" ? "model-a" : "grok-4.6",
        );
        const resetLevel = fake
          .allRequests()
          .findLast((request) => request["type"] === "set_thinking_level")!;
        assert.equal(resetLevel["level"], failFirstRestore === "previous" ? "high" : "medium");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { historical: false, moved: false, split: false, label: "the latest turn" },
    { historical: true, moved: false, split: false, label: "a historical turn" },
    {
      historical: true,
      moved: true,
      split: false,
      label: "a historical turn after a session switch",
    },
    {
      historical: true,
      moved: true,
      split: true,
      label: "the last turn before a switch to a fresh session",
    },
  ])("natively forks $label into an independent session", ({ historical, moved, split }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked.jsonl";
      const { runtime, takeEvent } = yield* openRuntime(
        fake,
        "default",
        THREAD_ID,
        SESSION_ID,
        forkFake,
      );
      const source = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const freshSession = {
        driver: PI_PROVIDER,
        nativeId: "/fake/new-session.jsonl",
        strength: "strong",
      } as const;
      const turn = (ordinal: number): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: source.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef: { driver: PI_PROVIDER, nativeId: `u${ordinal}`, strength: "strong" },
        ...(split && ordinal === 2
          ? { nativeThreadRef: freshSession }
          : moved && source.nativeThreadRef !== null
            ? { nativeThreadRef: source.nativeThreadRef }
            : {}),
        ordinal,
        status: "completed",
        startedAt: null,
        completedAt: null,
      });
      yield* startTurn(runtime, source, "anthropic/claude-sonnet");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: FAKE_SESSION_FILE });
      fake.queueState({ sessionFile: forkFile });
      const target = ThreadId.make("fork-target");
      const forked = yield* runtime.forkThread({
        sourceProviderThread: moved ? { ...source, nativeThreadRef: freshSession } : source,
        sourceProviderTurns: historical ? [turn(1), turn(2)] : [turn(1)],
        providerTurnId: turn(1).id,
        targetThreadId: target,
      });
      assert.equal(forked.appThreadId, target);
      assert.equal(forked.nativeThreadRef?.nativeId, forkFile);
      assert.notEqual(forked.id, source.id);
      assert.equal(source.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      const args = forkFake.lastSpawn().args;
      assert.equal(args[args.indexOf("--fork") + 1], FAKE_SESSION_FILE);
      assert.include(args, "--no-extensions");
      assert.include(args, "--no-tools");
      assert.include(args, "--offline");
      assert.notInclude(args, "--no-session");
      assert.deepEqual(
        forkFake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId),
        historical && !split ? ["u2"] : [],
      );
      assert.isFalse(
        fake.allRequests().some((request) => request.type === "fork" || request.type === "clone"),
      );
      const adopted = { ...forked, id: ProviderThreadId.make("pending-fork-row") };
      yield* startTurn(
        runtime,
        adopted,
        "anthropic/claude-sonnet",
        [],
        "Continue",
        undefined,
        1,
        target,
      );
      yield* fake.takeRequest("prompt");
      assert.equal(fake.allRequests().filter((request) => request.type === "set_model").length, 2);
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      const updated = yield* takeEvent(
        (event) =>
          event.type === "provider_thread.updated" && event.providerThread.appThreadId === target,
      );
      assert.isTrue(
        updated.type === "provider_thread.updated" && updated.providerThread.id === adopted.id,
      );
      yield* takeEvent((event) => event.type === "turn.terminal");
      yield* runtime.resumeThread({ providerThread: adopted });
      assert.equal(
        fake.allRequests().findLast((request) => request.type === "switch_session")?.sessionPath,
        forkFile,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("recovers a historical Pi fork recorded before turns stored the session file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const oldFile = `${dir}/original.jsonl`;
      const unrelatedFile = `${dir}/unrelated.jsonl`;
      const currentFile = `${dir}/current.jsonl`;
      const header = { type: "session", version: 3 };
      const writeSession = (file: string, entries: ReadonlyArray<unknown>) =>
        fs.writeFileString(
          file,
          [header, ...entries].map((entry) => encodeJsonLine(entry)).join("\n") + "\n",
        );
      yield* writeSession(oldFile, UNCAPTURED_TURN_TREE.entries);
      yield* writeSession(unrelatedFile, [
        sessionMessage("u1", null, "user", 10),
        sessionMessage("u2", null, "user", 110),
      ]);
      yield* writeSession(currentFile, [sessionMessage("new", null, "user", 120)]);

      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, forkFake);
      const source = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const forkFile = `${dir}/forked.jsonl`;
      forkFake.failNextFork();
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: forkFile });
      const [target, boundary] = uncapturedTurns(source.id, {
        startedAt: 100,
        completedAt: 145,
      });
      if (target === undefined || boundary === undefined) throw new Error("missing fork turns");
      const forked = yield* runtime.forkThread({
        sourceProviderThread: {
          ...source,
          nativeThreadRef: { driver: PI_PROVIDER, nativeId: currentFile, strength: "strong" },
        },
        sourceProviderTurns: [
          target,
          {
            ...boundary,
            nativeTurnRef: { driver: PI_PROVIDER, nativeId: "u2", strength: "strong" },
          },
        ],
        providerTurnId: target.id,
        targetThreadId: ThreadId.make("fork-target"),
      });
      const args = forkFake.lastSpawn().args;
      assert.equal(args[args.indexOf("--fork") + 1], oldFile);
      assert.equal(forked.nativeThreadRef?.nativeId, forkFile);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("natively forks before a turn whose start entry was never captured", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked.jsonl";
      const { runtime } = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, forkFake);
      const source = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const forkAtFirst = (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) =>
        runtime.forkThread({
          sourceProviderThread: source,
          sourceProviderTurns: turns,
          providerTurnId: turns[0]!.id,
          targetThreadId: ThreadId.make("fork-target"),
        });
      const forkedEntries = () =>
        forkFake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId);

      // A later prompt cannot stand in for a cancelled turn that ended before it landed.
      forkFake.queueEntries(UNCAPTURED_TURN_TREE);
      const unresolved = yield* forkAtFirst(
        uncapturedTurns(source.id, { startedAt: 60, completedAt: 100 }),
      ).pipe(Effect.result);
      assert.deepEqual(forkedEntries(), []);
      assert.equal(unresolved._tag, "Failure");

      forkFake.queueEntries(UNCAPTURED_TURN_TREE);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: forkFile });
      const forked = yield* forkAtFirst(
        uncapturedTurns(source.id, { startedAt: 100, completedAt: 200 }),
      );
      assert.equal(forked.nativeThreadRef?.nativeId, forkFile);
      assert.deepEqual(forkedEntries(), ["u2"]);
      assert.isFalse(fake.allRequests().some((request) => request.type === "fork"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("natively forks before a running turn whose start entry was not captured yet", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked.jsonl";
      const { runtime } = yield* openRuntime(fake, "default", THREAD_ID, SESSION_ID, forkFake);
      const source = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      // Turn 2 is still in flight, so it has no end to bound the session-tree search.
      const turns = uncapturedTurns(source.id, { startedAt: 100, completedAt: 200 }).map((turn) =>
        turn.ordinal === 2 ? { ...turn, status: "running" as const, completedAt: null } : turn,
      );
      forkFake.queueEntries(UNCAPTURED_TURN_TREE);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: forkFile });

      const result = yield* runtime
        .forkThread({
          sourceProviderThread: source,
          sourceProviderTurns: turns,
          providerTurnId: turns[0]!.id,
          targetThreadId: ThreadId.make("fork-target"),
        })
        .pipe(Effect.exit);
      assert.isTrue(
        Exit.isSuccess(result),
        `forking turn 1 while turn 2 runs must locate turn 2's prompt in the session tree, got: ${
          Exit.isFailure(result) ? Cause.pretty(result.cause) : ""
        }`,
      );
      if (!Exit.isSuccess(result)) return;
      assert.equal(result.value.nativeThreadRef?.nativeId, forkFile);

      const forkedEntries = forkFake
        .allRequests()
        .filter((request) => request.type === "fork")
        .map((request) => request.entryId);
      // Pi keeps only the fork entry's ancestors, so u2 (not steer2) drops all of turn 2.
      assert.deepEqual(forkedEntries, ["u2"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("presents explicitly namespaced MCP extension tools", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      for (const type of ["tool_execution_start", "tool_execution_end"]) {
        yield* fake.emit({
          type,
          toolCallId: "weather-call",
          toolName: "mcp__weather__get_weather",
          args: { city: "Berlin" },
          result: { content: [{ type: "text", text: "Sunny" }] },
          isError: false,
        });
        const event = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
          return yield* Effect.die("Expected an MCP tool item");
        assert.equal(event.turnItem.title, "get weather");
        assert.equal(
          event.turnItem.status,
          type === "tool_execution_start" ? "running" : "completed",
        );
        assert.deepEqual(event.turnItem.toolSource, {
          key: "mcp:weather",
          name: "weather",
          kind: "integration",
        });
        assert.deepEqual(event.turnItem.input, { city: "Berlin" });
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("nests tools called through another tool under their caller", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const takeToolEvents = Effect.fnUntraced(function* (toolCallId: string) {
        const node = yield* takeEvent(
          (event) =>
            event.type === "node.updated" && event.node.nativeItemRef?.nativeId === toolCallId,
        );
        const item = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === toolCallId,
        );
        if (node.type !== "node.updated" || item.type !== "turn_item.updated")
          return yield* Effect.die("Expected tool node and item events");
        return { node: node.node, item: item.turnItem };
      });

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_code",
        toolName: "codemode",
        args: { code: "await read({ path: 'a.ts' })" },
      });
      const caller = yield* takeToolEvents("call_code");
      assert.equal(caller.node.parentNodeId, caller.node.rootNodeId);
      assert.isNull(caller.item.parentItemId);

      // Pi tags every phase, so an update that arrives before its start still nests.
      const phases = [
        { type: "tool_execution_update", partialResult: { content: [] }, status: "running" },
        { type: "tool_execution_start", args: { path: "a.ts" }, status: "running" },
        {
          type: "tool_execution_end",
          isError: true,
          result: { content: [{ type: "text", text: "ENOENT" }] },
          status: "failed",
        },
      ] as const;
      for (const { status, ...phase } of phases) {
        yield* fake.emit({
          ...phase,
          toolCallId: "call_code/1",
          toolName: "read",
          parentToolCallId: "call_code",
        });
        const nested = yield* takeToolEvents("call_code/1");
        assert.equal(nested.node.status, status);
        assert.equal(nested.node.parentNodeId, caller.node.id);
        assert.equal(nested.item.parentItemId, caller.item.id);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("settles nested tool calls that finish after their turn settles", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const takeToolEvents = Effect.fnUntraced(function* (toolCallId: string) {
        const node = yield* takeEvent(
          (event) =>
            event.type === "node.updated" && event.node.nativeItemRef?.nativeId === toolCallId,
        );
        const item = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === toolCallId,
        );
        if (node.type !== "node.updated" || item.type !== "turn_item.updated")
          return yield* Effect.die("Expected tool node and item events");
        return { node: node.node, item: item.turnItem };
      });

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_code",
        toolName: "codemode",
        args: { code: 'background("audit", () => tools.subagent({ prompt: "check" }))' },
      });
      const caller = yield* takeToolEvents("call_code");

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_code/1",
        toolName: "subagent",
        parentToolCallId: "call_code",
        args: { prompt: "check" },
      });
      const started = yield* takeToolEvents("call_code/1");
      assert.equal(started.item.status, "running");
      // While turn 1 is still active, an in-turn tool is not yet outlived background work.
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);

      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_code",
        toolName: "codemode",
        isError: false,
        result: { content: [{ type: "text", text: "Script completed" }] },
      });
      yield* takeToolEvents("call_code");

      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");

      const otherThread = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(otherThread));

      yield* fake.emit({
        type: "tool_execution_update",
        toolCallId: "call_code/1",
        toolName: "subagent",
        parentToolCallId: "call_code",
        partialResult: { content: [{ type: "text", text: "halfway" }] },
      });
      const updated = yield* takeToolEvents("call_code/1");
      assert.equal(updated.item.status, "running");
      assert.equal(updated.item.runId, started.item.runId);
      assert.equal(updated.item.providerTurnId, started.item.providerTurnId);

      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_code/1",
        toolName: "subagent",
        parentToolCallId: "call_code",
        isError: false,
        result: { content: [{ type: "text", text: "all good" }] },
      });
      const finished = yield* takeToolEvents("call_code/1");
      assert.equal(finished.node.status, "completed");
      assert.equal(finished.item.status, "completed");
      assert.equal(finished.item.id, started.item.id);
      assert.equal(finished.item.runId, started.item.runId);
      assert.equal(finished.item.providerTurnId, started.item.providerTurnId);
      assert.equal(finished.item.parentItemId, caller.item.id);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "routes late tool_execution_end to its originating turn during a buffered wake or newer turn",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "default",
          THREAD_ID,
          SESSION_ID,
          undefined,
          {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
        );
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const takeToolItem = (toolCallId: string) =>
          takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === toolCallId,
          ).pipe(
            Effect.flatMap((event) =>
              event.type === "turn_item.updated"
                ? Effect.succeed(event.turnItem)
                : Effect.die("Expected turn_item.updated"),
            ),
          );

        yield* startTurn(runtime, providerThread, "default", [], "first", undefined, 1);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "call_code",
          toolName: "codemode",
          args: { code: "background()" },
        });
        yield* takeToolItem("call_code");
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "call_code/1",
          toolName: "subagent",
          parentToolCallId: "call_code",
          args: { prompt: "one" },
        });
        const firstStarted = yield* takeToolItem("call_code/1");
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "call_code/2",
          toolName: "subagent",
          parentToolCallId: "call_code",
          args: { prompt: "two" },
        });
        const secondStarted = yield* takeToolItem("call_code/2");
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "call_code",
          toolName: "codemode",
          isError: false,
          result: { content: [{ type: "text", text: "ok" }] },
        });
        yield* takeToolItem("call_code");
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        // A native wake begins buffering before the second turn adopts it.
        yield* fake.emit({ type: "agent_start" });
        const offer = yield* Queue.take(offers);
        assert.equal(offer.delivery, "adapter_buffered");

        // call_code/1 finishes while pendingWake is buffered: it must settle immediately on turn 1.
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "call_code/1",
          toolName: "subagent",
          parentToolCallId: "call_code",
          isError: false,
          result: { content: [{ type: "text", text: "done 1" }] },
        });
        const firstFinished = yield* takeToolItem("call_code/1");
        assert.equal(firstFinished.status, "completed");
        assert.equal(firstFinished.runId, firstStarted.runId);
        assert.equal(firstFinished.providerTurnId, firstStarted.providerTurnId);

        // Now turn 2 adopts the wake; call_code/2 finishing during turn 2 must still settle on turn 1.
        yield* offer.dispatchIfCurrent!(Effect.void);
        yield* startTurn(
          runtime,
          providerThread,
          "default",
          [],
          "wake",
          undefined,
          2,
          THREAD_ID,
          true,
        );
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "call_code/2",
          toolName: "subagent",
          parentToolCallId: "call_code",
          isError: false,
          result: { content: [{ type: "text", text: "done 2" }] },
        });
        const secondFinished = yield* takeToolItem("call_code/2");
        assert.equal(secondFinished.status, "completed");
        assert.equal(secondFinished.runId, secondStarted.runId);
        assert.equal(secondFinished.providerTurnId, secondStarted.providerTurnId);

        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps native and MCP images available to the shared asset reader with typed results",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        const image = {
          type: "image",
          mimeType: "image/png",
          data: Buffer.alloc(64 * 1024, 0x61).toString("base64"),
        };
        const note = "Read image file [image/png]";
        const content = [{ type: "text", text: note }, image];
        const structured = { count: 2, ready: true, paths: ["one.png", "two.png"] };
        const scriptResult = { content, structuredContent: { threadId: "child-thread" } };
        const cases = [
          {
            toolName: "read",
            args: { path: "@/workspace/screens/shot.png" },
            result: { content, structuredContent: { ...image, note } },
            expected: { content },
          },
          {
            toolName: "image_generate",
            result: { content, structuredContent: structured },
            expected: { content, structuredContent: structured },
          },
          {
            toolName: "mcp__t3-code__preview_snapshot",
            result: {
              content,
              structuredContent: scriptResult,
              details: { server: "t3-code", tool: "preview_snapshot" },
            },
            expected: { content, structuredContent: { threadId: "child-thread" } },
          },
          {
            toolName: "structured_tool",
            result: { content: [], structuredContent: [false, 2, null, { ready: true }] },
            expected: { content: [], structuredContent: [false, 2, null, { ready: true }] },
          },
          {
            toolName: "mcp__custom__extension",
            result: { content, structuredContent: { content: ["domain content"], ready: true } },
            expected: { content, structuredContent: { content: ["domain content"], ready: true } },
          },
          {
            toolName: "mcp__t3-code__preview_snapshot",
            result: {
              content: [
                { type: "text", text: "first" },
                { type: "text", text: "second" },
              ],
              structuredContent: {
                content: [
                  { type: "text", text: "first" },
                  { type: "text", text: "second" },
                ],
              },
              details: { server: "t3-code", tool: "preview_snapshot" },
            },
            expected: {
              content: [
                { type: "text", text: "first" },
                { type: "text", text: "second" },
              ],
            },
          },
        ];
        for (const [index, test] of cases.entries()) {
          for (const phase of ["update", "end"] as const) {
            yield* fake.emit({
              type: `tool_execution_${phase}`,
              toolCallId: `image-${index}`,
              toolName: test.toolName,
              ...("args" in test ? { args: test.args } : {}),
              ...(phase === "end" ? { result: test.result } : { partialResult: test.result }),
              isError: false,
            });
            const event = yield* takeEvent(
              (event) =>
                event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
            );
            if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
              return yield* Effect.die("Expected an image tool item");
            assert.equal(event.turnItem.status, phase === "end" ? "completed" : "running");
            assert.deepEqual(event.turnItem.output, test.expected);
            assert.deepEqual(
              toolOutputImages(event.turnItem.output),
              test.expected.content.some((block) => block.type === "image")
                ? [{ mimeType: "image/png", data: image.data }]
                : [],
            );
            if (index === 0) {
              assert.equal(turnItemOutputText(event.turnItem), note);
              assert.equal(event.turnItem.viewedImagePath, "/workspace/screens/shot.png");
            }
            if (index === 5) assert.equal(turnItemOutputText(event.turnItem), "first\nsecond");
            if (index === 2) {
              assert.deepEqual(compactDynamicToolOutput(event.turnItem.output), {
                threadId: "child-thread",
              });
              assert.equal(JSON.stringify(event.turnItem.output).split(image.data).length - 1, 1);
            }
          }
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "keeps large tool text readable, drops identical read mirrors, and bounds structured values",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        const text = "hello\nworld\n" + "🙂".repeat(40_000);
        const content = [{ type: "text", text }];
        const cases = [
          { content, structuredContent: text },
          { content, structuredContent: { oversized: "x".repeat(128 * 1024) } },
          { content, structuredContent: Array.from({ length: 10_000 }, () => 1) },
          {
            content,
            structuredContent: Array.from({ length: 40 }).reduce<unknown>(
              (nested) => ({ nested }),
              null,
            ),
          },
        ];
        for (const [index, result] of cases.entries()) {
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: `structured-${index}`,
            toolName: "read",
            result,
            isError: true,
          });
          const event = yield* takeEvent(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
          );
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
            return yield* Effect.die("Expected a tool item");
          assert.equal(event.turnItem.status, "failed");
          assert.notProperty(event.turnItem.output, "structuredContent");
          const displayed = turnItemOutputText(event.turnItem);
          if (index === 0) {
            assert.equal(event.turnItem.output, text);
            assert.equal(displayed, text);
          } else {
            assert.equal(
              displayed,
              text + "\nStructured output omitted because it exceeds the stored result limit.",
            );
            assert.deepEqual(Object.keys(event.turnItem.output as object), ["content"]);
          }
        }
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "distinct-metadata",
          toolName: "read",
          result: { content, structuredContent: { path: "read.ts", ready: true } },
        });
        const event = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
          return yield* Effect.die("Expected a tool item");
        assert.deepEqual(event.turnItem.output, {
          content,
          structuredContent: { path: "read.ts", ready: true },
        });
        assert.equal(turnItemOutputText(event.turnItem), text);
        const note = "Read image file [image/png]";
        const image = { type: "image", data: "AAAA", mimeType: "image/png" };
        const imageContent = [{ type: "text", text: note }, image];
        for (const structuredContent of [
          { ...image, note, width: 1200 },
          { ...image, note: "A distinct note" },
          { ...image, note, data: "AQID" },
        ]) {
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: "distinct-image-metadata",
            toolName: "read",
            result: { content: imageContent, structuredContent },
          });
          const event = yield* takeEvent(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
          );
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
            return yield* Effect.die("Expected a read image tool item");
          assert.deepEqual(event.turnItem.output, { content: imageContent, structuredContent });
          assert.equal(
            turnItemOutputText(event.turnItem),
            JSON.stringify(structuredContent, null, 2),
          );
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "delivers realistic MCP screenshots through the bridge, JSONL transport, and adapter",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        for (const size of [3.25 * 1024 * 1024, 10 * 1024 * 1024]) {
          const pixels = Buffer.alloc(size, 0x61);
          const data = pixels.toString("base64");
          const content = [
            { type: "text", text: "Screenshot captured" },
            { type: "image", data, mimeType: "image/png" },
          ];
          const metadata = { screenshot: { width: 1200, height: 800 }, ready: true };
          const bridge = yield* Effect.promise(() =>
            loadMcpBridge({ modern: true, result: { content, structuredContent: metadata } }),
          );
          const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!;
          const result = yield* Effect.promise(() => tool.execute("screenshot", {}));
          assert.deepEqual(result.structuredContent, { content, structuredContent: metadata });
          yield* fake.emit(
            {
              type: "tool_execution_end",
              toolCallId: "screenshot",
              toolName: tool.name,
              result,
              isError: false,
            },
            64 * 1024,
          );
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: "after-screenshot",
            toolName: "marker",
            result: { content: [{ type: "text", text: "after" }] },
          });
          const event = yield* takeEvent(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
          );
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool")
            return yield* Effect.die("Expected a screenshot tool item");
          assert.equal(event.turnItem.toolName, tool.name);
          assert.equal(event.turnItem.status, "completed");
          assert.deepEqual(event.turnItem.output, { content, structuredContent: metadata });
          assert.equal(turnItemOutputText(event.turnItem), JSON.stringify(metadata, null, 2));
          const image = toolOutputImages(event.turnItem.output)[0];
          assert.equal(image?.mimeType, "image/png");
          assert.deepEqual(Buffer.from(image!.data!, "base64"), pixels);
          yield* takeEvent(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.toolName === "marker",
          );
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("observes official subagent results without inventing child threads", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "tool_execution_update",
        toolCallId: "call_sub",
        toolName: "subagent",
        partialResult: {
          content: [{ type: "text", text: "(running...)" }],
          details: {
            mode: "single",
            results: [
              {
                agent: "scout",
                task: "map the repo",
                exitCode: 0,
                stderr: "",
                sessionFile: "/ignored/custom-extension-session.jsonl",
                messages: [
                  { role: "assistant", content: [{ type: "text", text: "scanning files" }] },
                ],
              },
            ],
          },
        },
      });
      const running = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      assert.isTrue(
        running.type === "subagent.updated" &&
          running.subagent.title === "scout" &&
          running.subagent.prompt === "map the repo" &&
          running.subagent.progress === "scanning files" &&
          running.subagent.childThreadId === null,
      );

      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_sub",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "done" }],
          details: {
            mode: "single",
            results: [
              {
                agent: "scout",
                task: "map the repo",
                exitCode: 0,
                stopReason: "stop",
                stderr: "",
                messages: [
                  { role: "assistant", content: [{ type: "text", text: "repo has one file" }] },
                ],
              },
            ],
          },
        },
      });
      const doneCard = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isTrue(
        doneCard.type === "subagent.updated" &&
          doneCard.subagent.result === "repo has one file" &&
          doneCard.subagent.childThreadId === null,
      );
      const subagentItem = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status === "completed",
      );
      assert.isTrue(
        subagentItem.type === "turn_item.updated" &&
          subagentItem.turnItem.type === "subagent" &&
          subagentItem.turnItem.childThreadId === null,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("fails a subagent whose launch the provider refuses", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      // Frames as pi 1.8.0 with pi-subagents 0.90.0 sent them when OpenRouter refused the
      // subagent's key for being over its spend limit, cut to the fields that carry state.
      const providerError =
        '403 {"type":"error","error":{"type":"permission_error","message":"Key limit exceeded (total limit)."}}';
      const call = {
        toolCallId: "tool_subagent_refused",
        toolName: "subagent",
        args: { agent: "main-reviewer", async: false, task: "Reply with the word ready." },
      };
      const member = {
        index: 0,
        agent: "main-reviewer",
        task: "Reply with the word ready.",
        model: "openrouter/anthropic/claude-opus-5.5:high",
      };
      yield* fake.emit({
        type: "tool_execution_update",
        ...call,
        partialResult: {
          content: [{ type: "text", text: "(running...)" }],
          details: { mode: "single", context: "fresh", results: [{ ...member, exitCode: 0 }] },
        },
      });
      const running = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      // The member's last update carries the error without `finished`, so it still reads running.
      yield* fake.emit({
        type: "tool_execution_update",
        ...call,
        partialResult: {
          content: [{ type: "text", text: providerError }],
          details: {
            mode: "single",
            context: "fresh",
            results: [{ ...member, exitCode: 1, error: providerError }],
          },
        },
      });
      // Pi answers a tool that throws with the message alone: `details` is empty.
      const toolError = `Run fan-out: 1/64 used, 63 remaining\n${providerError}`;
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        isError: true,
        durationMs: 871,
        result: { content: [{ type: "text", text: toolError }], details: {} },
      });
      const failed = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status !== "running",
      );
      assert.isTrue(
        running.type === "subagent.updated" &&
          failed.type === "subagent.updated" &&
          failed.subagent.id === running.subagent.id &&
          failed.subagent.title === "main-reviewer" &&
          failed.subagent.status === "failed" &&
          failed.subagent.result === toolError &&
          failed.subagent.completedAt !== null,
      );
      const failedItem = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status !== "running",
      );
      assert.isTrue(
        failedItem.type === "turn_item.updated" &&
          failedItem.turnItem.type === "subagent" &&
          failedItem.turnItem.status === "failed" &&
          failedItem.turnItem.result === toolError,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows the members of an async pi-subagents workflow as running subagents", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      // Frames as pi-subagents 0.88.1 sends them for an async `runs.all([alpha, beta])` workflow.
      const step = (key: string, state: string) => ({
        id: key,
        kind: "step",
        label: key,
        state,
        startedAt: 1_000,
        updatedAt: 2_000,
        activity: { currentTool: "bash", turnCount: 1, toolCount: 1 },
        agent: "scout",
        model: "anthropic/claude-haiku-5-5",
      });
      const emitSnapshot = (state: string, alpha: string, beta: string) =>
        fake.emit({
          type: "extension_ui_request",
          id: `widget-${state}`,
          method: "setWidget",
          widgetKey: "subagent-async",
          widgetLines: [
            `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
              kind: "pi-subagents.async-status-snapshot",
              version: 1,
              generatedAt: 2_000,
              runs: [
                {
                  id: "wf-1",
                  kind: "workflow",
                  label: "scout, scout",
                  state,
                  startedAt: 1_000,
                  updatedAt: 2_000,
                  children: [step("alpha", alpha), step("beta", beta)],
                },
              ],
            })}`,
          ],
        });
      const collect = (marker: string) =>
        Effect.gen(function* () {
          yield* fake.emit({
            type: "tool_execution_end",
            toolCallId: marker,
            toolName: marker,
            result: { content: [{ type: "text", text: "after" }] },
          });
          const statuses = new Map<string, string>();
          const pending: Array<boolean> = [];
          while (true) {
            const event = yield* takeEvent(
              (event) =>
                event.type === "subagent.updated" ||
                event.type === "background_work.updated" ||
                (event.type === "turn_item.updated" &&
                  event.turnItem.type === "dynamic_tool" &&
                  event.turnItem.toolName === marker),
            );
            if (event.type === "background_work.updated") pending.push(event.pending);
            else if (event.type === "subagent.updated")
              statuses.set(event.subagent.id, event.subagent.status);
            else break;
          }
          return { statuses: [...statuses.values()].toSorted(), pending };
        });
      // The launch snapshot precedes the tool result that names the run.
      yield* emitSnapshot("running", "running", "running");
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_wf",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "Async workflow started: wf-1" }],
          details: {
            mode: "workflow",
            runId: "wf-1",
            asyncId: "wf-1",
            results: [],
            workflowChildren: {
              version: 1,
              parentToolCallId: "call_wf",
              workflowRunId: "wf-1",
              inventoryComplete: false,
              workflowState: "running",
              children: [],
            },
          },
        },
      });
      assert.deepEqual(yield* collect("marker-1"), {
        statuses: ["running", "running"],
        pending: [true],
      });
      // The run dies with the Pi process, so an idle release must wait for it.
      const otherThread = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!(otherThread, { includeSubagents: true }),
      );
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      // pi-subagents can mark the run settled one snapshot before the member that ran last.
      yield* emitSnapshot("failed", "running", "failed");
      yield* emitSnapshot("failed", "complete", "failed");
      assert.deepEqual(yield* collect("marker-2"), {
        statuses: ["completed", "failed"],
        pending: [false],
      });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reports that a Pi workflow continues after its coordinator fails", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "extension_ui_request",
        method: "setWidget",
        widgetKey: "subagent-async",
        widgetLines: [
          `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
            kind: "pi-subagents.async-status-snapshot",
            version: 1,
            runs: [
              {
                id: "wf-1",
                kind: "workflow",
                state: "running",
                children: [{ id: "alpha", kind: "step", agent: "scout", state: "running" }],
              },
            ],
          })}`,
        ],
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_wf",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "Async workflow started: wf-1" }],
          details: { mode: "workflow", runId: "wf-1", asyncId: "wf-1", results: [] },
        },
      });
      const running = yield* takeEvent((event) => event.type === "subagent.updated");
      assert.isTrue(running.type === "subagent.updated" && running.subagent.status === "running");

      yield* fake.emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "Rate limited" },
      });
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(
        terminal.type === "turn.terminal" &&
          terminal.status === "failed" &&
          terminal.childTurnsContinue === true,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const settleAsyncRunAfterTurn = Effect.fnUntraced(function* (
    fake: FakePi,
    continuationRequests?: PiAdapterV2Options["continuationRequests"],
  ) {
    const { runtime, takeEvent } = yield* openRuntime(
      fake,
      "default",
      THREAD_ID,
      SESSION_ID,
      undefined,
      continuationRequests,
    );
    const providerThread = yield* runtime.ensureThread({
      threadId: THREAD_ID,
      modelSelection: modelSelection("default"),
      runtimePolicy,
    });
    yield* startTurn(runtime, providerThread);
    yield* fake.takeRequest("prompt");
    yield* fake.emit({ type: "agent_start" });
    const emitSnapshot = (state: string) =>
      fake.emit({
        type: "extension_ui_request",
        id: `widget-${state}`,
        method: "setWidget",
        widgetKey: "subagent-async",
        widgetLines: [
          `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
            kind: "pi-subagents.async-status-snapshot",
            version: 1,
            generatedAt: 2_000,
            runs: [
              {
                id: "run-1",
                kind: "single",
                state,
                children: [{ id: "step-1", kind: "step", state, agent: "delegate" }],
              },
            ],
          })}`,
        ],
      });
    yield* emitSnapshot("running");
    yield* fake.emit({
      type: "tool_execution_end",
      toolCallId: "call_async",
      toolName: "subagent",
      isError: false,
      result: {
        content: [{ type: "text", text: "Async run started: run-1" }],
        details: { asyncId: "run-1", results: [] },
      },
    });
    const started = yield* takeEvent((event) => event.type === "background_work.updated");
    assert.isTrue(started.type === "background_work.updated" && started.pending);
    yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
    yield* fake.emit({ type: "agent_settled" });
    yield* takeEvent((event) => event.type === "turn.terminal");
    yield* emitSnapshot("complete");
    return { runtime, takeEvent };
  });

  it.effect("keeps an idle session's settled async run pending until Pi's completion wake", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const offers =
        yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { runtime, takeEvent } = yield* settleAsyncRunAfterTurn(fake, {
        offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
      });
      // pi-subagents delivers the result to an idle parent as a wake shortly after it settles.
      yield* fake.emit({ type: "agent_start" });
      const offer = yield* Queue.take(offers);
      const next = yield* takeEvent(
        (event) =>
          event.type === "background_work.updated" ||
          (event.type === "provider_session.updated" && event.providerSession.status === "running"),
      );
      assert.equal(next.type, "provider_session.updated", "released before the wake started");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* offer.dispatchIfCurrent!(Effect.void);
      const released = yield* takeEvent((event) => event.type === "background_work.updated");
      assert.isTrue(released.type === "background_work.updated" && !released.pending);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("releases a settled async run when Pi never wakes the idle session", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* settleAsyncRunAfterTurn(fake);
      // Pi events are handled in order, so this status shows the snapshot was handled.
      yield* fake.emit({
        type: "extension_ui_request",
        id: "status-barrier",
        method: "setStatus",
        statusKey: "barrier",
        statusText: "done",
      });
      yield* takeEvent(
        (event) =>
          event.type === "provider_session.updated" &&
          (event.providerSession.extensionStatuses ?? []).some(
            (status) => status.key === "barrier",
          ),
      );
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* TestClock.adjust(Duration.seconds(5));
      const released = yield* takeEvent((event) => event.type === "background_work.updated");
      assert.isTrue(released.type === "background_work.updated" && !released.pending);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("persists edit patches and write content on file change items", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const patch = "--- @a.ts\n+++ @a.ts\n@@ -1 +1 @@\n-old\n+new\n";
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_edit",
        toolName: "edit",
        args: { path: "@a.ts", edits: [{ oldText: "old", newText: "new" }] },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_edit",
        toolName: "edit",
        isError: false,
        result: {
          content: [{ type: "text", text: "Successfully replaced 1 block(s) in @a.ts." }],
          details: { diff: "-1 old\n+1 new", patch, firstChangedLine: 1 },
        },
      });
      const edit = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "completed",
      );
      assert.isTrue(
        edit.type === "turn_item.updated" &&
          edit.turnItem.type === "file_change" &&
          edit.turnItem.fileName === "a.ts" &&
          edit.turnItem.diffStr === "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      );

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_write",
        toolName: "write",
        args: { path: "@@b.ts", content: "export {};\n" },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_write",
        toolName: "write",
        isError: false,
        result: { content: [{ type: "text", text: "Successfully wrote to @@b.ts" }] },
      });
      const write = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "completed",
      );
      assert.isTrue(
        write.type === "turn_item.updated" &&
          write.turnItem.type === "file_change" &&
          write.turnItem.fileName === "@b.ts" &&
          write.turnItem.newStr === "export {};\n",
      );

      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_edit_failed",
        toolName: "edit",
        args: { path: "c.ts", edits: [{ oldText: "missing", newText: "new" }] },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_edit_failed",
        toolName: "edit",
        isError: true,
        result: { content: [{ type: "text", text: "Could not find the text in c.ts." }] },
      });
      const failedEdit = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "file_change" &&
          event.turnItem.status === "failed",
      );
      assert.isTrue(
        failedEdit.type === "turn_item.updated" &&
          failedEdit.turnItem.type === "file_change" &&
          failedEdit.turnItem.diffStr === "Could not find the text in c.ts.",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])("follows an extension rewind with summarize=%s", (summarize) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const root = { type: "model_change", id: "root", parentId: null };
      const user = (id: string, parentId: string) => ({
        type: "message",
        id,
        parentId,
        message: { role: "user", content: [{ type: "text", text: id }] },
      });
      const reply = (id: string, parentId: string) => ({
        type: "message",
        id,
        parentId,
        message: { role: "assistant", content: [] },
      });
      fake.queueEntries({ entries: [root], leafId: "root" });
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const settle = Effect.fnUntraced(function* (
        text: string,
        runOrdinal: number,
        ...listings: ReadonlyArray<unknown>
      ) {
        yield* startTurn(runtime, providerThread, "default", [], text, undefined, runOrdinal);
        yield* fake.takeRequest("prompt");
        for (const listing of listings) fake.queueEntries(listing);
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        if (!text.startsWith("/")) {
          yield* fake.emit({ type: "agent_start" });
          yield* fake.emit({ type: "agent_settled" });
        }
        const turn = yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        const thread = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
        return {
          turnRef:
            turn.type === "provider_turn.updated" ? turn.providerTurn.nativeTurnRef : undefined,
          head:
            thread.type === "provider_thread.updated"
              ? thread.providerThread.nativeConversationHeadRef?.nativeId
              : undefined,
          retained:
            thread.type === "provider_thread.updated" ? thread.retainedNativeTurnIds : undefined,
        };
      });

      yield* settle("prompt A", 1, {
        entries: [user("uA", "root"), reply("aA", "uA")],
        leafId: "aA",
      });
      const promptB = yield* settle("prompt B", 2, {
        entries: [user("uB", "aA"), reply("aB", "uB")],
        leafId: "aB",
      });
      assert.equal(promptB.turnRef?.nativeId, "uB");
      assert.isUndefined(promptB.retained);

      const rewoundLeaf = summarize ? "summary" : "aA";
      const summary = summarize ? [{ type: "branch_summary", id: "summary", parentId: "aA" }] : [];
      const rewind = yield* settle(
        "/rewind",
        3,
        { entries: summary, leafId: rewoundLeaf },
        {
          entries: [
            root,
            user("uA", "root"),
            reply("aA", "uA"),
            user("uB", "aA"),
            reply("aB", "uB"),
            ...summary,
          ],
          leafId: rewoundLeaf,
        },
      );
      assert.deepEqual(rewind.retained, ["uA"]);
      assert.equal(rewind.head, rewoundLeaf);
      if (summarize) {
        assert.equal(rewind.turnRef?.strength, "weak");
      } else {
        assert.isNull(rewind.turnRef);
      }

      const promptC = yield* settle("prompt C", 4, {
        entries: [
          ...(summarize ? [] : [user("uB", "aA"), reply("aB", "uB")]),
          user("uC", rewoundLeaf),
          reply("aC", "uC"),
        ],
        leafId: "aC",
      });
      assert.deepEqual(promptC.turnRef, {
        driver: PI_PROVIDER,
        nativeId: "uC",
        strength: "strong",
      });
      assert.isUndefined(promptC.retained);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { change: { model: "openai/model-b", thinking: "minimal" }, setModels: 2 },
    { change: { thinking: "minimal" }, setModels: 1 },
  ])(
    "reapplies the selection after an extension changes it natively (%o)",
    ({ change, setModels }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const selection: ModelSelection = {
          instanceId: PI_INSTANCE_ID,
          model: "anthropic/model-a",
          options: [{ id: "thinking", value: "high" }],
        };
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: selection,
          runtimePolicy,
        });
        yield* startTurn(
          runtime,
          providerThread,
          "anthropic/model-a",
          [],
          "/preset fast",
          selection,
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        fake.changeNatively(change);
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        yield* startTurn(runtime, providerThread, "anthropic/model-a", [], "Next", selection, 2);
        yield* fake.takeRequest("prompt");
        assert.deepEqual(fake.promptModels, ["anthropic/model-a", "anthropic/model-a"]);
        assert.deepEqual(fake.promptThinkingLevels, ["high", "high"]);
        assert.equal(
          fake.allRequests().filter((request) => request["type"] === "set_model").length,
          setModels,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("records the model Pi reports on the completed provider turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "model-b",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
        },
      });
      yield* fake.emit({ type: "agent_settled" });
      const turn = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(
        turn.type === "provider_turn.updated" ? turn.providerTurn.model : null,
        "anthropic/model-b",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reports cached input as a share of input in live and completed token usage", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueState({
        sessionFile: FAKE_SESSION_FILE,
        model: { provider: "anthropic", id: "large", contextWindow: 1_000_000 },
      });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      // Pi's message usage counts uncached input, cache reads and cache writes separately.
      const usage = { input: 6, cacheRead: 40_101, cacheWrite: 10_561, output: 123 };
      // Session stats total every message in the session, not this turn.
      fake.queueStats({
        tokens: {
          input: 1_206,
          cacheRead: 90_202,
          cacheWrite: 60_622,
          output: 250,
          total: 152_280,
        },
        contextUsage: { tokens: 50_791, contextWindow: 1_000_000 },
      });
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        usage: { ...usage, totalTokens: 50_791 },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" },
      });
      const live = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.tokenUsage !== undefined,
      );
      assert.deepInclude(
        live.type === "provider_turn.updated" ? live.providerTurn.tokenUsage : undefined,
        { inputTokens: 50_668, cachedInputTokens: 40_101 },
      );
      yield* fake.emit({ type: "agent_settled" });
      const completed = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.deepInclude(
        completed.type === "provider_turn.updated" ? completed.providerTurn.tokenUsage : undefined,
        { inputTokens: 50_668, cachedInputTokens: 40_101 },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["turn window", "full tree"] as const)(
    "finishes a turn whose %s has a parentId cycle",
    (cycleIn) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const root = { type: "model_change", id: "root", parentId: null };
        const cycle = [
          { type: "message", id: "x", parentId: "y", message: { role: "user", content: [] } },
          { type: "message", id: "y", parentId: "x", message: { role: "assistant", content: [] } },
        ];
        fake.queueEntries({ entries: [root], leafId: "root" });
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread, "default", [], "prompt", undefined, 1);
        yield* fake.takeRequest("prompt");
        if (cycleIn === "turn window") {
          fake.queueEntries({ entries: cycle, leafId: "x" });
        } else {
          fake.queueEntries({ entries: [], leafId: "x" });
          fake.queueEntries({ entries: [root, ...cycle], leafId: "x" });
        }
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        const thread = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        assert.isUndefined(
          thread.type === "provider_thread.updated" ? thread.retainedNativeTurnIds : null,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["missing parent", "invalid parent", "duplicate id"] as const)(
    "does not reconcile malformed session entries: %s",
    (malformed) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const root = { type: "model_change", id: "root", parentId: null };
        fake.queueEntries({ entries: [root], leafId: "root" });
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        const entry = {
          type: "message",
          id: "x",
          message: { role: "user", content: [] },
          ...(malformed === "missing parent"
            ? {}
            : { parentId: malformed === "invalid parent" ? 42 : null }),
        };
        fake.queueEntries({ entries: [], leafId: "x" });
        fake.queueEntries({
          entries: [
            root,
            entry,
            ...(malformed === "duplicate id" ? [{ ...entry, parentId: "root" }] : []),
          ],
          leafId: "x",
        });
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        const thread = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        assert.isUndefined(
          thread.type === "provider_thread.updated" ? thread.retainedNativeTurnIds : null,
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reports context usage after each finished message while the turn is running", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueState({
        sessionFile: FAKE_SESSION_FILE,
        model: { provider: "openai", id: "large", contextWindow: 400_000 },
      });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" },
      });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "toolUse",
          usage: { input: 1_800, cacheRead: 0, cacheWrite: 0, output: 8, totalTokens: 1_808 },
        },
      });
      yield* fake.emit({ type: "agent_end", messages: [] });
      yield* fake.emit({ type: "agent_settled" });
      const first = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" &&
          (event.providerTurn.tokenUsage !== undefined ||
            event.providerTurn.status === "completed"),
      );
      assert.equal(first.type, "provider_turn.updated");
      if (first.type !== "provider_turn.updated") return;
      assert.equal(first.providerTurn.status, "running");
      assert.deepInclude(first.providerTurn.tokenUsage, {
        usedTokens: 1_808,
        maxTokens: 400_000,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("records turnTokenUsage summed over every assistant message of the turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const assistantEnd = (usage: Record<string, number>) => ({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          content: [],
          usage,
        },
      });
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit(assistantEnd({ input: 10, cacheRead: 0, cacheWrite: 41_825, output: 130 }));
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit(assistantEnd({ input: 8, cacheRead: 41_825, cacheWrite: 173, output: 46 }));
      yield* fake.emit({ type: "agent_end", messages: [] });
      yield* fake.emit({ type: "agent_settled" });
      const completed = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(completed.type, "provider_turn.updated");
      if (completed.type !== "provider_turn.updated") return;
      assert.deepInclude(completed.providerTurn.turnTokenUsage, {
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 83_841,
        cachedInputTokens: 41_825,
        cacheCreationTokens: 41_998,
        outputTokens: 176,
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "does not publish a whitespace-only text block (completes after a stream flush: %s)",
    (outlivesFlush) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_start", contentIndex: 0 },
        });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "\n\n" },
        });
        if (outlivesFlush) yield* TestClock.adjust(Duration.millis(120));
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "\n\n" },
        });
        yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
        yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
        yield* fake.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Answer" },
        });
        yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
        yield* fake.emit({ type: "agent_settled" });
        const message = yield* takeEvent((event) => event.type === "message.updated");
        assert.equal(message.type === "message.updated" && message.message.text, "Answer");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("publishes a streamed block's running node once and each message before its item", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const awaitEvent = (predicate: Parameters<typeof takeEvent>[0]) =>
        takeEvent((event) => {
          seen.push(event);
          return predicate(event);
        });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const update = (type: string, contentIndex: number, extra: Record<string, string>) => ({
        type: "message_update",
        assistantMessageEvent: { type, contentIndex, ...extra },
      });
      // The status shows that Pi's chunk was read before the clock passes the flush.
      const flushAfter = Effect.fn("PiTest.flushAfter")(function* (
        key: string,
        record: Record<string, unknown>,
      ) {
        yield* fake.emit(record);
        yield* fake.emit({
          type: "extension_ui_request",
          method: "setStatus",
          statusKey: key,
          statusText: "done",
        });
        yield* awaitEvent(
          (e) =>
            e.type === "provider_session.updated" &&
            (e.providerSession.extensionStatuses ?? []).some((status) => status.key === key),
        );
        yield* TestClock.adjust(Duration.millis(60));
      });
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* flushAfter("a", update("thinking_delta", 0, { delta: "Let me " }));
      yield* flushAfter("b", update("thinking_delta", 0, { delta: "think" }));
      yield* fake.emit(update("thinking_end", 0, { thinking: "Let me think" }));
      yield* flushAfter("c", update("text_delta", 1, { delta: "Hel" }));
      yield* flushAfter("d", update("text_delta", 1, { delta: "lo" }));
      yield* fake.emit(update("text_end", 1, { content: "Hello" }));
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "agent_settled" });
      yield* awaitEvent((e) => e.type === "turn.terminal");

      assert.deepEqual(
        seen.flatMap((e) => {
          if (e.type === "message.updated") return [`message: ${e.message.text}`];
          if (e.type === "node.updated") {
            return e.node.kind === "reasoning" || e.node.kind === "assistant_message"
              ? [`${e.node.kind} node ${e.node.status}`]
              : [];
          }
          return e.type === "turn_item.updated" &&
            (e.turnItem.type === "reasoning" || e.turnItem.type === "assistant_message")
            ? [`${e.turnItem.type} item: ${e.turnItem.text}`]
            : [];
        }),
        [
          "reasoning node running",
          "reasoning item: Let me ",
          "reasoning item: Let me think",
          "reasoning node completed",
          "reasoning item: Let me think",
          "assistant_message node running",
          "message: Hel",
          "assistant_message item: Hel",
          "message: Hello",
          "assistant_message item: Hello",
          "assistant_message node completed",
          "message: Hello",
          "assistant_message item: Hello",
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not reconcile a replacement session tree as a native rewind", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueEntries({
        entries: [{ type: "model_change", id: "old-leaf", parentId: null }],
        leafId: "old-leaf",
      });
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const finish = Effect.fnUntraced(function* () {
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const update = yield* takeEvent(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.status === "idle",
        );
        yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isUndefined(
          update.type === "provider_thread.updated" ? update.retainedNativeTurnIds : null,
        );
      });
      fake.queueEntries({ entries: [] });
      yield* finish();
      fake.queueEntries({
        entries: [
          {
            type: "message",
            id: "new-user",
            parentId: null,
            message: { role: "user", content: [] },
          },
        ],
        leafId: "new-user",
      });
      yield* finish();
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rolls back past turns that left nothing in the session tree", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const turn = (ordinal: number, entryId: string | null): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: providerThread.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef:
          entryId === null ? null : { driver: PI_PROVIDER, nativeId: entryId, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: null,
        completedAt: null,
      });
      const rollBackToFirst = (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) =>
        runtime.rollbackThread({
          providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-1"),
            appRunOrdinal: 1,
            providerTurn: turns[0]!,
          },
          providerThreadTurns: turns,
        });
      const forkedEntries = () =>
        fake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId);

      yield* rollBackToFirst([turn(1, "u1"), turn(2, null)]);
      assert.deepEqual(forkedEntries(), []);
      yield* rollBackToFirst([turn(1, "u1"), turn(2, null), turn(3, "u3")]);
      assert.deepEqual(forkedEntries(), ["u3"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    "captured handoff",
    "command-only handoff",
    "legacy uncaptured boundary",
    "adopted prompt",
    "retry after creating a recovery fork",
    "label before the discarded prompt",
    "conflicting prior fork",
    "captured boundary on a sibling branch",
    "dangling checkpoint parent",
    "different branch attached after recovery",
  ] as const)("restores a legacy checkpoint after a %s", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const original = `${dir}/z-original.jsonl`;
      const switched = `${dir}/current.jsonl`;
      const priorFork = `${dir}/fork.jsonl`;
      const retained = TURN_ONE_ENTRIES;
      const labelled = scenario === "label before the discarded prompt";
      const retry = labelled || scenario === "retry after creating a recovery fork";
      const conflicting = scenario === "conflicting prior fork";
      const sibling = scenario === "captured boundary on a sibling branch";
      const changedBranch = scenario === "different branch attached after recovery";
      const handoff = sessionMessage(
        "u3",
        sibling || scenario === "dangling checkpoint parent" ? "a1b" : null,
        "user",
        180,
      );
      type Entry = { readonly id: string; readonly parentId: string | null; readonly type: string };
      const sessions = new Map<string, ReadonlyArray<Entry>>();
      const write = (file: string, entries: ReadonlyArray<Entry>) =>
        fs
          .writeFileString(
            file,
            [{ type: "session", version: 3 }, ...entries]
              .map((entry) => encodeJsonLine(entry))
              .join("\n") + "\n",
          )
          .pipe(Effect.tap(() => Effect.sync(() => sessions.set(file, entries))));
      const extra = sessionMessage("other", "a1b", "assistant", 45);
      const discarded = sessionMessage("discarded", labelled ? "label" : "a1b", "user", 160);
      const label = { type: "label", id: "label", parentId: "a1b", targetId: "a1", label: "keep" };
      yield* write(
        original,
        changedBranch
          ? [...retained, extra, discarded]
          : retry
            ? [...retained, ...(labelled ? [label] : []), discarded]
            : retained,
      );
      yield* write(
        switched,
        sibling
          ? [...retained, handoff, sessionMessage("sibling", null, "assistant", 28)]
          : scenario === "dangling checkpoint parent"
            ? [...retained.slice(1), handoff]
            : [handoff],
      );
      if (conflicting) yield* write(priorFork, [...retained, extra]);

      let liveFile = switched;
      const fake = yield* makeFakePiWithResponses((request, response) =>
        Effect.gen(function* () {
          const entries = sessions.get(liveFile) ?? [];
          switch (request.type) {
            case "get_state":
              return { ...response, data: recordedIdleState(liveFile) };
            case "get_entries":
              return {
                ...response,
                data: {
                  entries,
                  leafId:
                    changedBranch && liveFile === original ? "other" : (entries.at(-1)?.id ?? null),
                },
              };
            case "switch_session": {
              const file = request.sessionPath;
              if (typeof file !== "string" || !sessions.has(file))
                throw new Error("Pi switch requested an unknown fixture session");
              liveFile = file;
              return response;
            }
            case "fork": {
              let parentId = entries.find(({ id }) => id === request.entryId)?.parentId;
              assert.isDefined(parentId);
              const path: Array<Entry> = [];
              while (parentId !== null) {
                const entry = entries.find(({ id }) => id === parentId);
                assert.isDefined(entry);
                path.unshift(entry);
                parentId = entry.parentId;
              }
              // Like Pi, drop labels from the path and re-add them with new ids at the leaf.
              const branch: Array<Entry> = [];
              for (const entry of path.filter(({ type }) => type !== "label"))
                branch.push({ ...entry, parentId: branch.at(-1)?.id ?? null });
              for (const entry of path.filter(({ type }) => type === "label"))
                branch.push({
                  ...entry,
                  id: `${entry.id}-copy`,
                  parentId: branch.at(-1)?.id ?? null,
                });
              yield* write(priorFork, branch).pipe(Effect.orDie);
              liveFile = priorFork;
              return response;
            }
            default:
              return response;
          }
        }),
      );
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const [first, next] = uncapturedTurns(providerThread.id);
      assert.isDefined(first);
      assert.isDefined(next);
      const target = { ...first, startedAt: at(scenario === "adopted prompt" ? 20 : 0) };
      const boundary: OrchestrationV2ProviderTurn = {
        ...next,
        nativeTurnRef:
          scenario === "command-only handoff"
            ? null
            : scenario === "legacy uncaptured boundary"
              ? next.nativeTurnRef
              : { driver: PI_PROVIDER, strength: "strong", nativeId: "u3" },
        ...(scenario === "legacy uncaptured boundary"
          ? {}
          : {
              nativeThreadRef: { driver: PI_PROVIDER, strength: "strong", nativeId: switched },
            }),
      };
      const rewind = runtime.rollbackThread({
        providerThread: { ...providerThread, createdAt: at(0) },
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("legacy-checkpoint"),
          appRunOrdinal: target.ordinal,
          providerTurn: target,
        },
        providerThreadTurns: [target, boundary],
      });
      const requests = () =>
        fake.allRequests().flatMap((request) => {
          if (request.type === "switch_session")
            return [{ type: request.type, value: request.sessionPath }];
          if (request.type === "fork") return [{ type: request.type, value: request.entryId }];
          return [];
        });
      if (conflicting || changedBranch) {
        assert.equal((yield* rewind.pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(
          requests(),
          changedBranch ? [{ type: "switch_session", value: original }] : [],
        );
        return;
      }
      const expected = retry || sibling ? priorFork : original;
      const assertRestored = ({ providerThread: restored }: Effect.Success<typeof rewind>) => {
        assert.equal(restored.nativeThreadRef?.nativeId, expected);
        assert.equal(restored.nativeConversationHeadRef?.nativeId, labelled ? "label-copy" : "a1b");
        assert.equal(liveFile, expected);
        assert.deepEqual(
          sessions.get(liveFile)?.filter(({ type }) => type !== "label"),
          retained,
        );
      };
      const expectedRequests = [
        ...(sibling ? [] : [{ type: "switch_session", value: original }]),
        ...(retry || sibling ? [{ type: "fork", value: sibling ? "u3" : "discarded" }] : []),
      ];
      assertRestored(yield* rewind);
      assert.deepEqual(requests(), expectedRequests);
      if (retry) {
        assertRestored(yield* rewind);
        assert.deepEqual(requests(), expectedRequests);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rolls back past a turn whose start entry was never captured", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const rollBackToFirst = (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) =>
        runtime.rollbackThread({
          providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-1"),
            appRunOrdinal: 1,
            providerTurn: turns[0]!,
          },
          providerThreadTurns: turns,
        });
      const forkedEntries = () =>
        fake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId);

      fake.queueEntries(UNCAPTURED_TURN_TREE);
      const unresolved = yield* rollBackToFirst(
        uncapturedTurns(providerThread.id, { startedAt: 60, completedAt: 100 }),
      ).pipe(Effect.result);
      assert.deepEqual(forkedEntries(), []);
      assert.equal(unresolved._tag, "Failure");

      fake.queueEntries({ entries: TURN_ONE_ENTRIES, leafId: "a1b" });
      const missing = yield* rollBackToFirst(uncapturedTurns(providerThread.id)).pipe(
        Effect.result,
      );
      assert.deepEqual(forkedEntries(), []);
      assert.equal(missing._tag, "Failure");

      // An adopted wake precedes its T3 turn, but follows turn 1 and its steer.
      fake.queueEntries(UNCAPTURED_TURN_TREE);
      yield* rollBackToFirst(uncapturedTurns(providerThread.id));
      assert.deepEqual(forkedEntries(), ["u2"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("preserves inherited history when rolling back an uncaptured first turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const rollBackToStart = (startedAt: number) =>
        runtime.rollbackThread({
          providerThread: { ...providerThread, createdAt: at(50) },
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [
            {
              ...uncapturedTurns(providerThread.id)[1]!,
              ordinal: 1,
              startedAt: at(startedAt),
            },
          ],
        });
      const forkedEntries = () =>
        fake
          .allRequests()
          .filter((request) => request.type === "fork")
          .map((request) => request.entryId);

      const entries = {
        entries: [
          ...TURN_ONE_ENTRIES,
          sessionMessage("u2", "a1b", "user", 100),
          sessionMessage("a2", "u2", "assistant", 120),
          sessionMessage("u3", "a2", "user", 160),
          sessionMessage("a3", "u3", "assistant", 180),
        ],
        leafId: "a3",
      };

      // The adopted wake precedes T3's first turn; its steer must be discarded with it.
      fake.queueEntries(entries);
      yield* rollBackToStart(150);
      assert.deepEqual(forkedEntries(), ["u2"]);

      fake.queueEntries(entries);
      yield* rollBackToStart(100);
      assert.deepEqual(forkedEntries(), ["u2", "u2"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      checkpoint: "strong",
      ordinal: 2,
      handoff: "command",
      returnedPrompt: false,
      discarded: true,
    },
    { checkpoint: "strong", ordinal: 2, handoff: "prompt", returnedPrompt: true, discarded: true },
    {
      checkpoint: "command",
      ordinal: 2,
      handoff: "prompt",
      returnedPrompt: false,
      discarded: false,
    },
    { checkpoint: "weak", ordinal: 2, handoff: "prompt", returnedPrompt: false, discarded: false },
    {
      checkpoint: "command",
      ordinal: 1,
      handoff: "prompt",
      returnedPrompt: false,
      discarded: false,
    },
    { checkpoint: "weak", ordinal: 1, handoff: "prompt", returnedPrompt: true, discarded: true },
  ] as const)("restores the Pi checkpoint after a session round trip %j", (scenario) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const ref = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
        driver: PI_PROVIDER,
        nativeId,
        strength,
      });
      const sessionFile = providerThread.nativeThreadRef!.nativeId!;
      const forkFile = "/fake/rewound.jsonl";
      const turn = (
        ordinal: number,
        nativeTurnRef: OrchestrationV2ProviderTurn["nativeTurnRef"],
        file = sessionFile,
      ): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: providerThread.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef,
        nativeThreadRef: ref(file),
        ordinal,
        status: "completed",
        startedAt: at(ordinal * 50 - 50),
        completedAt: at(ordinal * 50),
      });
      const target = turn(
        scenario.ordinal,
        scenario.checkpoint === "strong"
          ? ref("u2")
          : scenario.checkpoint === "weak"
            ? ref("uncaptured", "weak")
            : null,
      );
      const retained =
        scenario.ordinal === 1 || scenario.checkpoint === "command"
          ? TURN_ONE_ENTRIES
          : [
              ...TURN_ONE_ENTRIES,
              sessionMessage("u2", "a1b", "user", 60),
              sessionMessage("a2", "u2", "assistant", 80),
            ];
      const retainedHead = retained.at(-1)!.id;
      const entries = [
        ...retained,
        ...(scenario.discarded
          ? [
              sessionMessage("discarded", retainedHead, "user", 110),
              sessionMessage("discarded-answer", "discarded", "assistant", 120),
            ]
          : []),
        ...(scenario.returnedPrompt ? [sessionMessage("u5", "discarded-answer", "user", 210)] : []),
      ];
      fake.setSessionEntries(entries, forkFile);
      const restored = yield* runtime.rollbackThread({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-1"),
          appRunOrdinal: target.ordinal,
          providerTurn: target,
        },
        providerThreadTurns: [
          ...(target.ordinal === 2 ? [turn(1, ref("u1"))] : []),
          target,
          turn(
            target.ordinal + 1,
            scenario.handoff === "prompt" ? ref("away") : null,
            "/fake/other.jsonl",
          ),
          turn(target.ordinal + 2, null, "/fake/clone.jsonl"),
          turn(target.ordinal + 3, null),
          ...(scenario.returnedPrompt ? [turn(target.ordinal + 4, ref("u5"))] : []),
        ],
      });
      const requests = fake.allRequests();
      assert.isFalse(requests.some((request) => request.type === "switch_session"));
      assert.deepEqual(
        requests.filter((request) => request.type === "fork").map((request) => request.entryId),
        scenario.discarded ? ["discarded"] : [],
      );
      assert.equal(
        restored.providerThread.nativeThreadRef?.nativeId,
        scenario.discarded ? forkFile : sessionFile,
      );
      assert.equal(restored.providerThread.nativeConversationHeadRef?.nativeId, retainedHead);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rolls back a persisted thread on a fresh runtime after its session was released", () =>
    Effect.gen(function* () {
      const previousFake = yield* makeFakePi;
      const { runtime: previousRuntime } = yield* openRuntime(previousFake);
      const providerThread = yield* previousRuntime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const sessionFile = providerThread.nativeThreadRef?.nativeId;
      assert.isDefined(sessionFile);
      const turn = (ordinal: number, entryId: string): OrchestrationV2ProviderTurn => ({
        id: ProviderTurnId.make(`turn-${ordinal}`),
        providerThreadId: providerThread.id,
        nodeId: NodeId.make(`node-${ordinal}`),
        runAttemptId: null,
        nativeTurnRef: { driver: PI_PROVIDER, nativeId: entryId, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: null,
        completedAt: null,
      });
      const turns = [turn(1, "u1"), turn(2, "u2")];

      // Rollback opens the session the way CheckpointRollbackService does, without resumeThread.
      const fake = yield* makeFakePi;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        initialNativeThreadId: sessionFile!,
      });
      yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
      fake.queueState({ sessionFile: sessionFile! });
      fake.queueState({ sessionFile: "/fake/rolled-back-session.jsonl" });
      const result = yield* runtime
        .rollbackThread({
          providerThread,
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint-1"),
            appRunOrdinal: 1,
            providerTurn: turns[0]!,
          },
          providerThreadTurns: turns,
        })
        .pipe(Effect.result);

      assert.equal(
        result._tag,
        "Success",
        `rollback on a fresh Pi runtime failed: ${result._tag === "Failure" ? String(result.failure.cause) : ""}`,
      );
      const args = fake.lastSpawn().args;
      assert.equal(args[args.indexOf("--session") + 1], sessionFile);
      const requests = fake.allRequests();
      assert.isFalse(requests.some((request) => request.type === "switch_session"));
      assert.equal(requests.find((request) => request.type === "fork")?.entryId, "u2");
      if (result._tag !== "Success") return;
      assert.equal(
        result.success.providerThread.nativeThreadRef?.nativeId,
        "/fake/rolled-back-session.jsonl",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { first: "initial", accepted: true },
    { first: "steer", accepted: true },
    { first: "steer", accepted: false },
  ])(
    "waits for consumed input acknowledgments, first=$first accepted=$accepted",
    ({ first, accepted }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread);
        const initial = yield* fake.takeRequest("prompt");
        fake.deferNextLifecycle("prompt");
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        assert.isTrue(running.type === "provider_turn.updated");
        if (running.type !== "provider_turn.updated") return;
        yield* runtime.steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make("run:thread-pi-test:1"),
          providerThread,
          providerTurnId: running.providerTurn.id,
          message: {
            messageId: "message:handled-steer-first" as never,
            text: "Consumed steer",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const steer = yield* fake.takeRequest("prompt");
        const stateRequests = fake
          .allRequests()
          .filter((request) => request["type"] === "get_state").length;
        yield* fake.emit({
          type: "response",
          id: (first === "steer" ? steer : initial)["id"],
          command: "prompt",
          success: accepted,
          data: { disposition: "handled" },
          error: accepted ? undefined : "Input refused",
        });
        yield* fake.emit({
          type: "extension_ui_request",
          method: "notify",
          message: "Steer acknowledged",
        });
        yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        );
        assert.equal(runtime.providerSession.status, "running");
        assert.equal(
          fake.allRequests().filter((request) => request["type"] === "get_state").length,
          stateRequests,
        );
        yield* fake.emit({
          type: "response",
          id: (first === "steer" ? initial : steer)["id"],
          command: "prompt",
          success: true,
          data: { disposition: "handled" },
        });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { text: "/command-only", data: undefined, compacts: false },
    { text: "Plain handled input", data: { disposition: "handled" }, compacts: false },
    { text: "Handled input after compaction", data: { disposition: "handled" }, compacts: true },
  ])("settles consumed input after its ack: $text", ({ text, data, compacts }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      if (compacts) yield* fake.takeRequest("get_state");
      fake.deferNextLifecycle("prompt");
      yield* startTurn(runtime, providerThread, "default", [], text);
      yield* fake.takeRequest("prompt");
      if (compacts) {
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        yield* fake.emit({
          type: "compaction_end",
          reason: "manual",
          result: { summary: "Smaller context", tokensBefore: 1000, estimatedTokensAfter: 100 },
          aborted: false,
          willRetry: false,
        });
        yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "completed",
        );
        yield* fake.takeRequest("get_state");
      }
      for (const notifyType of ["info", "warning", "error", undefined, "unknown"] as const) {
        yield* fake.emit({
          type: "extension_ui_request",
          id: "ui-cmd",
          method: "notify",
          message: "Command finished\nwith details",
          ...(notifyType === undefined ? {} : { notifyType }),
        });
        const notice = yield* takeEvent(
          (event) =>
            (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") ||
            event.type === "turn.terminal",
        );
        assert.isTrue(
          notice.type === "turn_item.updated" &&
            notice.turnItem.type === "system_notice" &&
            notice.turnItem.status === "completed" &&
            notice.turnItem.level ===
              (notifyType === "warning" || notifyType === "error" ? notifyType : "info") &&
            notice.turnItem.message === "Command finished\nwith details",
        );
      }
      assert.equal(runtime.providerSession.status, "running");
      yield* fake.emit({ type: "response", command: "prompt", success: true, data });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("leaves /compacted as an ordinary prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/compacted please");
      const prompt = yield* fake.takeRequest("prompt");
      assert.equal(prompt["message"], "/compacted please");
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "compact"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a displayable extension custom message sent during a turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "Run");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      // Pi's live record for pi.sendMessage({ display: true }) carries no id.
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "custom",
          customType: "probe-in-turn",
          content: "Turn summary",
          display: true,
          timestamp: 1796974417674,
        },
      });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      const next = yield* takeEvent(
        (event) =>
          (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") ||
          event.type === "turn.terminal",
      );
      assert.isTrue(
        next.type === "turn_item.updated" &&
          next.turnItem.type === "system_notice" &&
          next.turnItem.message.includes("Turn summary") &&
          next.turnItem.level === "info",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows an extension notify that resolves after the turn settles", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "First");
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const firstTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");

      // An agent_end handler that awaited IO before notifying.
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-late",
        method: "notify",
        message: "Late notice",
        notifyType: "warning",
      });

      // Pi events are handled in order, so the notice must arrive before this status.
      yield* fake.emit({
        type: "extension_ui_request",
        id: "status-barrier",
        method: "setStatus",
        statusKey: "barrier",
        statusText: "done",
      });
      const next = yield* takeEvent(
        (event) =>
          (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") ||
          (event.type === "provider_session.updated" &&
            (event.providerSession.extensionStatuses ?? []).some(
              (status) => status.key === "barrier",
            )),
      );
      assert.isTrue(
        next.type === "turn_item.updated" &&
          next.turnItem.type === "system_notice" &&
          next.turnItem.message === "Late notice",
      );
      // It belongs to the turn that emitted it.
      assert.isTrue(
        next.type === "turn_item.updated" && next.turnItem.providerTurnId === firstTurnId,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // A failed compact can respond before starting or after compaction_start/end.
  it.effect.each([
    {
      name: "fails a compact Pi rejects before starting",
      compactionEnd: null,
      error: "Nothing to compact (session too small)",
      status: "failed",
    },
    {
      name: "fails a compact after compaction starts",
      compactionEnd: { aborted: false, errorMessage: "Compaction failed: model request failed" },
      error: "model request failed",
      status: "failed",
    },
    {
      name: "completes a compact an extension cancelled",
      compactionEnd: { aborted: true },
      error: "Compaction cancelled",
      status: "completed",
    },
  ])("$name", ({ compactionEnd, error, status }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/compact");
      yield* fake.takeRequest("compact");
      if (compactionEnd !== null) {
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        yield* fake.emit({
          type: "compaction_end",
          reason: "manual",
          result: null,
          ...compactionEnd,
        });
      }
      yield* fake.emit({ type: "response", command: "compact", success: false, error });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.deepEqual(
        terminal.type === "turn.terminal"
          ? { status: terminal.status, failure: terminal.failure?.message }
          : null,
        { status, failure: status === "failed" ? error : undefined },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("restarts Pi when Stop interrupts a user compact", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, "default", [], "/compact");
      yield* fake.takeRequest("compact");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "abort"));
      yield* fake.closeStdout;
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("steers /compact as RPC compact instead of a prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      yield* fake.emit({ type: "agent_start" });
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId: "message:thread-pi-test:steer-compact" as never,
          text: "/compact keep the tests",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      const compact = yield* fake.takeRequest("compact");
      assert.equal(compact["customInstructions"], "keep the tests");
      assert.isUndefined(compact["streamingBehavior"]);
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "compaction" &&
          event.turnItem.status === "completed",
      );
      yield* fake.emit({ type: "response", command: "compact", success: true });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { toolName: "bash", exitCode: 0, legacy: false },
    { toolName: "powershell", exitCode: 2, legacy: false },
    { toolName: "bash", exitCode: 1, legacy: true },
    { toolName: "powershell", exitCode: 0, legacy: true },
  ])(
    "normalizes $toolName command results, exit=$exitCode legacy=$legacy",
    ({ toolName, exitCode, legacy }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "shell-call",
          toolName,
          args: { command: "echo hello" },
        });
        const running = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
        );
        assert.isTrue(
          running.type === "turn_item.updated" &&
            running.turnItem.type === "command_execution" &&
            running.turnItem.status === "running" &&
            running.turnItem.input === "echo hello",
        );
        // Pi resends the whole output so far every 100 ms; each snapshot item is a stored row.
        // Past its limit Pi sends only the tail, with the running total in details.truncation.
        for (const [text, totalBytes] of [
          ["hel", undefined],
          ["hello", undefined],
          ["lo\n\u00e9!", 9],
        ] as const) {
          yield* fake.emit({
            type: "tool_execution_update",
            toolCallId: "shell-call",
            toolName,
            partialResult: {
              content: [{ type: "text", text }],
              ...(totalBytes === undefined ? {} : { details: { truncation: { totalBytes } } }),
            },
          });
        }
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "shell-call",
          toolName,
          isError: exitCode !== 0,
          result: {
            content: [{ type: "text", text: "hello" }],
            details: { exitCode: legacy ? exitCode : 99 },
            ...(legacy ? {} : { structuredContent: { exit_code: exitCode } }),
          },
        });
        const chunks: Array<string> = [];
        let completed: ProviderAdapter.ProviderAdapterV2Event;
        while (true) {
          completed = yield* takeEvent(
            (event) =>
              event.type === "command_output.delta" ||
              (event.type === "turn_item.updated" && event.turnItem.type === "command_execution"),
          );
          if (completed.type !== "command_output.delta") break;
          chunks.push(completed.chunk);
        }
        assert.deepStrictEqual(chunks, ["hel", "lo", "\n\u00e9!"]);
        assert.isTrue(
          completed.type === "turn_item.updated" &&
            completed.turnItem.type === "command_execution" &&
            completed.turnItem.title === toolName &&
            completed.turnItem.input === "echo hello" &&
            completed.turnItem.output === "hello" &&
            completed.turnItem.exitCode === exitCode &&
            completed.turnItem.status === (exitCode === 0 ? "completed" : "failed"),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("emits session-start dialogs before a turn exists", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .pi/extensions.",
      });
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      const requestId =
        pending.type === "runtime_request.updated" ? pending.runtimeRequest.id : undefined;
      yield* runtime.respondToRuntimeRequest({ requestId: requestId!, decision: "accept" });
      const uiResponse = yield* fake.takeRequest("extension_ui_response");
      assert.equal(uiResponse["id"], "ui-trust");
      assert.equal(uiResponse["confirmed"], true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("cancels startup dialogs when Pi exits before a turn exists", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "startup",
        method: "confirm",
        title: "Trust project?",
      });
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      if (pending.type !== "runtime_request.updated") return;
      yield* fake.closeStdout;
      const cancelled = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" &&
          event.runtimeRequest.id === pending.runtimeRequest.id &&
          event.runtimeRequest.status === "cancelled",
      );
      assert.isTrue(cancelled.type === "runtime_request.updated");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("remembers session approvals only for identical confirmation content", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .pi/extensions.",
      });
      const pending = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      const requestId =
        pending.type === "runtime_request.updated" ? pending.runtimeRequest.id : undefined;
      yield* runtime.respondToRuntimeRequest({
        requestId: requestId!,
        decision: "acceptForSession",
      });
      const uiResponse = yield* fake.takeRequest("extension_ui_response");
      assert.equal(uiResponse["id"], "ui-trust");
      assert.equal(uiResponse["confirmed"], true);
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust-again",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .pi/extensions.",
      });
      assert.equal((yield* fake.takeRequest("extension_ui_response"))["id"], "ui-trust-again");
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-other",
        method: "confirm",
        title: "Run project extensions?",
        message: "A different project.",
      });
      const other = yield* takeEvent(
        (event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
      );
      assert.isTrue(
        other.type === "runtime_request.updated" &&
          other.runtimeRequest.nativeRequestRef?.nativeId === "ui-other",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["Name", "   "])(
    "keeps input placeholder text answerable with title '%s'",
    (title) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({
          type: "extension_ui_request",
          id: "ui-input-placeholder",
          method: "input",
          title,
          placeholder: "Your name",
        });
        const event = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
          return assert.fail("expected a user input request");
        }
        const question = decodeUserInputQuestions(event.turnItem.questions)[0]!;
        assert.equal(question.header, title.trim() ? title : "Question");
        assert.equal(question.question, "Your name");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("emits a valid empty select option and returns its original value", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-select",
        method: "select",
        title: "Pick a tag",
        options: ["stable", ""],
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
        return assert.fail("expected a user input request");
      }
      const questions = decodeUserInputQuestions(event.turnItem.questions);
      assert.deepEqual(
        questions[0]?.options.map((option) => [option.label, option.value]),
        [
          ["stable", "stable"],
          ["Empty value", ""],
        ],
      );
      assert.equal(questions[0]?.header, "Question");
      assert.equal(questions[0]?.question, "Pick a tag");
      yield* runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { "ui-select": "" },
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["value"], "");
      assert.isUndefined(response["cancelled"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("renders an ask_user_question select from the tool call's structured question", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call",
        toolName: "ask_user_question",
        args: {
          questions: [
            {
              header: "Area",
              question: "Which area should we work on?",
              options: [
                {
                  label: "Docker/Compose",
                  description: "Review or edit Compose projects",
                  preview: "services:\n  web: {}",
                },
                { label: "Home Assistant", description: "Automations, dashboards or YAML" },
              ],
            },
          ],
        },
      });
      const dockerLine = "1. Docker/Compose — Review or edit Compose projects";
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-ask",
        method: "select",
        title:
          "[Area] Which area should we work on?\n\n--- 1. Docker/Compose preview ---\nservices:\n  web: {}",
        options: [
          dockerLine,
          "2. Home Assistant — Automations, dashboards or YAML",
          "3. Type something.",
        ],
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
        return assert.fail("expected a user input request");
      }
      const question = decodeUserInputQuestions(event.turnItem.questions)[0];
      assert.deepEqual(
        {
          header: question?.header,
          question: question?.question,
          options: question?.options.map(({ label, description }) => ({ label, description })),
        },
        {
          header: "Area",
          question:
            "Which area should we work on?\n\n--- 1. Docker/Compose preview ---\nservices:\n  web: {}",
          options: [
            { label: "Docker/Compose", description: "Review or edit Compose projects" },
            { label: "Home Assistant", description: "Automations, dashboards or YAML" },
          ],
        },
      );
      yield* runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { [question!.id]: question!.options[0]!.value },
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["id"], "ui-ask");
      assert.equal(response["value"], dockerLine);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("matches an ask_user_question select to the question with the same full title", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const options = [
        { label: "Yes", description: "Go ahead" },
        { label: "No", description: "Stop here" },
      ];
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call",
        toolName: "ask_user_question",
        // Some models JSON-encode `questions`; the extension decodes it before asking.
        args: {
          questions: JSON.stringify([
            { header: "Deploy", question: "Proceed?", options },
            { header: "Deploy", question: "Proceed? Only for staging?", options },
          ]),
        },
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-ask",
        method: "select",
        title: "[Deploy] Proceed? Only for staging?",
        options: ["1. Yes — Go ahead", "2. No — Stop here", "3. Type something."],
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
        return assert.fail("expected a user input request");
      }
      const question = decodeUserInputQuestions(event.turnItem.questions)[0];
      assert.equal(question?.question, "Proceed? Only for staging?");
      // Option lines that differ from the recorded call keep the raw select.
      const unmatchedLines = ["1. Yes — Go", "2. No — Stop here", "3. Type something."];
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-unmatched",
        method: "select",
        title: "[Deploy] Proceed?",
        options: unmatchedLines,
      });
      const unmatched = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (
        unmatched.type !== "turn_item.updated" ||
        unmatched.turnItem.type !== "user_input_request"
      ) {
        return assert.fail("expected a user input request");
      }
      const unmatchedQuestion = decodeUserInputQuestions(unmatched.turnItem.questions)[0];
      assert.deepEqual(
        {
          header: unmatchedQuestion?.header,
          question: unmatchedQuestion?.question,
          options: unmatchedQuestion?.options.map(({ label, value }) => [label, value]),
        },
        {
          header: "Question",
          question: "[Deploy] Proceed?",
          options: unmatchedLines.map((line) => [line, line]),
        },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("answers each ask_user_question custom text through its follow-up input", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const args = {
        questions: [
          {
            question: "How many replicas?",
            options: [
              { label: "One", description: "Single instance" },
              { label: "Three", description: "High availability" },
            ],
          },
        ],
      };
      // Parallel questionnaires can ask the same question.
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call",
        toolName: "ask_user_question",
        args,
      });
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call-parallel",
        toolName: "ask_user_question",
        args,
      });
      const lines = ["1. One — Single instance", "2. Three — High availability"];
      const followUpTitle = `How many replicas?\n\n${lines.join("\n")}\n\nType your answer:`;
      const takeWaitingRequest = Effect.fnUntraced(function* () {
        const event = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "user_input_request" &&
            event.turnItem.status === "waiting",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
          return assert.fail("expected a user input request");
        }
        return event.turnItem;
      });
      const answerWithCustomText = Effect.fnUntraced(function* (id: string, text: string) {
        yield* fake.emit({
          type: "extension_ui_request",
          id,
          method: "select",
          title: "How many replicas?",
          options: [...lines, "3. Type something."],
        });
        const request = yield* takeWaitingRequest();
        yield* runtime.respondToRuntimeRequest({
          requestId: request.requestId,
          answers: { [request.questions[0]!.id]: text },
        });
        const selectResponse = yield* fake.takeRequest("extension_ui_response");
        assert.equal(selectResponse["value"], "3. Type something.");
      });
      // The extension reads a bare number sent as the select's value as that option.
      yield* answerWithCustomText("ui-ask", "2");
      yield* answerWithCustomText("ui-ask-parallel", "3. Type something.");
      // Parallel dialogs can arrive before the follow-up input, including a multi-select of the
      // same question, which the extension asks as an input with a non-empty placeholder.
      const multiSelectTitle = `How many replicas?\n\n${lines.join("\n")}\n\nEnter the numbers of all that apply.`;
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-multi",
        method: "input",
        title: multiSelectTitle,
        placeholder: "1,3; custom answer",
      });
      // Another extension's blank-placeholder input that only shares the question is asked.
      const unrelatedTitle = "How many replicas?\n\nEnter the release note:";
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-unrelated",
        method: "input",
        title: unrelatedTitle,
        placeholder: "",
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-other",
        method: "input",
        title: "Anything else?",
      });
      assert.equal((yield* takeWaitingRequest()).title, multiSelectTitle);
      assert.equal((yield* takeWaitingRequest()).title, unrelatedTitle);
      assert.equal((yield* takeWaitingRequest()).title, "Anything else?");
      for (const [id, value] of [
        ["ui-custom", "2"],
        ["ui-custom-parallel", "3. Type something."],
      ]) {
        yield* fake.emit({
          type: "extension_ui_request",
          id,
          method: "input",
          title: followUpTitle,
          placeholder: "",
        });
        const nextTitle = `Next question after ${id}?`;
        yield* fake.emit({
          type: "extension_ui_request",
          id: `next-${id}`,
          method: "input",
          title: nextTitle,
        });
        assert.equal((yield* takeWaitingRequest()).questions[0]?.id, `next-${id}`);
        const inputResponse = yield* fake.takeRequest("extension_ui_response");
        assert.deepEqual({ id: inputResponse["id"], value: inputResponse["value"] }, { id, value });
      }
      // An answer staged when the turn ends is dropped, so a later matching input is asked.
      yield* answerWithCustomText("ui-ask-late", "7");
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-custom-late",
        method: "input",
        title: followUpTitle,
        placeholder: "",
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-after",
        method: "input",
        title: "Anything else?",
      });
      assert.equal((yield* takeWaitingRequest()).title, followUpTitle);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["Which database?\n1. Postgres\n2. Type something.\nType your answer:", "   "])(
    "asks an input dialog's title when its placeholder is blank, with title '%s'",
    (title) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({
          type: "extension_ui_request",
          id: "ui-input",
          method: "input",
          title,
          placeholder: "",
        });
        const event = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
        );
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
          return assert.fail("expected a user input request");
        }
        const question = decodeUserInputQuestions(event.turnItem.questions)[0]!;
        assert.equal(question.header, "Question");
        assert.equal(question.question, title.trim() ? title : "Question");
        yield* runtime.respondToRuntimeRequest({
          requestId: event.turnItem.requestId,
          answers: { "ui-input": "SQLite" },
        });
        const response = yield* fake.takeRequest("extension_ui_response");
        assert.equal(response["value"], "SQLite");
        assert.isUndefined(response["cancelled"]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the complete editor prefill editable and returns exact edited text", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const prefill = `  fix(server): retain full editor content\n\n${"detail\n".repeat(500)}  `;
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-editor",
        method: "editor",
        title: "Commit message",
        prefill,
      });
      const event = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request")
        return;
      assert.equal(event.turnItem.questions[0]?.initialAnswer, prefill);
      assert.deepEqual(event.turnItem.questions[0]?.options, []);
      assert.equal(event.turnItem.questions[0]?.header, "Question");
      assert.equal(event.turnItem.questions[0]?.question, "Commit message");
      const edited = "  fix(server): edited commit message\n\n";
      yield* runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { "ui-editor": edited },
      });
      const response = yield* fake.takeRequest("extension_ui_response");
      assert.equal(response["value"], edited);
      assert.isUndefined(response["cancelled"]);
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-editor-cleared",
        method: "editor",
        title: "Commit message",
        prefill,
      });
      const cleared = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "user_input_request" &&
          event.turnItem.questions.some((question) => question.id === "ui-editor-cleared"),
      );
      if (cleared.type !== "turn_item.updated" || cleared.turnItem.type !== "user_input_request")
        return;
      yield* runtime.respondToRuntimeRequest({
        requestId: cleared.turnItem.requestId,
        answers: { "ui-editor-cleared": "" },
      });
      const emptyResponse = yield* fake.takeRequest("extension_ui_response");
      assert.equal(emptyResponse["value"], "");
      assert.isUndefined(emptyResponse["cancelled"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("raises bridge edit confirmations as file-change approvals", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      for (const [id, title, requestKind] of [
        ["ui-edit", "Allow edit?", "file-change"],
        ["ui-bash", "Allow bash?", "command"],
        ["ui-ext", "Deploy to staging?", "command"],
      ] as const) {
        yield* fake.emit({ type: "extension_ui_request", id, method: "confirm", title });
        const item = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        );
        assert.isTrue(
          item.type === "turn_item.updated" &&
            item.turnItem.type === "approval_request" &&
            item.turnItem.requestKind === requestKind,
          `${title} should be ${requestKind}`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads a thread snapshot from pi's active branch", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueMessages({
        messages: [
          {
            role: "user",
            content: "hello pi",
            timestamp: 1700000000000,
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "hello back" }],
            timestamp: 1700000001000,
          },
          { role: "toolResult", content: [] },
        ],
      });
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      assert.equal(snapshot.messages.length, 2);
      assert.equal(snapshot.messages[0]!.role, "user");
      assert.equal(snapshot.messages[0]!.text, "hello pi");
      assert.equal(snapshot.messages[1]!.role, "assistant");
      assert.equal(snapshot.messages[1]!.text, "hello back");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps snapshot message identities distinct across native sessions", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const first = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const messages = {
        messages: [{ role: "user", content: "same text", timestamp: 1700000000000 }],
      };
      fake.queueMessages(messages);
      const a = yield* runtime.readThreadSnapshot({ providerThread: first });
      fake.queueState({ sessionFile: "/fake/another-session.jsonl" });
      const second = yield* runtime.ensureThread({
        threadId: ThreadId.make("second-thread"),
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: {
          ...first,
          nativeThreadRef: {
            driver: PI_PROVIDER,
            nativeId: "/fake/another-session.jsonl",
            strength: "strong",
          },
        },
      });
      fake.queueMessages(messages);
      const b = yield* runtime.readThreadSnapshot({ providerThread: second });
      assert.notEqual(a.messages[0]!.id, b.messages[0]!.id);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects a nonpersistent session UUID instead of treating it as a resumable path", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      fake.queueState({ sessionFile: undefined });
      const result = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        })
        .pipe(Effect.result);
      assert.equal(result._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["settled", "outer-id", "outer-idless", "install-id", "install-idless"])(
    "waits for a settled turn's late prompt ACK before accepting the next turn: %s",
    (boundary) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const interrupted = boundary !== "settled";
        const atInstall = boundary.startsWith("install-");
        // Suspend the next start before another turn acquires and releases ownership.
        if (atInstall) fake.deferNextModelSelection();
        let next = atInstall
          ? yield* startTurn(
              runtime,
              providerThread,
              "default",
              [],
              "Second turn",
              modelSelection("xai/grok-4.6"),
              2,
            ).pipe(Effect.result, Effect.forkScoped)
          : null;
        const modelRequest = atInstall ? yield* fake.takeRequest("set_model") : null;
        if (interrupted) fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread, "default", [], "/my-command");
        const firstPrompt = yield* fake.takeRequest("prompt");
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        assert.isTrue(running.type === "provider_turn.updated");
        if (running.type !== "provider_turn.updated") return;
        if (interrupted) {
          const active = yield* startTurn(runtime, providerThread).pipe(Effect.result);
          assert.isTrue(
            active._tag === "Failure" &&
              isProviderProtocolError(active.failure.cause) &&
              active.failure.cause.reason === "previous_turn_active",
          );
          fake.deferNextLifecycle("prompt");
          yield* runtime.steerTurn({
            providerThread,
            providerTurnId: running.providerTurn.id,
            threadId: THREAD_ID,
            runId: RunId.make("run:thread-pi-test:1"),
            message: {
              messageId: "message:old-steer" as never,
              text: "Old steer",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          yield* fake.takeRequest("prompt");
          yield* fake.emit({
            type: "extension_ui_request",
            id: "old-dialog",
            method: "confirm",
            title: "Old dialog",
          });
          yield* takeEvent(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          );
          yield* runtime.interruptTurn({ providerThread, providerTurnId: running.providerTurn.id });
        } else {
          yield* fake.emit({ type: "agent_start" });
        }
        yield* fake.emit({ type: "agent_settled" });
        const firstTerminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(
          firstTerminal.type === "turn.terminal" &&
            firstTerminal.status === (interrupted ? "interrupted" : "completed"),
        );

        fake.deferNextLifecycle("prompt");
        if (next === null) {
          next = yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            "Second turn",
            undefined,
            2,
          ).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        }
        if (modelRequest !== null) {
          yield* fake.emit({
            type: "response",
            id: modelRequest["id"],
            command: "set_model",
            success: true,
            data: { provider: "xai", id: "grok-4.6" },
          });
        }
        if (interrupted) {
          yield* fake.emit({
            type: "extension_ui_request",
            id: "old-ack-barrier",
            method: "confirm",
            title: "Old input acknowledged",
          });
          const barrier = yield* takeEvent((event) => event.type === "runtime_request.updated");
          assert.isTrue(barrier.type === "runtime_request.updated");
          if (barrier.type !== "runtime_request.updated") return;
          yield* runtime.respondToRuntimeRequest({
            requestId: barrier.runtimeRequest.id,
            decision: "decline",
          });
          yield* fake.takeRequest("extension_ui_response");
          assert.isUndefined(next.pollUnsafe());
          assert.lengthOf(
            fake.allRequests().filter((request) => request["type"] === "prompt"),
            2,
          );
          yield* fake.emit({
            type: "response",
            command: "prompt",
            success: false,
            ...(boundary.endsWith("idless") ? {} : { id: firstPrompt["id"] }),
            error: "late command rejection",
          });
          // Duplicate and unknown IDs cannot consume the remaining old steer.
          for (const id of [firstPrompt["id"], "unknown-prompt"]) {
            yield* fake.emit({ type: "response", id, command: "prompt", success: true });
          }
          yield* fake.emit({
            type: "extension_ui_request",
            id: "partial-ack-barrier",
            method: "confirm",
            title: "Partial ACK",
          });
          const partial = yield* takeEvent(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          );
          assert.isTrue(partial.type === "runtime_request.updated");
          assert.isUndefined(next.pollUnsafe());
          assert.lengthOf(
            fake.allRequests().filter((request) => request["type"] === "prompt"),
            2,
          );
          yield* fake.emit({ type: "response", command: "prompt", success: true });
        }
        assert.equal((yield* Fiber.join(next))._tag, "Success");
        yield* fake.takeRequest("prompt");
        yield* fake.emit({
          type: "response",
          id: firstPrompt["id"],
          command: "prompt",
          success: false,
          error: "late command rejection",
        });
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const secondTerminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(
          secondTerminal.type === "turn.terminal" && secondTerminal.status === "completed",
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { boundary: "outer", end: "session" },
    { boundary: "outer", end: "transport" },
    { boundary: "outer", end: "caller" },
    { boundary: "install", end: "session" },
    { boundary: "install", end: "transport" },
    { boundary: "install", end: "caller" },
  ])(
    "settles an ACK-blocked start on $end cancellation at $boundary admission",
    ({ boundary, end }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const runtimeScope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(runtimeScope, Exit.void));
        const { runtime, takeEvent } = yield* openRuntime(fake).pipe(Scope.provide(runtimeScope));
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        if (boundary === "install") fake.deferNextModelSelection();
        let next =
          boundary === "install"
            ? yield* startTurn(
                runtime,
                providerThread,
                "default",
                [],
                "Second turn",
                modelSelection("xai/grok-4.6"),
                2,
              ).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))
            : null;
        const modelRequest = next === null ? null : yield* fake.takeRequest("set_model");
        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread);
        const oldPrompt = yield* fake.takeRequest("prompt");
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        assert.isTrue(running.type === "provider_turn.updated");
        if (running.type !== "provider_turn.updated") return;
        yield* runtime.interruptTurn({ providerThread, providerTurnId: running.providerTurn.id });
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
        if (next === null) {
          next = yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            "Second turn",
            undefined,
            2,
          ).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        }
        if (modelRequest !== null) {
          yield* fake.emit({
            type: "response",
            id: modelRequest["id"],
            command: "set_model",
            success: true,
            data: { provider: "xai", id: "grok-4.6" },
          });
        }
        yield* fake.emit({
          type: "extension_ui_request",
          id: "lifecycle-barrier",
          method: "confirm",
          title: "Pending ACK",
        });
        const dialog = yield* takeEvent(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        assert.isTrue(dialog.type === "runtime_request.updated");
        assert.isUndefined(next.pollUnsafe());
        assert.lengthOf(
          fake.allRequests().filter((request) => request["type"] === "prompt"),
          1,
        );
        if (end === "caller") {
          yield* Fiber.interrupt(next);
          assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(next)));
          const replacement = yield* startTurn(
            runtime,
            providerThread,
            "default",
            [],
            "Replacement",
            undefined,
            3,
          ).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
          assert.isUndefined(replacement.pollUnsafe());
          assert.lengthOf(
            fake.allRequests().filter((request) => request["type"] === "prompt"),
            1,
          );
          yield* fake.emit({
            type: "response",
            id: oldPrompt["id"],
            command: "prompt",
            success: true,
          });
          assert.equal((yield* Fiber.join(replacement))._tag, "Success");
          yield* fake.takeRequest("prompt");
          yield* fake.emit({ type: "agent_start" });
          yield* fake.emit({ type: "agent_settled" });
          const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
          assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
        } else {
          if (end === "session") yield* Scope.close(runtimeScope, Exit.void);
          else yield* fake.closeStdout;
          const failed = yield* Fiber.join(next);
          assert.isTrue(failed._tag === "Failure" && isProviderProtocolError(failed.failure.cause));
          yield* fake.emit({
            type: "response",
            id: oldPrompt["id"],
            command: "prompt",
            success: true,
          });
          assert.equal(
            (yield* startTurn(runtime, providerThread).pipe(Effect.result))._tag,
            "Failure",
          );
          assert.lengthOf(
            fake.allRequests().filter((request) => request["type"] === "prompt"),
            1,
          );
        }
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows compaction progress and completes the same activity row", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "compaction_start", reason: "threshold" });

      const runningNode = yield* takeEvent(
        (event) => event.type === "node.updated" && event.node.kind === "system",
      );
      const runningItem = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      assert.isTrue(
        runningNode.type === "node.updated" &&
          runningNode.node.status === "running" &&
          runningItem.type === "turn_item.updated" &&
          runningItem.turnItem.type === "compaction" &&
          runningItem.turnItem.status === "running" &&
          runningItem.turnItem.title === "Compacting context...",
      );

      yield* fake.emit({
        type: "compaction_end",
        reason: "threshold",
        result: { summary: "smaller", tokensBefore: 200_000, estimatedTokensAfter: 3_400 },
        aborted: false,
        willRetry: false,
      });
      const completedNode = yield* takeEvent(
        (event) => event.type === "node.updated" && event.node.kind === "system",
      );
      const completedItem = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      assert.isTrue(
        runningNode.type === "node.updated" &&
          completedNode.type === "node.updated" &&
          runningItem.type === "turn_item.updated" &&
          runningItem.turnItem.type === "compaction" &&
          completedItem.type === "turn_item.updated" &&
          completedItem.turnItem.type === "compaction" &&
          completedNode.node.id === runningNode.node.id &&
          completedNode.node.status === "completed" &&
          completedItem.turnItem.id === runningItem.turnItem.id &&
          completedItem.turnItem.ordinal === runningItem.turnItem.ordinal &&
          completedItem.turnItem.startedAt === runningItem.turnItem.startedAt &&
          completedItem.turnItem.status === "completed" &&
          completedItem.turnItem.title === "Context compacted" &&
          completedItem.turnItem.beforeTokenCount === 200_000 &&
          completedItem.turnItem.afterTokenCount === 3_400,
      );

      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("uses distinct compaction IDs for first turns in separate threads", () =>
    Effect.gen(function* () {
      const firstFake = yield* makeFakePi;
      const { runtime: firstRuntime, takeEvent: takeFirstEvent } = yield* openRuntime(firstFake);
      const firstProviderThread = yield* firstRuntime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(firstRuntime, firstProviderThread);
      yield* firstFake.takeRequest("prompt");
      yield* firstFake.emit({ type: "agent_start" });
      yield* firstFake.emit({ type: "compaction_start", reason: "threshold" });
      const first = yield* takeFirstEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      const secondThreadId = ThreadId.make("thread-pi-test-second");
      const secondFake = yield* makeFakePi;
      const { runtime: secondRuntime, takeEvent: takeSecondEvent } = yield* openRuntime(
        secondFake,
        "default",
        secondThreadId,
        ProviderSessionId.make("provider-session-pi-test-second"),
      );
      const secondProviderThread = yield* secondRuntime.ensureThread({
        threadId: secondThreadId,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(
        secondRuntime,
        secondProviderThread,
        "default",
        [],
        "Hello from another thread",
        undefined,
        1,
        secondThreadId,
      );
      yield* secondFake.takeRequest("prompt");
      yield* secondFake.emit({ type: "agent_start" });
      yield* secondFake.emit({ type: "compaction_start", reason: "threshold" });
      const second = yield* takeSecondEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      assert.isTrue(
        first.type === "turn_item.updated" &&
          first.turnItem.type === "compaction" &&
          second.type === "turn_item.updated" &&
          second.turnItem.type === "compaction" &&
          first.turnItem.ordinal === second.turnItem.ordinal &&
          first.turnItem.id !== second.turnItem.id,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows aborted compactions as stopped", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      const running = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        aborted: true,
        willRetry: false,
      });
      const stopped = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      assert.isTrue(
        running.type === "turn_item.updated" &&
          running.turnItem.type === "compaction" &&
          stopped.type === "turn_item.updated" &&
          stopped.turnItem.type === "compaction" &&
          stopped.turnItem.id === running.turnItem.id &&
          stopped.turnItem.status === "cancelled" &&
          stopped.turnItem.title === "Context compaction stopped",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the turn open and updates one retry row through final failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");

      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: true });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 3_000,
        errorMessage: "529 overloaded",
      });
      const firstRetry = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        firstRetry.type === "turn_item.updated" &&
          firstRetry.turnItem.type === "error" &&
          firstRetry.turnItem.status === "running" &&
          firstRetry.turnItem.title === "Provider retry" &&
          firstRetry.turnItem.failure.retryable === true &&
          firstRetry.turnItem.retry?.attempt === 1 &&
          firstRetry.turnItem.retry.maxAttempts === 3 &&
          firstRetry.turnItem.retry.retryDelayMs === 3_000,
      );

      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 3,
        maxAttempts: 3,
        delayMs: 12_000,
        errorMessage: "529 still overloaded",
      });
      const lastRetry = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        firstRetry.type === "turn_item.updated" &&
          firstRetry.turnItem.type === "error" &&
          lastRetry.type === "turn_item.updated" &&
          lastRetry.turnItem.type === "error" &&
          lastRetry.turnItem.id === firstRetry.turnItem.id &&
          lastRetry.turnItem.startedAt === firstRetry.turnItem.startedAt &&
          lastRetry.turnItem.retry?.attempt === 3,
      );

      yield* fake.emit({
        type: "auto_retry_end",
        success: false,
        attempt: 3,
        finalError: "529 overloaded",
      });
      const failedRetry = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "failed",
      );
      assert.isTrue(
        firstRetry.type === "turn_item.updated" &&
          firstRetry.turnItem.type === "error" &&
          failedRetry.type === "turn_item.updated" &&
          failedRetry.turnItem.type === "error" &&
          failedRetry.turnItem.id === firstRetry.turnItem.id &&
          failedRetry.turnItem.title === "Provider error" &&
          failedRetry.turnItem.failure.retryable === false &&
          failedRetry.turnItem.retry?.attempt === 3 &&
          failedRetry.turnItem.retry.maxAttempts === 3,
      );
      yield* fake.emit({ type: "agent_settled" });

      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "failed");
      assert.isTrue(
        firstRetry.type === "turn_item.updated" &&
          firstRetry.turnItem.type === "error" &&
          terminal.type === "turn.terminal" &&
          terminal.status === "failed" &&
          terminal.failure.message.includes("overloaded") &&
          terminal.retry?.attempt === 3 &&
          terminal.retry.maxAttempts === 3 &&
          terminal.retryStartedAt === firstRetry.turnItem.startedAt,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("preserves exhausted retry failure through non-retrying compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 5,
        maxAttempts: 5,
        delayMs: 48_000,
        errorMessage: "socket timed out",
      });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      yield* fake.emit({
        type: "auto_retry_end",
        success: false,
        attempt: 5,
        finalError: "socket timed out",
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.status === "failed",
      );
      yield* fake.emit({ type: "compaction_start", reason: "threshold" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );
      yield* fake.emit({
        type: "compaction_end",
        reason: "threshold",
        result: { summary: "smaller", tokensBefore: 200_000, estimatedTokensAfter: 3_400 },
        aborted: false,
        willRetry: false,
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "compaction" &&
          event.turnItem.status === "completed",
      );
      yield* fake.emit({ type: "agent_settled" });

      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(
        terminal.type === "turn.terminal" &&
          terminal.status === "failed" &&
          terminal.failure.message === "socket timed out" &&
          terminal.retry?.attempt === 5 &&
          terminal.retry.maxAttempts === 5,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("marks retry progress recovered when Pi succeeds", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "temporary network failure",
        },
      });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 5,
        delayMs: 3_000,
        errorMessage: "temporary network failure",
      });
      const running = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      // Streamed tool input settles the retry; Pi sends auto_retry_end only after the message ends.
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "{" },
      });
      const recovered = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        running.type === "turn_item.updated" &&
          running.turnItem.type === "error" &&
          recovered.type === "turn_item.updated" &&
          recovered.turnItem.type === "error" &&
          recovered.turnItem.id === running.turnItem.id &&
          recovered.turnItem.status === "completed" &&
          recovered.turnItem.title === "Provider recovered",
      );
      yield* fake.emit({ type: "auto_retry_end", success: true, attempt: 1 });

      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // Streamed text is published on a real timer, so this runs on the live clock.
  it.live("shows only the new reasoning when Pi starts a streaming block again", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      // A provider that reconnects mid-reasoning streams the same block from its start.
      const thinking = (event: Record<string, unknown>) =>
        fake.emit({
          type: "message_update",
          assistantMessageEvent: { contentIndex: 0, ...event },
        });
      const reasoningUpdate = Effect.fnUntraced(function* (
        wanted: (item: { readonly status: string; readonly text: string }) => boolean,
      ) {
        const update = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "reasoning" &&
            wanted(event.turnItem),
        );
        return update.type === "turn_item.updated" && update.turnItem.type === "reasoning"
          ? { status: update.turnItem.status, text: update.turnItem.text }
          : null;
      });
      yield* thinking({ type: "thinking_start" });
      yield* thinking({ type: "thinking_delta", delta: "Abandoned attempt" });
      yield* thinking({ type: "thinking_start" });
      yield* thinking({ type: "thinking_delta", delta: "Replacement attempt" });
      assert.deepEqual(
        yield* reasoningUpdate((item) => item.text.endsWith("Replacement attempt")),
        {
          status: "running",
          text: "Replacement attempt",
        },
      );
      // A third attempt that ends with no reasoning leaves nothing of the second on screen.
      yield* thinking({ type: "thinking_start" });
      yield* thinking({ type: "thinking_end" });
      assert.deepEqual(yield* reasoningUpdate((item) => item.status === "completed"), {
        status: "completed",
        text: "",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not show an empty text block that outlives the stream flush", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const text = (event: Record<string, unknown>) =>
        fake.emit({ type: "message_update", assistantMessageEvent: event });
      // Gemini sends an empty text part on tool-use steps; it stays open past one flush.
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* text({ type: "text_start", contentIndex: 0 });
      yield* text({ type: "text_delta", contentIndex: 0, delta: "" });
      yield* fake.emit({ type: "tool_execution_start", toolCallId: "read-call", toolName: "read" });
      yield* takeEvent((event) => event.type === "turn_item.updated");
      yield* TestClock.adjust(Duration.millis(120));
      yield* text({ type: "text_end", contentIndex: 0, content: "" });
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* text({ type: "text_end", contentIndex: 0, content: "Answer" });
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "agent_settled" });
      const texts: Array<string> = [];
      while (true) {
        const event = yield* takeEvent(
          (event) => event.type === "message.updated" || event.type === "turn.terminal",
        );
        if (event.type !== "message.updated") break;
        texts.push(event.message.text);
      }
      assert.deepEqual(texts, ["Answer"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      pi: "clears its native queue",
      clearQueue: { steering: ["Use the other file", ""], followUp: ["Then summarize"] },
      notices: [
        "Stop cleared 3 queued messages Pi had not read:\n\nUse the other file\n\nThen summarize",
      ],
    },
    { pi: "predates clear_queue", clearQueue: "unknown_command", notices: [] },
  ] as const)("Stop aborts and retires Pi when it $pi", ({ clearQueue, notices }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.setClearQueue(clearQueue);
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const runningTurn = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        runningTurn.type === "provider_turn.updated" ? runningTurn.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: providerTurnId!,
        requestRuntimeRestart: true,
      });
      yield* fake.takeRequest("abort");
      assert.deepEqual(
        fake
          .allRequests()
          .map((request) => request["type"])
          .filter((type) => type === "clear_queue" || type === "abort"),
        ["clear_queue", "abort"],
      );
      const emitted: Array<string> = [];
      yield* takeEvent((event) => {
        if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice")
          emitted.push(event.turnItem.message);
        return (
          event.type === "provider_session.updated" && event.providerSession.status === "stopped"
        );
      });
      assert.deepEqual<ReadonlyArray<string>>(emitted, notices);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops active retry progress when the turn is interrupted", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      const runningTurn = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        runningTurn.type === "provider_turn.updated" ? runningTurn.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);

      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 2,
        maxAttempts: 5,
        delayMs: 6_000,
        errorMessage: "temporary network failure",
      });
      const retrying = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
      yield* fake.takeRequest("abort");
      yield* fake.emit({ type: "agent_settled" });

      const stopped = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        retrying.type === "turn_item.updated" &&
          retrying.turnItem.type === "error" &&
          stopped.type === "turn_item.updated" &&
          stopped.turnItem.type === "error" &&
          stopped.turnItem.id === retrying.turnItem.id &&
          stopped.turnItem.status === "interrupted" &&
          stopped.turnItem.title === "Provider retry stopped",
      );
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps extension-started compaction and recovery in the settled turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });

      fake.queueState({ isStreaming: false, isCompacting: true, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      fake.queueState({ isStreaming: true, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      yield* fake.emit({ type: "agent_start" });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "compaction" &&
          event.turnItem.status === "completed",
      );
      yield* fake.takeRequest("get_state");

      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("delivers a turn-start prompt sent during detached compaction once it ends", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      const first = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(first.type === "turn.terminal" && first.status === "completed");

      fake.setCompacting(true);
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      // The dialog proves the pump observed compaction_start before the prompt.
      yield* fake.emit({
        type: "extension_ui_request",
        id: "detached-compaction-dialog",
        method: "confirm",
        title: "Continue?",
      });
      yield* takeEvent((event) => event.type === "runtime_request.updated");
      yield* startTurn(
        runtime,
        providerThread,
        "default",
        [],
        "Sent during compaction",
        undefined,
        2,
      );
      // Writes go out in order, so this round trip flushes any prompt sent before it.
      yield* runtime.readThreadSnapshot({ providerThread });
      fake.setCompacting(false);
      const compactionEnded = fake.allRequests().length;
      assert.isFalse(
        fake
          .allRequests()
          .some(
            (request) =>
              request["type"] === "prompt" && request["message"] === "Sent during compaction",
          ),
      );
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      const delivered = yield* fake.takeRequest("prompt");
      assert.equal(delivered["message"], "Sent during compaction");
      yield* fake.emit({ type: "agent_start" });
      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.equal(
        fake
          .allRequests()
          .slice(compactionEnded)
          .filter(
            (request) =>
              request["type"] === "prompt" && request["message"] === "Sent during compaction",
          ).length,
        1,
      );
      assert.isTrue(
        terminal.type === "turn.terminal" && terminal.status === "completed",
        `turn ended ${terminal.type === "turn.terminal" ? terminal.status : terminal.type}`,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { error: PI_COMPACTING_PROMPT_ERROR, retried: true },
    { error: "Model unavailable", retried: false },
  ])(
    "retries a prompt Pi rejected because compaction started first, retried=$retried",
    ({ error, retried }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "response", command: "prompt", success: true });
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* fake.takeRequest("get_state");
        yield* takeEvent((event) => event.type === "turn.terminal");

        fake.deferNextLifecycle("prompt");
        yield* startTurn(runtime, providerThread, "default", [], "Raced compaction", undefined, 2);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        yield* fake.emit({
          type: "response",
          command: "prompt",
          success: false,
          error,
        });
        if (!retried) {
          const failed = yield* takeEvent((event) => event.type === "turn.terminal");
          assert.isTrue(
            failed.type === "turn.terminal" &&
              failed.status === "failed" &&
              failed.failure.message === error,
          );
          return;
        }
        const compactionEnded = fake.allRequests().length;
        yield* fake.emit({ type: "compaction_end", result: null, aborted: true });
        const retriedPrompt = yield* fake.takeRequest("prompt");
        assert.equal(retriedPrompt["message"], "Raced compaction");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(
          terminal.type === "turn.terminal" && terminal.status === "completed",
          `turn ended ${terminal.type === "turn.terminal" ? terminal.status : terminal.type}`,
        );
        assert.equal(
          fake
            .allRequests()
            .slice(compactionEnded)
            .filter((request) => request["type"] === "prompt").length,
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([{ restart: false }, { restart: true }])(
    "restarts Pi when Stop interrupts a prompt held for detached compaction, restart=$restart",
    ({ restart }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, takeEvent } = yield* openRuntime(fake);
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        yield* fake.emit({ type: "agent_settled" });
        yield* fake.takeRequest("get_state");
        yield* takeEvent((event) => event.type === "turn.terminal");

        fake.setCompacting(true);
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        // The dialog proves the pump observed compaction_start before the prompt.
        yield* fake.emit({
          type: "extension_ui_request",
          id: "held-prompt-dialog",
          method: "confirm",
          title: "Continue?",
        });
        yield* takeEvent((event) => event.type === "runtime_request.updated");
        yield* startTurn(runtime, providerThread, "default", [], "Held prompt", undefined, 2);
        // Writes go out in order, so this round trip flushes any prompt sent before it.
        yield* runtime.readThreadSnapshot({ providerThread });
        assert.isFalse(
          fake
            .allRequests()
            .some(
              (request) => request["type"] === "prompt" && request["message"] === "Held prompt",
            ),
        );
        const running = yield* takeEvent(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.status === "running" &&
            event.providerTurn.ordinal === 2,
        );
        const providerTurnId =
          running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
        assert.isDefined(providerTurnId);

        const interruptedAt = fake.allRequests().length;
        if (restart) {
          fake.deferNextLifecycle("abort");
          const stop = yield* Effect.forkChild(
            runtime.interruptTurn({
              providerThread,
              providerTurnId: providerTurnId!,
              requestRuntimeRestart: true,
            }),
          );
          const abort = yield* fake.takeRequest("abort");
          // The abort ends compaction before Pi exits; the stopped turn's prompt stays held.
          fake.setCompacting(false);
          yield* fake.emit({
            type: "compaction_end",
            reason: "manual",
            result: null,
            aborted: true,
          });
          yield* fake.emit({
            type: "extension_ui_request",
            id: "after-compaction-dialog",
            method: "confirm",
            title: "Continue?",
          });
          yield* takeEvent((event) => event.type === "runtime_request.updated");
          yield* fake.emit({ type: "response", id: abort["id"], command: "abort", success: true });
          yield* Fiber.join(stop);
        } else {
          yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
          assert.isFalse(fake.allRequests().some((request) => request["type"] === "abort"));
        }
        yield* fake.closeStdout;
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
        assert.isFalse(
          fake
            .allRequests()
            .slice(interruptedAt)
            .some((request) => request["type"] === "prompt"),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("delivers a steer sent during in-turn compaction once it ends", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      yield* fake.emit({ type: "agent_start" });
      fake.queueState({ isStreaming: false, isCompacting: true, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      fake.setCompacting(true);
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId: "message:thread-pi-test:steer-during-compaction" as never,
          text: "Steer during compaction",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      fake.setCompacting(false);
      const compactionEnded = fake.allRequests().length;
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      const delivered = yield* fake.takeRequest("prompt");
      assert.equal(delivered["message"], "Steer during compaction");
      yield* fake.emit({ type: "agent_start" });
      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.equal(
        fake
          .allRequests()
          .slice(compactionEnded)
          .filter(
            (request) =>
              request["type"] === "prompt" && request["message"] === "Steer during compaction",
          ).length,
        1,
      );
      assert.isTrue(
        terminal.type === "turn.terminal" && terminal.status === "completed",
        `turn ended ${terminal.type === "turn.terminal" ? terminal.status : terminal.type}`,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps working after a settle probe fails before detached compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });

      fake.failNextState();
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "compaction" &&
          event.turnItem.status === "completed",
      );
      yield* fake.takeRequest("get_state");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("restarts Pi when Stop interrupts detached compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      assert.equal(running.type, "provider_turn.updated");
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      yield* fake.emit({ type: "agent_start" });

      fake.queueState({ isStreaming: false, isCompacting: true, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
      );

      yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
      assert.isFalse(fake.allRequests().some((request) => request["type"] === "abort"));
      yield* fake.closeStdout;
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { outcome: "Pi reads it", status: "completed" },
    { outcome: "Stop clears it unread", status: "cancelled" },
  ] as const)("reports a queued steer unread until $outcome", ({ status }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.setClearQueue({ steering: ["Steer behind a command"], followUp: [] });
      fake.setStreaming(false);
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      fake.setStreaming(true);
      yield* fake.emit({ type: "agent_start" });

      const messageId = "message:thread-pi-test:queued-steer" as never;
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId,
          text: "Steer behind a command",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      const queued = yield* takeEvent((event) => event.type === "steer.updated");
      assert.deepInclude(queued, { messageId, status: "pending" });

      if (status === "completed") {
        yield* fake.emit({ type: "message_start", message: { role: "user" } });
      } else {
        yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
        yield* fake.takeRequest("abort");
        fake.setStreaming(false);
        yield* fake.emit({ type: "agent_settled", aborted: true });
      }
      const settled = yield* takeEvent((event) => event.type === "steer.updated");
      assert.deepInclude(settled, { messageId, status });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("does not report an unread steer as delivered when Pi exits", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      fake.setStreaming(true);
      yield* fake.emit({ type: "agent_start" });

      const messageId = "message:thread-pi-test:exit-steer" as never;
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId,
          text: "Queued behind a tool",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.deepInclude(yield* takeEvent((event) => event.type === "steer.updated"), {
        messageId,
        status: "pending",
      });
      yield* fake.closeStdout;
      const cancelled = yield* takeEvent(
        (event) => event.type === "steer.updated" && event.status !== "pending",
      );
      assert.deepInclude(cancelled, { messageId, status: "cancelled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.equal(terminal.type === "turn.terminal" && terminal.status, "failed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("moves a steer after the reply Pi finished before reading it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.setClearQueue({ steering: ["Add a table"], followUp: [] });
      fake.setStreaming(false);
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      fake.setStreaming(true);
      yield* fake.emit({ type: "agent_start" });

      const messageId = "message:thread-pi-test:steer-while-thinking" as never;
      yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId,
          text: "Add a table",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* takeEvent((event) => event.type === "steer.updated");

      yield* fake.emit({ type: "message_start", message: { role: "user" } });
      const read = yield* takeEvent((event) => event.type === "steer.updated");
      assert.deepInclude(read, { messageId, status: "completed", atPromptStart: true });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { handled: false, steer: "starts" },
    { handled: true, steer: "starts" },
    { handled: true, steer: "handled" },
    { handled: true, steer: "rejected" },
    { handled: true, steer: "compact-accepted" },
    { handled: true, steer: "compact-rejected" },
    { handled: false, steer: "compact-accepted" },
    { handled: false, steer: "compact-rejected" },
    { handled: true, steer: "compact-queued-accepted" },
    { handled: true, steer: "compact-queued-rejected" },
  ])("ignores stale idle probes, handled=$handled steer=$steer", ({ handled, steer }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      if (handled) fake.deferNextLifecycle("prompt");
      yield* startTurn(runtime, providerThread);
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      assert.equal(running.type, "provider_turn.updated");
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      assert.isDefined(providerTurnId);
      if (!handled) yield* fake.emit({ type: "agent_start" });

      fake.deferNextState();
      yield* fake.emit(
        handled
          ? {
              type: "response",
              command: "prompt",
              success: true,
              data: { disposition: "handled" },
            }
          : { type: "agent_settled" },
      );
      yield* fake.takeRequest("get_state");
      const compact = steer.startsWith("compact-");
      fake.deferNextLifecycle("prompt");
      const steerInput = {
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId: "message:thread-pi-test:late-steer" as never,
          text: compact ? "/compact" : "Continue after settlement",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      } satisfies ProviderAdapter.ProviderAdapterV2SteerInput;
      yield* runtime.steerTurn(steerInput);
      const steeredPrompt = yield* fake.takeRequest(compact ? "compact" : "prompt");
      yield* fake.resolveDeferredState({
        isStreaming: false,
        isCompacting: false,
        pendingMessageCount: 0,
      });
      if (compact) {
        if (steer.startsWith("compact-queued-")) {
          yield* runtime.steerTurn(steerInput);
          yield* fake.takeRequest("compact");
          // Put a current probe before a notice in the pump, independent of fork scheduling.
          for (const acknowledged of [false, true]) {
            if (acknowledged) {
              yield* fake.emit({ type: "response", command: "compact", success: true });
              yield* fake.takeRequest("get_state");
            }
            yield* fake.emit({
              type: "t3.settle_probe",
              providerTurnId,
              settleProbeGeneration: 2,
              data: { isStreaming: false, isCompacting: false, pendingMessageCount: 0 },
            });
            yield* fake.emit({
              type: "extension_ui_request",
              method: "notify",
              message: "Compact acknowledgment still pending",
            });
            const barrier = yield* takeEvent(
              (event) =>
                event.type === "turn.terminal" ||
                (event.type === "turn_item.updated" && event.turnItem.type === "system_notice"),
            );
            assert.equal(barrier.type, "turn_item.updated");
            assert.equal(runtime.providerSession.status, "running");
          }
        }
        yield* fake.emit({
          type: "response",
          command: "compact",
          success: !steer.endsWith("rejected"),
          error: "Compact refused",
        });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
        return;
      }
      if (steer !== "starts") {
        yield* fake.emit({
          type: "response",
          id: steeredPrompt["id"],
          command: "prompt",
          success: steer === "handled",
          data: { disposition: "handled" },
          error: steer === "rejected" ? "Input refused" : undefined,
        });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
        return;
      }

      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Recovered" },
      });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Recovered" }],
          stopReason: "stop",
        },
      });
      const assistantItem = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.streaming === false,
      );
      assert.isTrue(
        assistantItem.type === "turn_item.updated" &&
          assistantItem.turnItem.type === "assistant_message" &&
          assistantItem.turnItem.text === "Recovered",
      );

      yield* fake.emit({
        type: "response",
        id: steeredPrompt["id"],
        command: "prompt",
        success: true,
        data: { disposition: "started" },
      });
      fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "predicts the next prompt in a guarded copy of the session after a completed turn",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const sessionFile = `${dir}/live.jsonl`;
        const live = [
          JSON.stringify({ type: "session", version: 3, id: "s", cwd: dir }),
          JSON.stringify(sessionMessage("u1", null, "user", 1)),
          "",
        ].join("\n");
        yield* fs.writeFileString(sessionFile, live);
        const fake = yield* makeFakePi;
        fake.reloadExtensions(sessionFile);
        const footer =
          "\n\n\x1b[38;2;136;136;136m✻ Turn took 4s (Total time 141h 29m 39s · 147 turns)\x1b[0m";
        const forkFake: FakePi = yield* makeFakePiWithResponses((record, response) =>
          record["type"] === "prompt"
            ? Effect.gen(function* () {
                yield* forkFake.emit(response);
                yield* forkFake.emit({
                  type: "message_start",
                  message: { role: "assistant" },
                });
                yield* forkFake.emit({
                  type: "message_update",
                  assistantMessageEvent: {
                    type: "text_delta",
                    contentIndex: 0,
                    delta: "  add tests ",
                  },
                });
                yield* forkFake.emit({
                  type: "message_update",
                  assistantMessageEvent: {
                    type: "text_delta",
                    contentIndex: 0,
                    delta: "for subtract",
                  },
                });
                yield* forkFake.emit({
                  type: "message_update",
                  assistantMessageEvent: {
                    type: "text_end",
                    contentIndex: 0,
                    content: "  add tests for subtract",
                  },
                });
                yield* forkFake.emit({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: `  add tests for subtract${footer}` }],
                  },
                });
                return { type: "agent_settled" };
              })
            : Effect.succeed(response),
        );
        const { runtime, takeEvent } = yield* openRuntime(
          fake,
          "openai/model-a",
          THREAD_ID,
          SESSION_ID,
          forkFake,
          undefined,
          undefined,
          Effect.succeed(true),
        );
        const thread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("openai/model-a"),
          runtimePolicy,
        });
        yield* startTurn(
          runtime,
          thread,
          "openai/model-a",
          [],
          "Review this change.",
          undefined,
          1,
          THREAD_ID,
          false,
          runtimePolicy,
          { createdBy: "agent", creationSource: "mcp" },
        );
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_start" });
        const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
        assert.isTrue(running.type === "provider_turn.updated");
        if (running.type !== "provider_turn.updated") return;
        yield* runtime.steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make(`run:${THREAD_ID}:1`),
          providerThread: thread,
          providerTurnId: running.providerTurn.id,
          message: {
            messageId: "message:suggestion-steer" as never,
            text: "Add a subtract function.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* fake.takeRequest("prompt");
        yield* fake.emit({ type: "agent_settled" });
        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
        const suggestion = yield* takeEvent((event) => event.type === "prompt_suggestion.updated");
        assert.deepEqual(suggestion, {
          type: "prompt_suggestion.updated",
          driver: PI_PROVIDER,
          threadId: THREAD_ID,
          runId: RunId.make(`run:${THREAD_ID}:1`),
          text: "add tests for subtract",
        });
        const copyArgs = forkFake.lastSpawn().args;
        assert.isFalse(copyArgs.includes("--no-tools") || copyArgs.includes("--no-extensions"));
        const extensions = copyArgs.flatMap((arg, i) =>
          copyArgs[i - 1] === "--extension" ? [arg] : [],
        );
        assert.lengthOf(extensions, 2);
        assert.equal(
          forkFake.lastSpawn().env["T3_PI_CACHE_SESSION_ID"],
          "00000000-0000-4000-8000-000000000002",
        );
        assert.isTrue(extensions.some((arg) => arg.endsWith("suggestion-guard.ts")));
        assert.notEqual(copyArgs[copyArgs.indexOf("--fork") + 1], sessionFile);
        const copyRequests = forkFake.allRequests();
        assert.isTrue(
          copyRequests.some((r) => r["type"] === "set_model" && r["provider"] === "openai"),
        );
        assert.isTrue(
          copyRequests.some(
            (r) => r["type"] === "prompt" && r["message"] === PROMPT_SUGGESTION_INSTRUCTION,
          ),
        );
        assert.equal(yield* fs.readFileString(sessionFile), live);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("PiRpc framing", () => {
  it.effect("reassembles records and warns when dropping oversized records", () => {
    const warnings: Array<ReadonlyArray<unknown>> = [];
    const warned = Deferred.makeUnsafe<void>();
    const logCapture = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn" && Array.isArray(message)) {
        warnings.push(message);
        Deferred.doneUnsafe(warned, Effect.void);
      }
    });
    return Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(FAKE_PID),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.fromQueue(stdout),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const push = (text: string) =>
        Queue.offer(stdout, new TextEncoder().encode(text)).pipe(Effect.asVoid);
      yield* push('{"type":"agent_');
      yield* push('start"}\r\n{"type":"agent_settled"}\nnot json\n{"type":"queue_update"}\n');

      const head = '{"type":"must_not_emit","text":"';
      yield* push(head);
      const chunk = new TextEncoder().encode("x".repeat(8 * 1024 * 1024));
      for (let index = 0; index < 32; index++) yield* Queue.offer(stdout, chunk);
      yield* Deferred.await(warned);
      yield* push('"}\n{"type":"after_oversized"}\n');

      const first = yield* Queue.take(connection.events);
      assert.equal(first["type"], "agent_start");
      const second = yield* Queue.take(connection.events);
      assert.equal(second["type"], "agent_settled");
      const third = yield* Queue.take(connection.events);
      assert.equal(third["type"], "queue_update");
      assert.equal((yield* Queue.take(connection.events))["type"], "after_oversized");
      assert.lengthOf(warnings, 1);
      const [text, annotations] = warnings[0] ?? [];
      assert.equal(text, "Dropping oversized pi stdout record.");
      assert.deepEqual(annotations, {
        recordLength: head.length + 28 * chunk.length,
        maxRecordLength: 232084864,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(NodeServices.layer, Logger.layer([logCapture], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("fails the pending request when its response is oversized instead of timing out", () =>
    Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const requested = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(FAKE_PID),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach(() => Deferred.succeed(requested, undefined)),
            stdout: Stream.fromQueue(stdout),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const listing = yield* connection
        .request({ type: "get_entries" }, 15_000)
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(requested);
      const push = (text: string) =>
        Queue.offer(stdout, new TextEncoder().encode(text)).pipe(Effect.asVoid);
      yield* push(
        '{"id":"t3-0","type":"response","command":"get_entries","success":true,"data":{"entries":[{"text":"',
      );
      const chunk = new TextEncoder().encode("x".repeat(8 * 1024 * 1024));
      for (let i = 0; i < 32; i++) yield* Queue.offer(stdout, chunk);
      yield* push('"}]}}\n{"type":"after_oversized"}\n');
      assert.equal((yield* Queue.take(connection.events))["type"], "after_oversized");

      yield* TestClock.adjust(Duration.millis(15_000));
      const exit = yield* Fiber.join(listing);
      assert.isTrue(Exit.isFailure(exit));
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      assert.notInstanceOf(error, PiRpcTimeoutError);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("PiRpc early process exit", () => {
  const makeHandle = (options: {
    readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>;
    readonly stderr: Stream.Stream<Uint8Array>;
  }) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(FAKE_PID),
      exitCode: options.exitCode,
      exitStatus: Effect.map(options.exitCode, (code) => ({ _tag: "Exited", code })),
      isRunning: Effect.succeed(true),
      kill: () => Effect.void,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: options.stderr,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });

  it.effect("reports a nonzero exit code instead of an unexplained stdout close", () =>
    Effect.gen(function* () {
      const secret = "API_KEY=super-secret\n";
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            stderr: Stream.fromIterable([new TextEncoder().encode(secret)]),
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const error = yield* Queue.take(connection.events).pipe(Effect.flip);
      assert.equal(error._tag, "PiRpcError");
      assert.equal(error.operation, "read");
      assert.equal(error.detail, "pi process exited with code 1");
      assert.isFalse((error.detail ?? "").includes("API_KEY"));
      assert.isFalse((error.detail ?? "").includes("super-secret"));
      assert.isFalse(error.message.includes("API_KEY"));
      assert.isFalse(error.message.includes("super-secret"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("PiRpc teardown", () => {
  // Like pi, quits once stdin ends; it survives SIGTERM, so teardown's SIGKILL ends it otherwise.
  const recordShutdownCues = `
const fs = require("node:fs");
const note = (cue) => fs.appendFileSync(process.argv[1], cue + "\\n");
process.on("SIGTERM", () => note("SIGTERM"));
process.stdin.on("end", () => note("stdin end")).resume();
process.stdout.write('{"type":"ready"}\\n');
`;

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "signals pi before its stdin reaches EOF",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cuesPath = `${yield* fileSystem.makeTempDirectoryScoped()}/cues`;
        yield* Effect.gen(function* () {
          const connection = yield* makePiRpcConnection({
            command: process.execPath,
            args: ["-e", recordShutdownCues, cuesPath],
            cwd: undefined,
            env: {},
          });
          assert.equal((yield* Queue.take(connection.events))["type"], "ready");
        }).pipe(Effect.scoped);

        const cues = (yield* fileSystem.readFileString(cuesPath)).split("\n").filter(Boolean);
        assert.deepEqual(cues, ["SIGTERM"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "returns once the pi process group exits instead of waiting out the grace",
    () =>
      Effect.gen(function* () {
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const childExit = yield* Deferred.make<
          ChildProcessSpawner.ExitCode,
          PlatformError.PlatformError
        >();
        const spawner = ChildProcessSpawner.make((command) =>
          realSpawner
            .spawn(command)
            .pipe(
              Effect.tap((handle) =>
                handle.exitCode.pipe(Deferred.into(childExit), Effect.forkDetach),
              ),
            ),
        );
        const scope = yield* Scope.make();
        const connection = yield* makePiRpcConnection({
          command: process.execPath,
          args: [
            "-e",
            'process.on("SIGTERM",()=>process.exit(0));process.stdin.resume();' +
              'process.stdout.write(\'{"type":"ready"}\\n\');',
          ],
          cwd: undefined,
          env: {},
        }).pipe(
          Scope.provide(scope),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        assert.equal((yield* Queue.take(connection.events))["type"], "ready");

        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(childExit);
        yield* TestClock.adjust(Duration.millis(999));
        const closedBeforeGrace = closing.pollUnsafe() !== undefined;

        yield* TestClock.adjust(Duration.seconds(1));
        yield* Fiber.join(closing);
        assert.isTrue(closedBeforeGrace);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
