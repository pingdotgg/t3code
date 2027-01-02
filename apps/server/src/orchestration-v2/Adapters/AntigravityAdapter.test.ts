// oxlint-disable effecttsgo/node-builtin-import -- Tests run the native status fixture on a loopback HTTP server and sqlite step logs.
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapter, type AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import {
  acpRequestError,
  acpTransportError,
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeController,
  type FakeAcpRuntimeOptions,
} from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import {
  type AntigravityAdapterOptions,
  type AntigravityAdapterRuntimeInput,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapter,
} from "./AntigravityAdapter.ts";

const layerSession = AdapterHarness.testLayer();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const SESSION_ID = "mock-session-1";
const END_TURN = { stopReason: "end_turn" as const };
const AGY_USAGE = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
const AGY_MODELS = [
  { modelId: "gemini-test-low", name: "Gemini Test Low" },
  { modelId: "gemini-test-high", name: "Gemini Test High" },
] as const;

const agyConfigOptions = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-test-low",
    options: AGY_MODELS.map((m) => ({ value: m.modelId, name: m.name })),
  },
];

const agyModes = () => ({
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "auto_edit", name: "Auto edit" },
    { id: "yolo", name: "YOLO" },
  ],
});

const agyModels = () => ({ currentModelId: "gemini-test-low", availableModels: [...AGY_MODELS] });

const agyInit = (version = "1.5.11", overrides: Partial<EffectAcpSchema.InitializeResponse> = {}) =>
  defaultAcpInitializeResult({
    agentInfo: { name: "Antigravity ACP Server", version },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {} },
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
    },
    ...overrides,
  });

const agyStartResult = (
  id = SESSION_ID,
  opts?: { readonly omitConfig?: boolean; readonly version?: string },
): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
  sessionId: id,
  initializeResult: agyInit(opts?.version),
  sessionSetupResult: {
    sessionId: id,
    modes: agyModes(),
    models: agyModels(),
    ...(opts?.omitConfig ? {} : { configOptions: agyConfigOptions() }),
  },
  modelConfigId: opts?.omitConfig ? undefined : "model",
});

const u = {
  msg: (text: string, messageId?: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    ...(messageId === undefined ? {} : { messageId }),
  }),
  thought: (text: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text },
  }),
  tc: (
    toolCallId: string,
    title: string,
    kind: EffectAcpSchema.ToolKind,
    status: EffectAcpSchema.ToolCallStatus,
    rawInput?: Record<string, unknown>,
    rawOutput?: unknown,
  ) =>
    ({
      sessionUpdate: "tool_call",
      toolCallId,
      title,
      kind,
      status,
      ...(rawInput === undefined ? {} : { rawInput }),
      ...(rawOutput === undefined ? {} : { rawOutput }),
    }) as EffectAcpSchema.SessionUpdate,
  tcu: (
    toolCallId: string,
    status: EffectAcpSchema.ToolCallStatus,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
      ...extra,
    }) as EffectAcpSchema.SessionUpdate,
  cmdDone: (cmd: Record<string, unknown>, output = "Command exited with code 0.", exitCode = 0) =>
    ({
      sessionUpdate: "tool_call_update",
      ...cmd,
      status: "completed",
      rawOutput: { output, exit_code: exitCode },
    }) as EffectAcpSchema.SessionUpdate,
};

const tStep = (
  step_index: number,
  type: string,
  content?: string,
  extra: Record<string, unknown> = {},
) => ({
  step_index,
  type,
  status: "DONE",
  ...(content === undefined ? {} : { content }),
  ...extra,
});

const makeAgyProfile = Effect.fn("makeAgyProfile")(function* (prefix = "t3-agy-") {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix });
  const conversationsDir = path.join(dir, "antigravity-acp", "conversations");
  yield* fileSystem.makeDirectory(conversationsDir, { recursive: true });
  const dbPath = path.join(conversationsDir, `${SESSION_ID}.db`);
  const brainDir = (convId: string, kind: string) =>
    path.join(dir, "antigravity-acp", "brain", convId, ".system_generated", kind);

  const writeFile = (convId: string, kind: string, name: string, body: string) =>
    fileSystem
      .makeDirectory(brainDir(convId, kind), { recursive: true })
      .pipe(
        Effect.andThen(fileSystem.writeFileString(path.join(brainDir(convId, kind), name), body)),
        Effect.orDie,
      );
  const writeJson = (convId: string, kind: string, name: string, value: unknown) =>
    writeFile(convId, kind, name, encodeJson(value));
  const writeTranscript = (convId: string, lines: ReadonlyArray<unknown>) =>
    writeFile(
      convId,
      "logs",
      "transcript.jsonl",
      `${lines.map((l) => encodeJson(l)).join("\n")}\n`,
    );
  const writeMembers = (
    workerId: string,
    wakeMode: "working" | "mentions",
    name = "author",
    appliedModel?: string,
  ) =>
    writeJson(SESSION_ID, "swarm", "members.json", {
      title: "Swarm test",
      members: {
        coordinator: { conversation_id: SESSION_ID, role: "coordinator", wake_mode: "mentions" },
        [name]: {
          conversation_id: workerId,
          role: "worker",
          desired_state: "RUNNING",
          phase: "RUNNING",
          wake_mode: wakeMode,
          applied_model: appliedModel,
        },
      },
    });
  const seedSubagent = (
    id: string,
    opts?: { readonly role?: string; readonly toolCallId?: string; readonly content?: string },
  ) =>
    writeJson(
      SESSION_ID,
      "subagents",
      `${id}.json`,
      opts?.role ? { conversationId: id, subagentDescriptor: { role: opts.role } } : {},
    ).pipe(
      Effect.andThen(
        writeJson(id, "messages", "launch.json", {
          sender: SESSION_ID,
          ...(opts?.content ? { content: opts.content } : {}),
          sourceMetadata: {
            tool: {
              toolCall: { id: opts?.toolCallId ?? "call_research", name: "invoke_subagent" },
            },
          },
        }),
      ),
    );
  const seedSwarmWorker = (
    workerId: string,
    brief: string,
    wakeMode: "working" | "mentions",
    steps: ReadonlyArray<unknown>,
  ) =>
    Effect.all([
      writeJson(SESSION_ID, "subagents", `${workerId}.json`, {
        conversationId: workerId,
        subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
        state: "SUBAGENT_STATE_ALIVE",
      }),
      writeJson(workerId, "messages", "launch.json", {
        sender: SESSION_ID,
        content: brief,
        sourceMetadata: {
          tool: {
            conversationId: SESSION_ID,
            toolCall: {
              id: "call_swarm_author",
              name: "swarm",
              argumentsJson: encodeJson({ action: "add", name: "author", brief }),
            },
          },
        },
      }),
      writeTranscript(workerId, steps),
      writeMembers(workerId, wakeMode),
    ]).pipe(Effect.asVoid);

  const appendStep = (type: number, status: number, payload: string) =>
    Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)").run(
          type,
          status,
          Buffer.from(payload),
        );
      } finally {
        db.close();
      }
    });
  const varint = (v: number) => {
    const bytes: number[] = [];
    let rem = v;
    do {
      let b = rem & 0x7f;
      rem >>>= 7;
      if (rem > 0) b |= 0x80;
      bytes.push(b);
    } while (rem > 0);
    return Buffer.from(bytes);
  };
  const field = (n: number, body: Uint8Array) =>
    Buffer.concat([varint((n << 3) | 2), varint(body.length), body]);
  const varintField = (n: number, value: number) => Buffer.concat([varint(n << 3), varint(value)]);
  const writeStep = (
    index: number,
    type: number,
    status: number,
    payload: Uint8Array,
    metadata: Uint8Array | null = null,
  ) =>
    Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB, metadata BLOB)",
        );
        db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)").run(
          index,
          type,
          status,
          0,
          payload,
          metadata,
        );
      } finally {
        db.close();
      }
    });
  const writePlannerStep = (
    index: number,
    options?: {
      readonly status?: number;
      readonly withToolCall?: boolean;
      readonly usage?: {
        readonly uncachedInput?: number;
        readonly cachedRead?: number;
        readonly output?: number;
        readonly reasoning?: number;
      };
    },
  ) => {
    const body = options?.withToolCall
      ? Buffer.concat([
          field(1, Buffer.from("Running tool.")),
          field(7, field(1, Buffer.from("call_1"))),
        ])
      : field(1, Buffer.from("Recovered reply."));
    const usage = options?.usage;
    const metadata =
      usage === undefined
        ? null
        : field(
            9,
            Buffer.concat([
              ...(usage.uncachedInput === undefined ? [] : [varintField(2, usage.uncachedInput)]),
              ...(usage.output === undefined ? [] : [varintField(3, usage.output)]),
              ...(usage.cachedRead === undefined ? [] : [varintField(5, usage.cachedRead)]),
              ...(usage.reasoning === undefined ? [] : [varintField(9, usage.reasoning)]),
            ]),
          );
    return writeStep(index, 15, options?.status ?? 3, field(20, body), metadata);
  };
  /** agy 1.6.4's `run_command` step: metadata{4: tool call{1: id}}; its task id is `task-<index>`. */
  const writeCommandStep = (index: number, toolCallId: string) =>
    writeStep(index, 132, 6, field(5, field(4, field(1, Buffer.from(toolCallId)))));
  /** The steps agy 1.6.6 records for a finished `/compact`: the prompt, then a CHECKPOINT. */
  const writeCompactionSteps = (index: number) =>
    writeStep(index, 14, 3, field(19, field(2, Buffer.from("/compact")))).pipe(
      Effect.andThen(writeStep(index + 1, 23, 3, field(30, Buffer.from("Summary.")))),
    );
  return {
    dir,
    dbPath,
    brainDir,
    writeFile,
    writeJson,
    writeTranscript,
    writeMembers,
    seedSubagent,
    seedSwarmWorker,
    appendStep,
    writePlannerStep,
    writeCommandStep,
    writeCompactionSteps,
  };
});

interface OpenAgyOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly threadId?: ThreadId;
  readonly cwd?: string;
  readonly profileDirectory?: string;
  readonly agentVersion?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: "default" | "plan";
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly modelSelection?: ModelSelection;
  readonly models?: AntigravityAdapterOptions["models"];
  readonly initialNativeThreadId?: string;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionEvent?: AntigravityAdapterOptions["onSessionEvent"];
  readonly flavorOverrides?: Partial<AcpAdapterFlavor>;
  readonly enableContinuation?: boolean;
  readonly ensureThread?: boolean;
  readonly runtime?:
    | FakeAcpRuntimeOptions
    | ((index: number, input: AntigravityAdapterRuntimeInput) => FakeAcpRuntimeOptions);
}

const openAgyHarness = Effect.fn("openAgyHarness")(function* (options: OpenAgyOptions = {}) {
  const instanceId = options.instanceId ?? ProviderInstanceId.make("antigravity-test");
  const threadId = options.threadId ?? ThreadId.make("thread-antigravity-test");
  const selfInvocation = yield* resolveSelfInvocation();
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const offered = yield* Queue.unbounded<void>();
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const promptCallbacks = yield* Queue.unbounded<void>();
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const parkedPollerAsleep = yield* Latch.make(false);
  const transcriptFollowerAsleep = yield* Latch.make(false);
  const controllers: Array<FakeAcpRuntimeController> = [];
  let spawnCount = 0;

  const adapterOptions: AntigravityAdapterOptions = {
    instanceId,
    selfInvocation,
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    models:
      options.models ??
      Effect.succeed([
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                options: [{ id: "high", label: "High" }],
              },
            ],
          },
        },
      ]),
    ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
    ...(options.supportsNativeGoals ? { supportsNativeGoals: options.supportsNativeGoals } : {}),
    ...(options.onSessionEvent ? { onSessionEvent: options.onSessionEvent } : {}),
    ...(options.enableContinuation === false
      ? {}
      : {
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => void offers.push(request)).pipe(
                Effect.andThen(Queue.offer(offered, undefined)),
                Effect.asVoid,
              ),
          },
        }),
    makeRuntime: (runtimeInput) =>
      Effect.gen(function* () {
        const index = spawnCount++;
        const overrides =
          typeof options.runtime === "function"
            ? options.runtime(index, runtimeInput)
            : (options.runtime ?? {});
        const fake = yield* makeFakeAcpRuntime({
          sessionId: SESSION_ID,
          initializeResult: agyInit(options.agentVersion),
          configOptions: agyConfigOptions(),
          modes: agyModes(),
          models: agyModels(),
          onPrompt: () => Effect.succeed(END_TURN),
          ...overrides,
        });
        controllers.push(fake.controller);
        yield* Effect.addFinalizer(() => fake.controller.close());
        return fake.attach(runtimeInput);
      }),
  };

  const needsCustomFlavor =
    options.flavorOverrides !== undefined || options.enableContinuation !== false;
  const adapter = needsCustomFlavor
    ? yield* makeAcpAdapter({
        instanceId,
        selfInvocation,
        flavor: {
          ...makeAntigravityAcpAdapterFlavor({
            ...adapterOptions,
            random: yield* SecureRandom.SecureRandom,
            fileSystem: yield* FileSystem.FileSystem,
            path: yield* Path.Path,
            host: yield* ProviderHost.ProviderHost,
          }),
          ...options.flavorOverrides,
        },
        ...(adapterOptions.continuationRequests
          ? { continuationRequests: adapterOptions.continuationRequests }
          : {}),
        testHooks: {
          afterPromptCallback: () => Queue.offer(promptCallbacks, undefined),
          onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
          afterPromptSettledWithBackgroundWork: () =>
            Queue.offer(promptSettledWithBackgroundWork, undefined),
          onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
          onParkedSubagentPollSleep: (asleep) =>
            Effect.asVoid(asleep ? parkedPollerAsleep.open : parkedPollerAsleep.close),
          onSubagentTranscriptPollSleep: (asleep) =>
            Effect.asVoid(asleep ? transcriptFollowerAsleep.open : transcriptFollowerAsleep.close),
        },
      })
    : yield* makeAntigravityAdapter(adapterOptions);

  const modelSelection: ModelSelection = options.modelSelection ?? {
    instanceId,
    model: "gemini-test-low",
  };
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-test"),
    modelSelection,
    runtimeMode: options.runtimeMode ?? "full-access",
    interactionMode: options.interactionMode ?? "default",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.runtimePolicy ? { runtimePolicy: options.runtimePolicy } : {}),
    ...(options.initialNativeThreadId
      ? { initialNativeThreadId: options.initialNativeThreadId }
      : {}),
  });
  const thread = options.ensureThread === false ? undefined : yield* harness.ensureThread();
  const send = (update: EffectAcpSchema.SessionUpdate, target?: FakeAcpRuntimeController) =>
    (target ?? controllers.at(-1)!).emitSessionUpdate(
      normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
    );

  return {
    adapter,
    harness,
    thread: thread!,
    instanceId,
    threadId,
    modelSelection,
    controller: () => controllers.at(-1)!,
    spawnCount: () => spawnCount,
    send,
    offers,
    offered,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    promptCallbacks,
    inactivityChecks,
    /** Await this before a change only the follower's next read should see, then advance the clock. */
    transcriptFollowerAsleep: transcriptFollowerAsleep.await,
    /** Runs the parked-subagent poller's next read; advancing during a real file read would skip it. */
    pollParkedSubagents: Effect.andThen(parkedPollerAsleep.await, TestClock.adjust("3 seconds")),
    continuation: { createdBy: "agent" as const, creationSource: "provider" as const },
  };
});

/** Opens an Antigravity harness whose first prompt emits a running command or detached child. */
const openRunningCommand = Effect.fn("openRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  options: {
    readonly profileDirectory?: string;
    readonly detachedChild?: boolean;
    readonly agentVersion?: string;
    readonly holdsFirstPrompt?: boolean;
    readonly beforeFirstPromptEnds?: Effect.Effect<void>;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly firstPromptUsage?: EffectAcpSchema.Usage;
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly watchPromptOutcome?: AcpAdapterFlavor["watchPromptOutcome"];
    readonly onFollowUpPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
  } = {},
) {
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];

  const agy = yield* openAgyHarness({
    ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
    ...(options.agentVersion ? { agentVersion: options.agentVersion } : {}),
    flavorOverrides: {
      ...(options.hasPendingReply ? { hasPendingReply: () => options.hasPendingReply!() } : {}),
      ...(options.watchPromptOutcome ? { watchPromptOutcome: options.watchPromptOutcome } : {}),
    },
    runtime: {
      onPrompt: Effect.fn("runningCmd.onPrompt")(function* (payload, promptOptions, ctrl) {
        const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
          ctrl.emitSessionUpdate(
            normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
          );
        prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
        if (prompts.length > 1) {
          yield* Deferred.succeed(steered, undefined);
          if (options.onFollowUpPrompt) {
            const handled = yield* options.onFollowUpPrompt({
              attempt: prompts.length - 1,
              prompt: payload.prompt,
              send: emitNorm,
            });
            if (handled !== undefined) return handled;
          }
          yield* Deferred.await(releaseSteer);
          return END_TURN;
        }
        if (options.initialToolCalls !== undefined) {
          for (const toolUpdate of options.initialToolCalls) yield* emitNorm(toolUpdate);
        } else {
          yield* emitNorm(
            options.detachedChild
              ? u.tc("call_research", "Run invoke_subagent", "other", "completed", {
                  TypeName: "research",
                  Role: "Researcher",
                  Prompt: "Read it",
                })
              : ({
                  sessionUpdate: "tool_call",
                  ...command,
                  status: "in_progress",
                } as EffectAcpSchema.SessionUpdate),
          );
        }
        if (options.skipInitialReply !== true)
          yield* emitNorm(u.msg("I'll render once the fetch finishes."));
        if (options.skipInitialUsage !== true) yield* emitNorm(AGY_USAGE);
        if (options.holdsFirstPrompt === true) yield* Deferred.await(steered);
        if (options.beforeFirstPromptEnds) yield* options.beforeFirstPromptEnds;
        return options.firstPromptUsage === undefined
          ? END_TURN
          : { ...END_TURN, usage: options.firstPromptUsage };
      }),
    },
  });

  const awaitPromptSettled = () =>
    agy.harness.awaitEventOf(
      "turn_item.updated",
      (e) => e.turnItem.type === "assistant_message" && e.turnItem.status === "completed",
      "prompt settled",
    );

  return {
    ...agy,
    command,
    prompts,
    awaitPromptSettled,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
  };
});

describe("AntigravityAdapter compaction", () => {
  it.effect.each([
    { nativeGoals: true, compact: false },
    { nativeGoals: false, compact: true },
  ])(
    "negotiates native goals ($nativeGoals) and advertised compaction ($compact)",
    ({ nativeGoals, compact }) =>
      Effect.gen(function* () {
        const goalSupport = yield* Ref.make(false);
        const consumeStartup = yield* Deferred.make<void>();
        const startupMilestone = yield* Deferred.make<void>();
        const workspaceCommands = yield* Ref.make<{
          readonly names: ReadonlyArray<string>;
          readonly cwd: string;
        } | null>(null);
        const commandNames = compact ? ["compact"] : ["plan", "logout"];
        let capturedController: FakeAcpRuntimeController | undefined;

        const adapter = yield* makeAntigravityAdapter({
          instanceId: ProviderInstanceId.make("antigravity-compaction-test"),
          selfInvocation: yield* resolveSelfInvocation(),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          supportsNativeGoals: Ref.get(goalSupport).pipe(
            Effect.tap(() => Deferred.succeed(startupMilestone, undefined)),
          ),
          onSessionEvent: (event, cwd) =>
            event._tag === "AvailableCommandsUpdated"
              ? Deferred.await(consumeStartup).pipe(
                  Effect.andThen(Ref.set(goalSupport, nativeGoals)),
                  Effect.andThen(
                    Ref.set(workspaceCommands, {
                      names: event.availableCommands.map((c) => c.name),
                      cwd,
                    }),
                  ),
                )
              : Effect.void,
          makeRuntime: (input) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                sessionId: SESSION_ID,
                initializeResult: agyInit(),
                configOptions: agyConfigOptions(),
                modes: agyModes(),
                models: agyModels(),
                onStart: Effect.fn("compact.onStart")(function* (ctrl) {
                  yield* ctrl.emitAvailableCommands(
                    commandNames.map((name) => ({ name, description: `${name} command` })),
                  );
                  return agyStartResult();
                }),
                onPrompt: () => Effect.succeed(END_TURN),
              });
              capturedController = fake.controller;
              const rt = fake.attach(input);
              return {
                ...rt,
                drainEvents: Deferred.succeed(startupMilestone, undefined).pipe(
                  Effect.andThen(rt.drainEvents),
                ),
              };
            }),
        });

        const opening = yield* AdapterHarness.open(adapter, {
          model: "gemini-test-low",
          runtimeMode: "full-access",
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(startupMilestone);
        yield* Deferred.succeed(consumeStartup, undefined);
        const harness = yield* Fiber.join(opening);

        assert.deepEqual(yield* Ref.get(workspaceCommands), {
          names: commandNames,
          cwd: process.cwd(),
        });
        assert.isDefined(harness.session.compactThread);
        assert.equal(harness.capabilities.turns.supportsNativeGoals, nativeGoals);
        assert.equal((yield* adapter.getCapabilities()).turns.supportsNativeGoals, nativeGoals);

        const thread = yield* harness.ensureThread();
        if (compact) {
          const turn = yield* thread.compact("Compact the conversation.");
          assert.equal((yield* turn.awaitTerminal()).status, "completed");
          assert.isTrue(
            harness
              .turnItems(turn)
              .some((i) => i.type === "compaction" && i.status === "completed"),
          );
        } else {
          const error = yield* thread.compact("Compact the conversation.").pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        }
        assert.deepEqual(
          capturedController!.prompts().map((p) => p.prompt),
          compact ? [[{ type: "text", text: "/compact" }]] : [],
        );

        yield* thread.turn("/goal Count to 3");
        const goals = harness
          .eventsOf("provider_thread.updated")
          .flatMap((e) => (e.providerThread.goal !== undefined ? [e.providerThread.goal] : []));
        const startedAt = goals[0]?.startedAt;
        assert.equal(startedAt !== undefined, nativeGoals);
        assert.deepEqual(
          goals,
          nativeGoals ? [{ objective: "Count to 3", status: "active", startedAt }, null] : [],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter profile MCP wait", () => {
  it.live.each(["ready", "stopped"] as const)(
    "keeps another process's cache from releasing a prompt that is $0",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
        yield* fileSystem.writeFileString(
          path.join(profileDirectory, "config", "mcp_config.json"),
          '{"mcpServers":{"slow":{"command":"x"},"disabled":{"disabled":true}}}',
        );
        yield* fileSystem.makeDirectory(
          path.join(profileDirectory, "antigravity-acp", "mcp", "slow"),
          { recursive: true },
        );
        const checked = Promise.withResolvers<void>();
        let serverReady = false;
        const requests: Array<string | undefined> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const srv = NodeHttp.createServer((request, response) => {
                  requests.push(request.url);
                  response.setHeader("Content-Type", "application/json");
                  response.end(
                    encodeJson({
                      states: [
                        {
                          spec: { serverName: "slow" },
                          status: serverReady
                            ? "MCP_SERVER_STATUS_READY"
                            : "MCP_SERVER_STATUS_PENDING",
                        },
                      ],
                    }),
                  );
                  checked.resolve();
                });
                srv.listen(0, "127.0.0.1", () => resolve(srv));
              }),
          ),
          (srv) =>
            Effect.sync(() => {
              srv.close();
              srv.closeAllConnections();
            }),
        );
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        const calls: Array<string> = [];
        const inner = {
          prompt: () => Effect.sync(() => calls.push("prompt")).pipe(Effect.as(END_TURN)),
          cancel: Effect.sync(() => void calls.push("cancel")),
        } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-mcp-wait-test"),
          random,
          fileSystem,
          path,
          host: undefined as never,
          selfInvocation: undefined as never,
          makeRuntime: ({ profileMcpLogFile }) =>
            Effect.gen(function* () {
              assert.isDefined(profileMcpLogFile);
              yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
                recursive: true,
              });
              yield* fileSystem.writeFileString(
                profileMcpLogFile!,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
              );
              return inner;
            }).pipe(Effect.orDie),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          profileDirectory,
        });
        const runtime = yield* flavor.makeRuntime({
          cwd: profileDirectory,
          mcpServers: [],
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
        const dispatched = yield* Deferred.make<void>();
        const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }, { dispatched }), {
          startImmediately: true,
        });

        yield* Effect.promise(() => checked.promise);
        assert.deepEqual(calls, []);
        assert.deepEqual(requests, [
          "/exa.language_server_pb.LanguageServerService/GetMcpServerStates",
        ]);
        if (outcome === "stopped") {
          yield* runtime.cancel;
          assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
          assert.isTrue(yield* Deferred.isDone(dispatched));
          assert.deepEqual(calls, ["cancel"]);
        } else {
          serverReady = true;
          assert.deepEqual(yield* Fiber.join(prompt), END_TURN);
          assert.lengthOf(requests, 2);
          assert.deepEqual(calls, ["prompt"]);
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: #57798 a steer sent while the first prompt waits on profile MCP overtook it
  it.live("sends a steer after the prompt that was already waiting on profile MCP", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "mcp_config.json"),
        '{"mcpServers":{"slow":{"command":"x"}}}',
      );
      const checked = Promise.withResolvers<void>();
      let serverReady = false;
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const srv = NodeHttp.createServer((_request, response) => {
                response.setHeader("Content-Type", "application/json");
                response.end(
                  encodeJson({
                    states: [
                      {
                        spec: { serverName: "slow" },
                        status: serverReady
                          ? "MCP_SERVER_STATUS_READY"
                          : "MCP_SERVER_STATUS_PENDING",
                      },
                    ],
                  }),
                );
                checked.resolve();
              });
              srv.listen(0, "127.0.0.1", () => resolve(srv));
            }),
        ),
        (srv) =>
          Effect.sync(() => {
            srv.close();
            srv.closeAllConnections();
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

      const sent: Array<string> = [];
      const inner = {
        prompt: (payload: { prompt: ReadonlyArray<{ text?: string }> }) =>
          Effect.sync(() => sent.push(payload.prompt[0]?.text ?? "")).pipe(Effect.as(END_TURN)),
        cancel: Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-mcp-order-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: ({ profileMcpLogFile }) =>
          Effect.gen(function* () {
            yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
              recursive: true,
            });
            yield* fileSystem.writeFileString(
              profileMcpLogFile!,
              `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
            );
            return inner;
          }).pipe(Effect.orDie),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A: the original prompt" }] }),
        { startImmediately: true },
      );
      yield* Effect.promise(() => checked.promise);
      // The profile MCP server settles between the first prompt's polls, as the steer arrives.
      serverReady = true;
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B: a steer about A" }] }),
        { startImmediately: true },
      );
      yield* Fiber.join(first);
      yield* Fiber.join(steer);

      assert.deepEqual(sent, ["A: the original prompt", "B: a steer about A"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: #57798 agy takes concurrent prompts in any order, so dispatch alone was too early
  it.effect("holds a steer until agy works on the prompt before it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const log: Array<string> = [];
      const firstArrived = yield* Deferred.make<void>();
      const finishFirst = yield* Deferred.make<void>();
      let emit: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
      >[0] = () => Effect.void;
      const inner = {
        prompt: (
          payload: { prompt: ReadonlyArray<{ text?: string }> },
          options?: { dispatched?: Deferred.Deferred<void> },
        ) =>
          Effect.gen(function* () {
            const text = payload.prompt[0]?.text ?? "";
            if (text === "A") {
              yield* Deferred.succeed(firstArrived, undefined);
              // TestClock.adjust waits for everything this wake sets off, B included.
              yield* Effect.sleep("1 second");
            }
            log.push(text);
            if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
            if (text === "A") yield* Deferred.await(finishFirst);
            return END_TURN;
          }),
        cancel: Effect.void,
        handleSessionUpdate: (handler: typeof emit) => Effect.sync(() => void (emit = handler)),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-steer-order-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.succeed(inner),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
      yield* runtime.handleSessionUpdate(() => Effect.void);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A" }] }),
        { startImmediately: true },
      );
      yield* Deferred.await(firstArrived);
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B" }] }),
        { startImmediately: true },
      );
      yield* TestClock.adjust("1 second");
      log.push("agy works on A");
      yield* emit({
        sessionId: SESSION_ID,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "..." } },
      });
      yield* Fiber.join(steer);
      yield* Deferred.succeed(finishFirst, undefined);
      yield* Fiber.join(first);

      assert.deepEqual(log, ["A", "agy works on A", "B"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("drops a steer still waiting for its turn when Stop comes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const sent: Array<string> = [];
      const firstSent = yield* Deferred.make<void>();
      const stopFirst = yield* Deferred.make<void>();
      const inner = {
        prompt: (
          payload: { prompt: ReadonlyArray<{ text?: string }> },
          options?: { dispatched?: Deferred.Deferred<void> },
        ) =>
          Effect.gen(function* () {
            const text = payload.prompt[0]?.text ?? "";
            sent.push(text);
            if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
            if (text !== "A") return END_TURN;
            yield* Deferred.succeed(firstSent, undefined);
            yield* Deferred.await(stopFirst);
            return { stopReason: "cancelled" as const };
          }),
        cancel: Deferred.succeed(stopFirst, undefined),
        handleSessionUpdate: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-steer-stop-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.succeed(inner),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A" }] }),
        { startImmediately: true },
      );
      yield* Deferred.await(firstSent);
      const steerDispatched = yield* Deferred.make<void>();
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B" }] }, { dispatched: steerDispatched }),
        { startImmediately: true },
      );
      yield* runtime.cancel;

      assert.deepEqual(yield* Fiber.join(steer), { stopReason: "cancelled" });
      assert.isTrue(yield* Deferred.isDone(steerDispatched));
      assert.deepEqual(yield* Fiber.join(first), { stopReason: "cancelled" });
      assert.deepEqual(sent, ["A"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapter session open", () => {
  it.effect("keeps an opened session open for 30 minutes of idle", () =>
    Effect.gen(function* () {
      const agy = yield* openAgyHarness();
      assert.equal(agy.harness.session.idleTimeoutMs, 30 * 60_000);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    {
      name: "browser sign-in",
      cause: acpTransportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE),
      requiresSignIn: true,
    },
    {
      name: "ACP authentication required",
      cause: EffectAcpErrors.AcpRequestError.authRequired(),
      requiresSignIn: true,
    },
    {
      name: "transport failure",
      cause: acpTransportError("Connection closed"),
      requiresSignIn: undefined,
    },
  ] as const)("classifies $name during session open", ({ cause, requiresSignIn }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-sign-in-test");
      const adapter = yield* makeAntigravityAdapter({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: () => Effect.fail(cause),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const error = yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-antigravity-sign-in"),
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-sign-in"),
          modelSelection: { instanceId, model: "gemini-test-low" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn,
        requiresSignIn,
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-ws-" });
      const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-out-" });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const agy = yield* openAgyHarness({ cwd: workspace });
      const attached = agy.controller().attachedInput();
      assert.isUndefined(attached.additionalDirectories);
      assert.deepEqual(attached.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: false,
      });
      assert.equal(attached.clientInfo?.name, "t3-code");

      const read = (
        filePath: string,
        extra?: { readonly line?: number; readonly limit?: number },
      ) => agy.controller().readTextFile({ sessionId: SESSION_ID, path: filePath, ...extra });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");
      assert.equal((yield* read(attachment)).content, "pasted");

      yield* fileSystem.writeFileString(insidePath, "\uFEFFfirst\né中🙂\nlast");
      assert.equal((yield* read(insidePath, { line: 2, limit: 1 })).content, "é中🙂");
      yield* fileSystem.writeFileString(insidePath, "inside");

      for (const [name, bytes] of [
        ["image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["data.bin", new Uint8Array([0x61, 0, 0x62])],
      ] as const) {
        const binaryPath = path.join(workspace, name);
        yield* fileSystem.writeFile(binaryPath, bytes);
        assert.propertyVal(yield* read(binaryPath).pipe(Effect.flip), "code", -32602);
      }

      assert.isTrue(Exit.isFailure(yield* read(outsideFile).pipe(Effect.exit)));
      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      assert.isTrue(Exit.isFailure(yield* read(linkPath).pipe(Effect.exit)));
      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      assert.equal((yield* read(insideLink)).content, "inside");
      assert.equal((yield* read(path.join("src", "inside.ts"))).content, "inside");
      const dotDotFile = path.join(workspace, "..notes.txt");
      yield* fileSystem.writeFileString(dotDotFile, "dotdot");
      assert.equal((yield* read(dotDotFile)).content, "dotdot");
      assert.isTrue(
        Exit.isFailure(yield* read(path.relative(workspace, outsideFile)).pipe(Effect.exit)),
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = host.resolveAttachmentPath(document)!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");

      const promptReceived =
        yield* Deferred.make<Omit<EffectAcpSchema.PromptRequest, "sessionId">>();
      const agy = yield* openAgyHarness({
        cwd: workspaceA,
        runtime: {
          initializeResult: agyInit("1.5.11", {
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: true, embeddedContext: true },
            },
          }),
          onPrompt: (req) =>
            Deferred.succeed(promptReceived, req).pipe(Effect.andThen(Effect.never)),
        },
      });
      const turn = yield* agy.thread.startTurn("read b.txt", {
        attachments: [document],
        runtimePolicy: { cwd: workspaceB },
      });
      yield* turn.awaitStarted();
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((b) => b.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
            size: 8,
          },
        ],
      );
      assert.isTrue(sent.prompt.some((b) => b.type === "text" && b.text.includes(documentPath)));
      assert.equal(
        (yield* agy
          .controller()
          .readTextFile({ sessionId: SESSION_ID, path: path.join(workspaceB, "b.txt") })).content,
        "from b",
      );
      assert.isTrue(
        Exit.isFailure(
          yield* agy
            .controller()
            .readTextFile({ sessionId: SESSION_ID, path: path.join(workspaceA, "a.txt") })
            .pipe(Effect.exit),
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("reads the folders the policy adds until they change or are removed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folderWith = Effect.fn("folderWith")(function* (name: string) {
        const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-ag-${name}-` });
        const file = path.join(folder, "note.txt");
        yield* fileSystem.writeFileString(file, `from ${name}`);
        return { folder, file };
      });
      const [primary, added, replacement, linkTarget, unrelated] = yield* Effect.all([
        folderWith("primary"),
        folderWith("added"),
        folderWith("replacement"),
        folderWith("link-target"),
        folderWith("unrelated"),
      ]);
      const linkedFolder = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-links-" }),
        "linked",
      );
      yield* fileSystem.symlink(linkTarget.folder, linkedFolder);
      const escapingLink = path.join(added.folder, "escape.txt");
      yield* fileSystem.symlink(unrelated.file, escapingLink);

      const workspacePolicy = (
        extraRoots: ReadonlyArray<string>,
      ): Partial<ProviderAdapter.ProviderAdapterRuntimePolicy> => ({
        cwd: primary.folder,
        ...(extraRoots.length === 0
          ? {}
          : {
              workspace: {
                folders: extraRoots.map((f) => ({
                  name: path.basename(f),
                  path: f,
                  isGitRepository: false,
                })),
                extraRoots,
              },
            }),
      });
      const agy = yield* openAgyHarness({
        runtimePolicy: workspacePolicy([added.folder, linkedFolder]),
      });
      const read = (filePath: string) =>
        agy
          .controller()
          .readTextFile({ sessionId: SESSION_ID, path: filePath })
          .pipe(Effect.match({ onFailure: (e) => e.message, onSuccess: (r) => r.content }));
      const outside = (filePath: string) => `Path '${filePath}' is outside the session workspace.`;
      const viaLinked = path.join(linkedFolder, "note.txt");

      assert.equal(yield* read(added.file), "from added");
      assert.equal(yield* read(viaLinked), "from link-target");
      assert.equal(yield* read(linkTarget.file), "from link-target");
      for (const denied of [escapingLink, unrelated.file, replacement.file])
        assert.equal(yield* read(denied), outside(denied));

      yield* agy.thread.turn("switch", { runtimePolicy: workspacePolicy([replacement.folder]) });
      assert.equal(yield* read(replacement.file), "from replacement");
      for (const denied of [added.file, viaLinked, linkTarget.file])
        assert.equal(yield* read(denied), outside(denied));

      yield* agy.thread.turn("clear", { runtimePolicy: workspacePolicy([]) });
      assert.equal(yield* read(replacement.file), outside(replacement.file));
      assert.equal(yield* read(primary.file), "from primary");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter silent prompts", () => {
  // regression: #44286 agy finished the reply but never answered session/prompt
  it.effect("completes a silent prompt whose session log already records the finished reply", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-ag-silent-");
      yield* profile.appendStep(14, 3, "Summarize the README.");
      const replied = yield* Deferred.make<void>();
      const agy = yield* openAgyHarness({
        profileDirectory: profile.dir,
        runtime: {
          onPrompt: Effect.fn("silent.onPrompt")(function* (_p, _o, ctrl) {
            yield* ctrl.emitSessionUpdate(
              normalizeAntigravitySessionUpdate({
                sessionId: SESSION_ID,
                update: u.msg("The README describes T3 Code."),
              }).update,
            );
            yield* profile.appendStep(15, 3, "The README describes T3 Code.");
            yield* Deferred.succeed(replied, undefined);
            return yield* Effect.never;
          }),
        },
      });
      const turn = yield* agy.thread.startTurn("Summarize the README.");
      yield* Deferred.await(replied);
      yield* TestClock.adjust("15 minutes");
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed", terminal.failure?.message);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter html_render pages", () => {
  it.effect("shows the page html_render published when the agent reports only a summary", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
      const threadId = ThreadId.make("thread-antigravity-html-render");
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("env-antigravity-html-render"),
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer antigravity-html-render-token",
        browserToolsAvailable: true,
      });
      const page = (name: string) => ({
        attachmentId: `${threadId}-${name}-html`,
        title: "Revenue",
        height: 240,
      });
      const rows = Array.from({ length: 500 }, (_, row) => `<tr><td>Row ${row}</td></tr>`).join("");
      const report = { html: `<table>${rows}</table>`, title: "Revenue", height: 240 };
      const failed = { ...report, html: "<p>Revenue</p>" };
      const errored = { ...report, html: "<p>Revenue error</p>" };
      const telemetry = {
        html: `<ul>${rows.replaceAll("tr", "li")}</ul>`,
        title: "Telemetry",
        height: 411,
      };
      const proxied = { html: "<p>Proxied chart</p>", title: "Proxied", height: 300 };

      const agy = yield* openAgyHarness({
        instanceId,
        threadId,
        runtime: {
          onPrompt: Effect.fn("htmlRender.onPrompt")(function* (_p, _o, ctrl) {
            const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
              ctrl.emitSessionUpdate(
                normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
              );
            const start = (
              id: string,
              rawInput: Record<string, unknown>,
              title = "Running html_render",
            ) => emitNorm(u.tc(id, title, "other", "in_progress", rawInput));
            const finish = (id: string, status: "completed" | "failed", rawOutput?: unknown) =>
              emitNorm(u.tcu(id, status, rawOutput === undefined ? {} : { rawOutput }));

            for (const [id, input] of [
              ["published", report],
              ["unpublished", { ...report, html: "<p>Costs</p>" }],
              ["failed", failed],
              ["error", errored],
            ] as const) {
              yield* start(id, input);
            }
            yield* mcpSessions.recordHtmlRender(threadId, report, page("report"));
            yield* mcpSessions.recordHtmlRender(threadId, failed, page("failed"));
            yield* mcpSessions.recordHtmlRender(threadId, errored, page("error"));
            for (const [id, st] of [
              ["unpublished", "completed"],
              ["failed", "failed"],
              ["published", "completed"],
              ["published", "completed"],
            ] as const) {
              yield* finish(id, st, `Summary of ${id}`);
            }
            yield* finish("error", "completed", { result: { isError: true, content: [] } });
            for (const [name, input] of [
              ["failed", failed],
              ["error", errored],
            ] as const) {
              const retryId = `${name}-retry`;
              yield* start(retryId, input);
              yield* mcpSessions.recordHtmlRender(threadId, input, page(retryId));
              yield* finish(
                name,
                name === "failed" ? "failed" : "completed",
                name === "failed"
                  ? "Summary of failed"
                  : { result: { isError: true, content: [] } },
              );
              yield* finish(retryId, "completed", `Summary of ${retryId}`);
            }
            yield* mcpSessions.recordHtmlRender(threadId, report, page("replacement"));
            yield* finish("published", "completed", { htmlRender: page("replacement") });
            yield* finish("published", "completed", "Summary of published");

            yield* start(
              "agy-1.5.8",
              { ...telemetry, toolSummary: "Render telemetry" },
              "Run mcp_t3-code_html_render",
            );
            yield* mcpSessions.recordHtmlRender(threadId, telemetry, page("agy-1.5.8"));
            yield* finish("agy-1.5.8", "completed");

            yield* start(
              "tool-call-proxy",
              { name: "html_render", arguments: proxied, toolSummary: "Render proxied" },
              "Run mcp_t3-code_tool_call",
            );
            yield* mcpSessions.recordHtmlRender(threadId, proxied, page("tool-call-proxy"));
            yield* finish("tool-call-proxy", "completed");
            return END_TURN;
          }),
        },
      });
      yield* agy.thread.turn("chart the revenue");
      const tool = (nativeId: string) => {
        const item = agy.harness.turnItems().find((i) => i.nativeItemRef?.nativeId === nativeId);
        return item?.type === "dynamic_tool"
          ? {
              status: item.status,
              toolName: item.toolName,
              page: htmlRenderFromToolItem(item),
              output: item.output,
            }
          : undefined;
      };
      for (const [id, status, expectedPage, output] of [
        ["published", "completed", page("replacement"), { htmlRender: page("replacement") }],
        ["unpublished", "completed", undefined, "Summary of unpublished"],
        ["failed", "failed", undefined, "Summary of failed"],
        ["error", "completed", undefined, []],
        ...(["failed-retry", "error-retry", "agy-1.5.8", "tool-call-proxy"] as const).map(
          (n) => [n, "completed", page(n), { htmlRender: page(n) }] as const,
        ),
      ] as const) {
        assert.deepEqual(
          tool(id),
          { status, toolName: "t3-code.html_render", page: expectedPage, output },
          id,
        );
      }
      assert.deepEqual(
        agy.harness
          .eventsOf("turn_item.updated")
          .filter(
            (e) =>
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.nativeItemRef?.nativeId === "published" &&
              e.turnItem.status === "completed",
          )
          .map((e) =>
            e.turnItem.type === "dynamic_tool" ? htmlRenderFromToolItem(e.turnItem) : undefined,
          ),
        [page("report"), page("report"), page("replacement"), page("replacement")],
      );
      for (const input of [report, failed, errored, telemetry, proxied])
        assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, input), undefined);

      const attached = agy.controller().attachedInput();
      const stdioEnv =
        attached.mcpServers?.[0] && !("type" in attached.mcpServers[0])
          ? (attached.mcpServers[0].env ?? [])
          : [];
      const httpHeaders =
        attached.httpMcpServers?.[0] &&
        "type" in attached.httpMcpServers[0] &&
        attached.httpMcpServers[0].type === "http" &&
        Array.isArray(attached.httpMcpServers[0].headers)
          ? attached.httpMcpServers[0].headers
          : [];
      assert.isTrue(
        stdioEnv.some((e) => e.name === "T3_ACP_MCP_TOOL_EXPOSURE" && e.value === "deferred-proxy"),
      );
      assert.isTrue(
        httpHeaders.some(
          (e) =>
            typeof e === "object" &&
            e !== null &&
            "name" in e &&
            e.name === "t3-tool-exposure" &&
            "value" in e &&
            e.value === "deferred-proxy",
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recovers T3 MCP tool results across omitted outputs, replays, errors, and turn boundaries",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const instanceId = ProviderInstanceId.make("antigravity-mcp-result-test");
        const threadId = ThreadId.make("thread-antigravity-mcp-result");
        let promptIndex = 0;
        let turn1Epoch = 0;
        const statusUpdate = "### Current Status\n\nAll checks are passing.";
        const inProgressText = "Streamed while running.";
        const lateText = "Confirmed on a later completion.";
        const lateErrorText = "Late explicit error.";
        const unfinishedText = "Still running when turn ended.";
        const largeShot = "A".repeat(12 * 1024 * 1024);

        const agy = yield* openAgyHarness({
          instanceId,
          threadId,
          runtime: {
            onPrompt: Effect.fn("mcpRecover.onPrompt")(function* (_p, _o, ctrl) {
              promptIndex += 1;
              const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
                ctrl.emitSessionUpdate(
                  normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
                );
              const start = (id: string, name: string, rawInput: Record<string, unknown>) =>
                emitNorm(u.tc(id, `Run mcp_t3-code_${name}`, "other", "in_progress", rawInput));
              const upd = (
                id: string,
                status: "in_progress" | "completed" | "failed",
                rawOutput?: unknown,
                extra?: Record<string, unknown>,
              ) =>
                emitNorm(
                  u.tcu(id, status, {
                    ...(rawOutput === undefined ? {} : { rawOutput }),
                    ...extra,
                  }),
                );
              const recordSend = (message: string) =>
                mcpSessions.recordToolResult(
                  threadId,
                  "send_to_user",
                  { message },
                  { sentMessage: message },
                );

              if (promptIndex === 2) {
                yield* mcpSessions.recordToolResult(
                  threadId,
                  "send_to_user",
                  { message: unfinishedText },
                  { sentMessage: unfinishedText },
                  { epoch: turn1Epoch },
                );
                yield* start("turn2-leaked-check", "send_to_user", { message: unfinishedText });
                yield* upd("turn2-leaked-check", "completed", "Summary of turn 2");
                return END_TURN;
              }
              turn1Epoch = yield* mcpSessions.toolResultEpoch(threadId);
              yield* start("send-empty", "send_to_user", {
                message: statusUpdate,
                toolSummary: "Send status update",
              });
              yield* recordSend(statusUpdate);
              yield* upd("send-empty", "completed");
              yield* upd("send-empty", "in_progress");
              yield* upd("send-empty", "completed", "Summary replay");

              yield* start("send-streaming", "send_to_user", { message: inProgressText });
              yield* recordSend(inProgressText);
              yield* upd("send-streaming", "in_progress", { sentMessage: inProgressText });
              yield* upd("send-streaming", "completed", { sentMessage: inProgressText });
              yield* start("send-streaming-unpublished", "send_to_user", {
                message: inProgressText,
              });
              yield* upd("send-streaming-unpublished", "completed");

              yield* start("send-errored", "send_to_user", { message: "Denied" });
              yield* upd("send-errored", "completed", {
                result: {
                  isError: true,
                  structuredContent: { sentMessage: "Denied" },
                  content: [{ type: "text", text: "Denied by policy" }],
                },
              });
              yield* upd("send-errored", "completed", "Summary of denied");

              yield* start("send-late", "send_to_user", { message: lateText });
              yield* upd("send-late", "completed");
              yield* recordSend(lateText);
              yield* upd("send-late", "completed", { sentMessage: lateText });
              yield* start("send-late-unpublished", "send_to_user", { message: lateText });
              yield* upd("send-late-unpublished", "completed");

              yield* start("send-late-error", "send_to_user", { message: lateErrorText });
              yield* upd("send-late-error", "completed");
              yield* mcpSessions.recordToolResult(
                threadId,
                "send_to_user",
                { message: lateErrorText },
                { isError: true },
              );
              yield* upd("send-late-error", "completed", {
                result: { isError: true, content: [{ type: "text", text: "Denied late" }] },
              });
              yield* start("send-late-error-sibling", "send_to_user", { message: lateErrorText });
              yield* upd("send-late-error-sibling", "completed");

              yield* start("send-late-args", "send_to_user", {});
              yield* recordSend("First args");
              yield* upd("send-late-args", "completed");
              yield* upd("send-late-args", "completed", undefined, {
                rawInput: { message: "First args" },
              });
              yield* recordSend("Second args");
              yield* upd("send-late-args", "completed", "Summary of second", {
                rawInput: { message: "Second args" },
              });

              yield* start("send-bare-fail", "send_to_user", { message: "Shared ready" });
              yield* start("send-bare-fail-sibling", "send_to_user", { message: "Shared ready" });
              yield* recordSend("Shared ready");
              yield* upd("send-bare-fail", "failed");
              yield* upd("send-bare-fail-sibling", "completed");

              yield* start("recording-stop", "preview_recording_stop", {
                toolSummary: "Stop preview recording",
              });
              yield* mcpSessions.recordToolResult(
                threadId,
                "preview_recording_stop",
                {},
                { id: `${threadId}-rec-1` },
              );
              yield* upd("recording-stop", "completed");

              yield* start("snapshot", "preview_snapshot", { includeImage: true });
              yield* mcpSessions.recordToolResult(
                threadId,
                "preview_snapshot",
                { includeImage: true },
                { content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] },
              );
              yield* upd("snapshot", "completed");

              for (const tabId of ["tab-1", "tab-2", "tab-3"]) {
                yield* start(`large-${tabId}`, "preview_snapshot", { tabId });
                yield* mcpSessions.recordToolResult(
                  threadId,
                  "preview_snapshot",
                  { tabId },
                  { content: [{ type: "image", mimeType: "image/png", data: largeShot }] },
                );
                yield* upd(`large-${tabId}`, "completed");
              }
              yield* start("send-unfinished", "send_to_user", { message: unfinishedText });
              yield* recordSend(unfinishedText);
              return END_TURN;
            }),
          },
        });
        const turn1 = (yield* agy.thread.turn("turn 1")).turn;
        const turn2 = (yield* agy.thread.turn("turn 2")).turn;
        const toolOf = (turn: AdapterHarness.TurnHandle, nativeId: string) => {
          const item = agy.harness
            .turnItems(turn)
            .find((i) => i.nativeItemRef?.nativeId === nativeId);
          return item?.type === "dynamic_tool" ? item : undefined;
        };
        const completedUpdatesOf = (nativeId: string) =>
          agy.harness
            .eventsOf("turn_item.updated")
            .flatMap((e) =>
              e.turnItem.runId === turn1.runId &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.nativeItemRef?.nativeId === nativeId &&
              e.turnItem.status === "completed"
                ? [e.turnItem]
                : [],
            );

        assert.deepEqual(completedUpdatesOf("send-empty").map(sentMessageFromToolItem), [
          statusUpdate,
          statusUpdate,
        ]);
        const erroredUpdates = completedUpdatesOf("send-errored");
        assert.strictEqual(erroredUpdates.length, 2);
        for (const upd of erroredUpdates) {
          assert.strictEqual(compactDynamicToolOutput(upd.output)?.isError, true);
          assert.include(encodeJson(upd.output), "Denied by policy");
          assert.strictEqual(sentMessageFromToolItem(upd), undefined);
        }
        for (const [turn, id, expected] of [
          [turn1, "send-streaming", inProgressText],
          [turn1, "send-streaming-unpublished", undefined],
          [turn1, "send-late", lateText],
          [turn1, "send-late-unpublished", undefined],
          [turn1, "send-late-args", "Second args"],
          [turn1, "send-bare-fail-sibling", "Shared ready"],
          [turn1, "send-unfinished", undefined],
          [turn2, "turn2-leaked-check", undefined],
        ] as const) {
          assert.strictEqual(sentMessageFromToolItem(toolOf(turn, id)!), expected, id);
        }
        assert.strictEqual(toolOf(turn1, "send-late-error-sibling")?.output, undefined);
        assert.strictEqual(
          previewRecordingIdFromToolItem(toolOf(turn1, "recording-stop")!),
          `${threadId}-rec-1`,
        );
        assert.deepEqual(toolOutputImages(toolOf(turn1, "snapshot")?.output), [
          { mimeType: "image/png", data: "AAAA" },
        ]);
        assert.isTrue(yield* mcpSessions.areToolResultImagesRecovered(instanceId));
        assert.deepEqual(
          ["tab-1", "tab-2", "tab-3"].map((t) =>
            toolOutputImages(toolOf(turn1, `large-${t}`)?.output).map((img) => img.data?.length),
          ),
          [[largeShot.length], [largeShot.length], [undefined]],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter work after the prompt ends", () => {
  it.effect("continues in one run when a finished daemon wakes the agent", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand({ IsDaemon: true, WaitMsBeforeAsync: 500 });
      assert.equal((yield* agy.thread.turn("chart")).terminal.status, "completed");

      yield* agy.send(u.cmdDone(agy.command));
      assert.lengthOf(agy.offers, 1);
      const followUp = {
        toolCallId: "call_analyze",
        kind: "execute",
        title: "node analyze.mjs",
      } as const;
      const permFiber = yield* agy
        .controller()
        .requestPermission({
          sessionId: SESSION_ID,
          toolCall: { ...followUp, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
      const cont = yield* agy.thread.startTurn("chart", agy.continuation);
      assert.deepEqual(yield* Fiber.join(permFiber), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      yield* TestClock.adjust("10 seconds");
      yield* agy.send({ sessionUpdate: "tool_call", ...followUp, status: "completed" });
      yield* agy.send(u.msg("Here is the chart."));
      yield* TestClock.adjust("10 seconds");
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* cont.awaitTerminal()).status, "completed");
      assert.isTrue(agy.harness.turnItems(cont).some((i) => i.type === "assistant_message"));
      assert.equal(
        agy.harness.turnItems().find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId)
          ?.status,
        "completed",
      );
      assert.lengthOf(agy.offers, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  const abortAfter = (reason: string) =>
    `E1218 09:20:17.230196  80 errorreport.go:271] write /private/session: ${reason}\nSIGABRT: abort\n` +
    "x".repeat(180000);
  it.effect.each([
    { name: "no space left on device", log: abortAfter("no space left on device"), full: true },
    { name: "database or disk is full", log: abortAfter("database or disk is full"), full: true },
    { name: "permission denied", log: abortAfter("permission denied"), full: false },
    {
      name: "a log cut off by the full disk",
      log:
        "E1218 21:12:33.076844  656 dbtrajectory.go:653] TRAJ_STORAGE_V1_DISK_FULL: failed to save step 2: database or disk is full\n" +
        "E1218 21:12:33.079191  656 errorreport.go:271] write /private/sess",
      full: true,
    },
  ])("classifies an agy exit after $name", ({ log, full }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const agy = yield* openAgyHarness({
        profileDirectory,
        runtime: (_, { profileMcpLogFile }) => ({
          onPrompt: () =>
            Effect.gen(function* () {
              assert.isDefined(profileMcpLogFile);
              yield* fs
                .makeDirectory(path.dirname(profileMcpLogFile!), { recursive: true })
                .pipe(Effect.orDie);
              yield* fs.writeFileString(profileMcpLogFile!, log).pipe(Effect.orDie);
              return yield* new EffectAcpErrors.AcpProcessExitedError({ code: 2 });
            }),
        }),
      });
      const turn = yield* agy.thread.startTurn("continue");
      const { failure } = yield* turn.awaitTerminal();
      // An exit with no other cause keeps the plain process code, which the crash count reads.
      assert.equal(
        failure?.code,
        full ? "provider_storage_full" : "process_exited",
        failure?.message,
      );
      assert.notInclude(failure!.message, "/private/sess");
      if (full) {
        assert.equal(failure?.retryable, false);
        assert.include(failure!.message, "Check free space");
      }
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the run open while a command the agent waits for still runs", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-deferred-usage-");
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        {
          profileDirectory: profile.dir,
          firstPromptUsage: {
            inputTokens: 10,
            cachedReadTokens: 100,
            outputTokens: 8,
            thoughtTokens: 3,
            totalTokens: 118,
          },
          beforeFirstPromptEnds: profile.writePlannerStep(0, {
            status: 3,
            usage: { uncachedInput: 10, cachedRead: 100, output: 8, reasoning: 3 },
          }),
        },
      );
      const turn = yield* agy.thread.startTurn("chart");
      yield* agy.awaitPromptSettled();
      for (const minute of [10, 20, 30]) {
        yield* TestClock.adjust("10 minutes");
        yield* agy.send({
          sessionUpdate: "tool_call_update",
          ...agy.command,
          status: "in_progress",
          rawOutput: { output: `fetched ${minute} pages` },
        });
      }
      yield* TestClock.adjust("10 minutes");
      yield* agy.send(u.cmdDone(agy.command));
      yield* TestClock.adjust("10 seconds");
      yield* agy.send(u.msg("Here is the chart."));
      yield* profile.writePlannerStep(1, {
        status: 3,
        usage: { uncachedInput: 25, cachedRead: 250, output: 12, reasoning: 5 },
      });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(agy.harness.assistantText(turn), "Here is the chart.");
      assert.lengthOf(agy.offers, 0);
      // Even though PromptResponse reported wire usage before the background hold, post-settle
      // steps inside the same deferred turn are still folded into turnTokenUsage.
      const turnId = yield* turn.providerTurnId;
      assert.deepEqual(
        agy.harness
          .eventsOf("provider_turn.updated")
          .find((e) => e.providerTurn.id === turnId && e.providerTurn.status === "completed")
          ?.providerTurn.turnTokenUsage,
        {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 385,
          cachedInputTokens: 350,
          cacheCreationTokens: 0,
          outputTokens: 20,
          reasoningTokens: 8,
        },
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("settles a silent background command after the post-settle hold timeout", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand({ WaitMsBeforeAsync: 10000 });
      const turn = yield* agy.thread.startTurn("chart");
      yield* agy.awaitPromptSettled();
      yield* TestClock.adjust("20 minutes");
      yield* TestClock.adjust("11 minutes");
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      assert.isNull(terminal.failure);
      assert.lengthOf(agy.offers, 0);
      const commandStatus = () =>
        agy.harness
          .turnItems(turn)
          .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId)?.status;
      // The command still runs in agy; its own exit settles the row.
      assert.equal(commandStatus(), "running");
      // Its exit may never be reported, so it must not pin the session or block worktree switches.
      assert.isFalse(yield* agy.harness.session.hasPendingBackgroundWork!);
      assert.isTrue(yield* agy.harness.session.hasRunningDetachedCommand!);
      yield* agy.send(u.cmdDone(agy.command));
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) =>
          e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
          e.turnItem.status === "completed",
      );
      assert.isFalse(yield* agy.harness.session.hasRunningDetachedCommand!);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("handles two parallel background commands finishing 500 ms apart", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-race-");
      const cmd1 = {
        toolCallId: "call_gates",
        kind: "execute",
        title: "bin/gates back",
        rawInput: { CommandLine: "bin/gates back", WaitMsBeforeAsync: 10000 },
      } as const;
      const cmd2 = {
        toolCallId: "call_tests",
        kind: "execute",
        title: "bin/session test",
        rawInput: { CommandLine: "bin/session test", WaitMsBeforeAsync: 10000 },
      } as const;
      const agy = yield* openRunningCommand(
        {},
        {
          profileDirectory: profile.dir,
          firstPromptUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...cmd1, status: "in_progress" },
            { sessionUpdate: "tool_call", ...cmd2, status: "in_progress" },
          ],
        },
      );
      const turn = yield* agy.thread.startTurn("run checks");
      yield* agy.awaitPromptSettled();

      yield* profile.writeJson(SESSION_ID, "messages", "msg-1.json", {
        id: "msg-1",
        priority: "MESSAGE_PRIORITY_HIGH",
        sender: `${SESSION_ID}/task-1`,
      });
      yield* profile.writeJson(SESSION_ID, "messages", "read.json", { "msg-1": true });
      yield* profile.writeTranscript(SESSION_ID, [
        tStep(1, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-1"),
      ]);
      yield* agy.send(u.cmdDone(cmd1, "ok larastan"));

      yield* TestClock.adjust("500 millis");
      yield* profile.writeJson(SESSION_ID, "messages", "msg-2.json", {
        id: "msg-2",
        priority: "MESSAGE_PRIORITY_HIGH",
        sender: `${SESSION_ID}/task-2`,
      });
      yield* agy.send(u.cmdDone(cmd2, "34 passed"));
      assert.equal((yield* Queue.takeAll(agy.scheduledFinalizes)).at(-1), "2 minutes");

      yield* TestClock.adjust("8 seconds");
      yield* agy.send(u.msg("gates passed; waiting for tests."));
      assert.equal((yield* Queue.takeAll(agy.scheduledFinalizes)).at(-1), "2 minutes");
      yield* profile.writeJson(SESSION_ID, "messages", "read.json", {
        "msg-1": true,
        "msg-2": true,
      });
      const stepsBeforeReply2 = [
        tStep(1, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-1"),
        tStep(2, "PLANNER_RESPONSE", "gates passed; waiting for tests."),
        tStep(3, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-2"),
      ];
      yield* profile.writeTranscript(SESSION_ID, stepsBeforeReply2);
      yield* agy.send(AGY_USAGE);
      assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
      yield* TestClock.adjust("3 seconds");
      assert.equal(yield* Queue.take(agy.scheduledFinalizes), "2 minutes");

      yield* TestClock.adjust("6 seconds");
      yield* agy.send(u.msg("All 34 tests passed."));
      assert.equal((yield* Queue.takeAll(agy.scheduledFinalizes)).at(-1), "2 minutes");
      yield* profile.writeTranscript(SESSION_ID, [
        ...stepsBeforeReply2,
        tStep(4, "PLANNER_RESPONSE", "All 34 tests passed."),
      ]);
      yield* agy.send(AGY_USAGE);
      assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
      yield* TestClock.adjust("3 seconds");

      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(agy.harness.assistantText(turn), "All 34 tests passed.");
      assert.lengthOf(agy.offers, 0);
      // Post-settle output ran without a readable step DB, so wire-only usage stays partial.
      const turnId = yield* turn.providerTurnId;
      assert.equal(
        agy.harness
          .eventsOf("provider_turn.updated")
          .find((e) => e.providerTurn.id === turnId && e.providerTurn.status === "completed")
          ?.providerTurn.turnTokenUsage?.usageStatus,
        "partial",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #49150 a wake an earlier turn left unread holds every later turn for two minutes
  it.effect("ends a turn at once when an unread inbox wake predates its prompt", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-orphan-");
      yield* profile.writeJson(SESSION_ID, "messages", "orphan.json", {
        id: "orphan",
        priority: "MESSAGE_PRIORITY_HIGH",
        sender: `${SESSION_ID}/task-2297`,
        timestamp: "1969-12-31T00:00:00.000Z",
      });
      const agy = yield* openAgyHarness({
        profileDirectory: profile.dir,
        runtime: {
          onPrompt: (_payload, _options, ctrl) =>
            ctrl
              .emitSessionUpdate(u.msg("OK"))
              .pipe(Effect.andThen(ctrl.emitSessionUpdate(AGY_USAGE)), Effect.as(END_TURN)),
        },
      });
      const turn = yield* agy.thread.startTurn("reply with OK");
      const outcome = yield* Effect.raceFirst(
        turn.awaitTerminal().pipe(Effect.map((terminal) => terminal.status)),
        Queue.take(agy.scheduledFinalizes),
      );
      assert.equal(outcome, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends the run when t3_background_wait releases a running command", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand({ WaitMsBeforeAsync: 10000 });
      const turn = yield* agy.thread.startTurn("chart");
      yield* agy.awaitPromptSettled();
      const original = agy.harness
        .turnItems(turn)
        .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId);
      assert.isDefined(original);

      const taskIds = [`${SESSION_ID}/task-2`];
      assert.deepEqual(
        (yield* agy.harness.session.awaitBackgroundTasks!({
          providerThread: agy.thread.currentProviderThread(),
          taskIds,
          awaited: false,
        })).matched,
        taskIds,
      );
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.equal(agy.controller().cancels(), 0);
      assert.equal(
        agy.harness.turnItems(turn).find((i) => i.id === original!.id)?.status,
        "running",
      );

      yield* agy.send(u.cmdDone(agy.command));
      const completed = yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) =>
          e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
          e.turnItem.status === "completed",
      );
      assert.equal(completed.turnItem.id, original!.id);
      assert.include(encodeJson(completed.turnItem), "Command exited with code 0.");
      assert.lengthOf(agy.offers, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers a running prompt with the next one and leaves its work running", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-steer-usage-");
      const agy = yield* openRunningCommand(
        {},
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.11",
          holdsFirstPrompt: true,
          firstPromptUsage: {
            inputTokens: 10,
            cachedReadTokens: 100,
            outputTokens: 8,
            thoughtTokens: 3,
            totalTokens: 118,
          },
          beforeFirstPromptEnds: profile.writePlannerStep(0, {
            status: 3,
            usage: { uncachedInput: 10, cachedRead: 100, output: 8, reasoning: 3 },
          }),
        },
      );
      assert.isTrue(agy.harness.capabilities.turns.supportsActiveSteering);
      const turn = yield* agy.thread.startTurn("chart");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId,
      );
      yield* agy.send(
        u.tc("call_artist", "Run invoke_subagent", "other", "completed", {
          Role: "Artist",
          Prompt: "Paint the scooter",
        }),
      );
      yield* turn.steer("Use opus subagents from now on");
      assert.equal(agy.controller().cancels(), 0);
      assert.lengthOf(agy.prompts, 2);
      assert.deepEqual(agy.prompts[1]!.prompt, [
        { type: "text", text: "Use opus subagents from now on" },
      ]);
      assert.isTrue(yield* Deferred.isDone(agy.prompts[0]!.released!));
      yield* TestClock.adjust("10 seconds");

      yield* agy.send(u.cmdDone(agy.command));
      yield* agy.send(u.msg("Switching to opus subagents."));
      yield* profile.writePlannerStep(1, {
        status: 3,
        usage: { uncachedInput: 15, cachedRead: 150, output: 6, reasoning: 2 },
      });
      yield* agy.send(AGY_USAGE);
      yield* agy.releaseSteer;
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      // The steer's PromptResponse omitted usage, leaving wire usage partial; native step usage
      // recovers the whole steered turn as complete.
      const turnId = yield* turn.providerTurnId;
      assert.deepEqual(
        agy.harness
          .eventsOf("provider_turn.updated")
          .find((e) => e.providerTurn.id === turnId && e.providerTurn.status === "completed")
          ?.providerTurn.turnTokenUsage,
        {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: true,
          inputTokens: 275,
          cachedInputTokens: 250,
          cacheCreationTokens: 0,
          outputTokens: 14,
          reasoningTokens: 5,
        },
      );
      assert.include(agy.harness.assistantText(turn), "Switching to opus subagents.");
      assert.equal(
        agy.harness
          .turnItems(turn)
          .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId)?.status,
        "completed",
      );
      const subStatuses = agy.harness.eventsOf("subagent.updated").map((e) => e.subagent.status);
      assert.notInclude(subStatuses, "interrupted");
      assert.equal(subStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #45844 coordinator wakes idle swarm worker and waits on board
  it.effect(
    "keeps a silent coordinator turn open while a woken swarm worker makes progress or runs a background command, and retires once that work ends",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-swarm-wd-");
        const workerId = "11111111-1111-4000-8000-111111111111";
        yield* profile.writeMembers(workerId, "working", "worker");
        yield* profile.writeTranscript(workerId, [tStep(0, "PLANNER_RESPONSE", "Starting work")]);

        const agy = yield* openRunningCommand(
          {},
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.11",
            holdsFirstPrompt: true,
            initialToolCalls: [
              u.tc("call_post_message", "Post to swarm board", "other", "completed", {
                text: "@worker take the follow-up",
              }),
              u.tc("call_swarm_wait", "Wait for swarm board", "other", "completed", { since: 3 }),
            ],
          },
        );
        const turn = yield* agy.thread.startTurn("coordinate");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        const terminalFiber = yield* turn
          .awaitTerminal()
          .pipe(Effect.forkScoped({ startImmediately: true }));

        const steps = [tStep(0, "PLANNER_RESPONSE", "Starting work")];
        for (const content of ["Editing files", "Running verification"]) {
          steps.push(tStep(steps.length, "PLANNER_RESPONSE", content));
          yield* profile.writeTranscript(workerId, steps);
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(agy.inactivityChecks), "rearm");
          assert.isUndefined(terminalFiber.pollUnsafe());
        }

        const taskId = `${workerId}/task-4`;
        const rendering = [
          ...steps,
          tStep(3, "PLANNER_RESPONSE", undefined, {
            tool_calls: [
              { name: "run_command", args: { CommandLine: '"blender -b scene.blend"' } },
            ],
          }),
          {
            step_index: 4,
            type: "RUN_COMMAND",
            status: "RUNNING",
            created_at: "2026-12-06T05:13:40Z",
            content: `Tool is running as a background task with task id: ${taskId}`,
          },
          tStep(5, "PLANNER_RESPONSE", undefined, {
            tool_calls: [{ name: "swarm_wait", args: { since: 4 } }],
          }),
        ];
        yield* profile.writeTranscript(workerId, rendering);
        yield* profile.writeMembers(workerId, "mentions", "worker");
        for (const _ of [15, 30]) {
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(agy.inactivityChecks), "rearm");
        }
        assert.isUndefined(terminalFiber.pollUnsafe());

        yield* profile.writeTranscript(workerId, [
          ...rendering,
          tStep(
            6,
            "SYSTEM_MESSAGE",
            `[Message] timestamp=2026-12-06T06:00:00Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:`,
          ),
        ]);
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(agy.inactivityChecks), "retired");
        const failed = yield* Fiber.join(terminalFiber);
        assert.equal(failed.status, "failed");
        assert.include(failed.failure?.message ?? "", "15 minutes");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers a continuation run that keeps working after its wake", () =>
    Effect.gen(function* () {
      const agy = yield* openRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
      );
      yield* agy.thread.turn("chart");
      yield* agy.send(u.cmdDone(agy.command));
      assert.lengthOf(agy.offers, 1);
      yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
      const cont = yield* agy.thread.startTurn("chart", agy.continuation);
      const followUp = {
        toolCallId: "call_build",
        kind: "execute",
        title: "vp run build",
      } as const;
      yield* agy.send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
      );

      assert.isTrue(Exit.isSuccess(yield* cont.steer("Skip the build").pipe(Effect.exit)));
      assert.equal(agy.controller().cancels(), 0);
      assert.lengthOf(agy.prompts, 2);
      assert.deepEqual(agy.prompts[1]!.prompt, [{ type: "text", text: "Skip the build" }]);

      yield* agy.send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
      yield* TestClock.adjust("16 minutes");
      assert.equal((yield* cont.awaitTerminal()).status, "failed");
    }).pipe(Effect.provide(layerSession)),
  );

  describe("deferred mid-turn prompt steers", () => {
    const openSteerHarness = (hasPendingReply?: () => Effect.Effect<boolean>) =>
      openRunningCommand(
        {},
        {
          agentVersion: "1.5.11",
          holdsFirstPrompt: true,
          initialToolCalls: [],
          skipInitialReply: true,
          skipInitialUsage: true,
          ...(hasPendingReply ? { hasPendingReply } : {}),
        },
      );
    const steerEvents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      events.flatMap((e) =>
        e.type === "steer.updated"
          ? [[e.messageId, e.status, e.atPromptStart ?? false] as const]
          : [],
      );
    const latestAssistantMessages = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      [
        ...new Map(
          events.flatMap((e) =>
            e.type === "turn_item.updated" && e.turnItem.type === "assistant_message"
              ? [[String(e.turnItem.id), e.turnItem] as const]
              : [],
          ),
        ).values(),
      ].toSorted((a, b) => a.ordinal - b.ordinal);
    const finalAssistantTexts = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
      latestAssistantMessages(events)
        .filter((item) => item.phase === "final_answer")
        .map((item) => item.text);

    const layerIngest = (() => {
      const database = SqlitePersistence.layerMemory;
      const stores = Layer.merge(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ).pipe(Layer.provide(database));
      const eventSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database)));
      const git = GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "agy-steer-ingest-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const instances = ProviderInstanceRegistry.layerEmpty;
      return Layer.mergeAll(
        database,
        stores,
        eventSink,
        ThreadCommandExecutor.layer,
        git,
        instances,
        ProviderEventIngestor.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              instances,
              stores,
              eventSink,
              IdAllocator.layer,
              ThreadCommandExecutor.layer,
            ).pipe(Layer.provideMerge(git)),
          ),
        ),
      ).pipe(Layer.provideMerge(layerSession));
    })();

    it.effect(
      "orders a mid-reasoning steer after the first final reply in persisted projections",
      () =>
        Effect.gen(function* () {
          const agy = yield* openSteerHarness();
          const steerId = MessageId.make("message-antigravity-mid-reasoning-steer");
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* agy.send(u.thought("Reasoning about prompt 1."));
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type === "reasoning",
          );
          const beforeSteerCount = agy.harness.events().length;
          const providerTurnId = (yield* turn.awaitStarted()).id;

          yield* turn.steer("Also check the second case", { messageId: steerId });
          const firstAnswer = "I'll fix this in the next release. For now, restart the server.";
          const secondAnswer =
            "The second case also looks good after checking the handler, projection store, and ordering invariants across both replies in detail.";
          yield* agy.send(u.msg(firstAnswer));
          yield* agy.send(AGY_USAGE);
          yield* agy.send(u.thought("Checking the second case."));
          yield* agy.send(u.msg(secondAnswer));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
          yield* turn.awaitTerminal();

          const allEvents = agy.harness.events();
          const beforeSteer = allEvents.slice(0, beforeSteerCount);
          const afterSteer = allEvents.slice(beforeSteerCount);
          assert.deepEqual(steerEvents(afterSteer), [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ]);

          const now = yield* DateTime.now;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const providerSessionId = agy.harness.session.providerSession.id;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: agy.threadId }),
                type: "thread.created",
                threadId: agy.threadId,
                occurredAt: now,
                payload: {
                  ...agy.thread.appThread,
                  projectId: ProjectId.make("project-antigravity-wake"),
                  worktreePath: null,
                  branchPullRequest: null,
                  activeOrderKey: null,
                },
              },
            ],
          });
          const ingest = (event: ProviderAdapter.ProviderAdapterEvent) =>
            ingestor.ingestNormalized({
              providerSessionId,
              providerInstanceId: agy.instanceId,
              threadId: agy.threadId,
              event,
            });
          for (const event of beforeSteer) yield* ingest(event);
          const steerItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.userTurnItem({ messageId: steerId }),
            threadId: agy.threadId,
            runId: turn.runId,
            nodeId: null,
            providerThreadId: turn.providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            messageId: steerId,
            inputIntent: "steer",
            text: "Also check the second case",
            attachments: [],
          };
          yield* ingest({
            type: "turn_item.updated",
            driver: ProviderDriverKind.make("antigravity"),
            turnItem: steerItem,
          });
          for (const event of afterSteer) yield* ingest(event);

          const items = [
            ...(yield* projectionStore.getThreadSnapshot(agy.threadId)).projection.turnItems,
          ].sort((a, b) => a.ordinal - b.ordinal);
          const firstReplyItem = items.find(
            (i) => i.type === "assistant_message" && i.text === firstAnswer,
          );
          const persistedSteer = items.find(
            (i) => i.type === "user_message" && i.messageId === steerId,
          );
          const secondReplyItem = items.find(
            (i) => i.type === "assistant_message" && i.text === secondAnswer,
          );
          assert.isDefined(firstReplyItem);
          assert.isDefined(persistedSteer);
          assert.isDefined(secondReplyItem);
          assert.equal(
            firstReplyItem?.type === "assistant_message" && firstReplyItem.phase,
            "final_answer",
          );
          assert.equal(persistedSteer?.status, "completed");
          assert.isBelow(firstReplyItem!.ordinal, persistedSteer!.ordinal);
          assert.isBelow(persistedSteer!.ordinal, secondReplyItem!.ordinal);
        }).pipe(Effect.provide(layerIngest)),
    );

    it.effect.each([
      { label: "a running background command", profiledSubagent: false },
      { label: "a profiled subagent reporting mid-reply", profiledSubagent: true },
    ])(
      "keeps the answer to a steer final when $label wakes up and runs a tool before replying",
      ({ profiledSubagent }) =>
        Effect.gen(function* () {
          const profile = profiledSubagent ? yield* makeAgyProfile("t3-ag-steer-sub-") : undefined;
          if (profile !== undefined) yield* profile.seedSubagent("child-1");
          const agy = yield* openRunningCommand(
            {},
            {
              agentVersion: "1.5.11",
              detachedChild: profiledSubagent,
              ...(profile !== undefined ? { profileDirectory: profile.dir } : {}),
              holdsFirstPrompt: true,
              skipInitialReply: true,
              skipInitialUsage: true,
            },
          );
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.nativeItemRef?.nativeId ===
              (profiledSubagent ? "call_research" : agy.command.toolCallId),
          );
          yield* agy.send(u.msg("I'll report when the job finishes."));
          yield* agy.send(AGY_USAGE);
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type === "assistant_message",
          );

          yield* turn.steer("Which config does the job read?", {
            messageId: MessageId.make("steer-1"),
          });
          const steerAnswer = "It reads config/prod.yaml, falling back to config/default.yaml.";
          yield* agy.send(u.msg(steerAnswer));
          yield* agy.send(AGY_USAGE);
          // A background subagent's approved tool call must not reopen the finished reply.
          yield* agy.controller().requestPermission({
            sessionId: SESSION_ID,
            toolCall: {
              toolCallId: "11111111-1111-4111-8111-111111111111:call_read",
              kind: "read",
              title: "Read config.yaml",
              status: "pending",
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
          const secondSteerId = MessageId.make("steer-2");
          yield* turn.steer("And which port does it use?", { messageId: secondSteerId });
          const secondSteerAnswer = "It listens on port 8080.";
          yield* agy.send(u.msg(secondSteerAnswer));
          if (profile !== undefined) {
            yield* profile.writeJson(SESSION_ID, "messages", "report.json", { sender: "child-1" });
          } else {
            yield* agy.send(u.tcu(agy.command.toolCallId, "completed"));
          }
          yield* agy.send(AGY_USAGE);
          if (profile !== undefined) {
            yield* agy.harness.awaitEventOf(
              "subagent.updated",
              (e) => e.subagent.status === "idle",
            );
          }
          yield* agy.send(u.thought("The job finished; checking its log."));
          yield* agy.send(
            u.tc(
              "call_log_tail",
              "tail -n 20 job.log",
              "execute",
              "completed",
              { CommandLine: "tail -n 20 job.log" },
              { output: "done", exit_code: 0 },
            ),
          );
          yield* agy.send(u.msg("The job finished cleanly."));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
          yield* turn.awaitTerminal();

          const finals = finalAssistantTexts(agy.harness.events());
          assert.include(finals, steerAnswer);
          assert.include(finals, secondSteerAnswer);
          assert.deepStrictEqual(
            steerEvents(agy.harness.events()).filter(([id]) => id === secondSteerId),
            [],
          );
        }).pipe(Effect.provide(layerSession)),
    );

    const job = {
      toolCallId: "call_job",
      kind: "execute",
      title: "node job.mjs",
      rawInput: { CommandLine: "node job.mjs" },
    } as const;
    const startJob = {
      sessionUpdate: "tool_call",
      ...job,
      status: "in_progress",
    } satisfies EffectAcpSchema.SessionUpdate;
    const startCheck = u.tc("call_check", "jj status", "execute", "in_progress", {
      CommandLine: "jj status",
    });
    const readJobLog = u.tc("call_log", "tail job.log", "execute", "completed", {
      CommandLine: "tail job.log",
    });

    it.effect.each([
      {
        when: "ends before the prior reply's usage_update",
        beforeSteer: [startJob, u.msg("Waiting."), u.cmdDone(job), AGY_USAGE],
        afterSteer: [],
      },
      {
        when: "ends while the prior reply is open",
        beforeSteer: [startJob, u.msg("Waiting.")],
        afterSteer: [u.cmdDone(job), AGY_USAGE],
      },
      {
        when: "ends while the prior step's tool runs",
        beforeSteer: [startJob, u.thought("Checking."), startCheck],
        afterSteer: [u.cmdDone(job), u.tcu("call_check", "completed")],
      },
      {
        when: "ends while the steer's own tool runs",
        beforeSteer: [startJob, u.msg("Waiting."), AGY_USAGE],
        afterSteer: [startCheck, u.cmdDone(job), u.tcu("call_check", "completed")],
      },
      {
        when: "starts after the steer's narration",
        beforeSteer: [u.msg("First answer."), AGY_USAGE],
        afterSteer: [u.msg("Starting the job."), AGY_USAGE, startJob],
      },
    ])("keeps a steer's answer final when background work $when", ({ beforeSteer, afterSteer }) =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const turn = yield* agy.thread.startTurn("prompt 1");
        for (const update of beforeSteer) yield* agy.send(update);

        yield* turn.steer("Which port does it use?", { messageId: MessageId.make("steer-1") });
        for (const update of afterSteer) yield* agy.send(update);
        yield* agy.send(u.msg("Port 8080."));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(readJobLog);
        yield* agy.send(u.msg("The job finished."));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(u.cmdDone(job));
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();

        assert.include(finalAssistantTexts(agy.harness.events()), "Port 8080.");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("keeps a second steer's answer final when background work ended before it", () =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.send(startJob);
        yield* agy.send(u.msg("Waiting."));
        yield* agy.send(AGY_USAGE);
        yield* turn.steer("Which config?", { messageId: MessageId.make("steer-1") });
        yield* agy.send(u.msg("config/prod.yaml."));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(u.cmdDone(job));

        yield* turn.steer("Which port?", { messageId: MessageId.make("steer-2") });
        yield* agy.send(u.msg("Port 8080."));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(readJobLog);
        yield* agy.send(u.msg("The job finished."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();

        assert.deepEqual(finalAssistantTexts(agy.harness.events()), [
          "Waiting.",
          "config/prod.yaml.",
          "Port 8080.",
        ]);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "keeps a steer's answer final when background work ended after a tool-only step",
      () =>
        Effect.gen(function* () {
          const agy = yield* openRunningCommand(
            {},
            {
              agentVersion: "1.5.11",
              initialToolCalls: [startJob],
              skipInitialReply: true,
            },
          );
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* Queue.take(agy.promptSettledWithBackgroundWork);
          yield* agy.send(u.cmdDone(job));

          yield* turn.steer("Which port?", { messageId: MessageId.make("steer-1") });
          yield* agy.send(u.msg("Port 8080."));
          yield* agy.send(AGY_USAGE);
          yield* agy.send(readJobLog);
          yield* agy.send(u.msg("The job finished."));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
          yield* turn.awaitTerminal();

          assert.deepEqual(finalAssistantTexts(agy.harness.events()), ["Port 8080."]);
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      { when: "before the steer", beforeSteer: [u.cmdDone(job)], afterAnswer: [] },
      { when: "after the answer", beforeSteer: [], afterAnswer: [u.cmdDone(job)] },
    ])(
      "keeps a steer's answer final when a tool-only prompt's background work ends $when",
      ({ beforeSteer, afterAnswer }) =>
        Effect.gen(function* () {
          const agy = yield* openRunningCommand(
            {},
            {
              agentVersion: "1.5.11",
              // agy reports a model step's usage before that step's tool calls.
              initialToolCalls: [AGY_USAGE, startJob],
              skipInitialReply: true,
              skipInitialUsage: true,
            },
          );
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* Queue.take(agy.promptSettledWithBackgroundWork);
          for (const update of beforeSteer) yield* agy.send(update);

          yield* turn.steer("Which port?", { messageId: MessageId.make("steer-1") });
          yield* agy.send(u.msg("Port 8080."));
          yield* agy.send(AGY_USAGE);
          for (const update of afterAnswer) yield* agy.send(update);
          yield* agy.send(readJobLog);
          yield* agy.send(u.msg("The job finished."));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
          yield* turn.awaitTerminal();

          // The settled prompt owes no reply, so the steer is read at once.
          assert.deepEqual(steerEvents(agy.harness.events()), []);
          assert.deepEqual(finalAssistantTexts(agy.harness.events()), ["Port 8080."]);
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "keeps a deferred steer's answer final when a settled tool-only prompt's background work ends before it",
      () =>
        Effect.gen(function* () {
          let pendingReply = true;
          const agy = yield* openRunningCommand(
            {},
            {
              agentVersion: "1.5.11",
              holdsFirstPrompt: true,
              initialToolCalls: [AGY_USAGE, startJob],
              skipInitialReply: true,
              skipInitialUsage: true,
              hasPendingReply: () => Effect.sync(() => pendingReply),
            },
          );
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.nativeItemRef?.nativeId === job.toolCallId,
          );
          yield* turn.steer("Which port?", { messageId: MessageId.make("steer-1") });
          yield* agy.releaseSteer;
          yield* Queue.take(agy.promptSettledWithBackgroundWork);
          yield* agy.send(u.cmdDone(job));

          yield* agy.send(u.msg("Port 8080."));
          yield* agy.send(AGY_USAGE);
          yield* agy.send(readJobLog);
          yield* agy.send(u.msg("The job finished."));
          yield* agy.send(AGY_USAGE);
          pendingReply = false;
          yield* TestClock.adjust("16 minutes");
          yield* turn.awaitTerminal();

          const events = agy.harness.events();
          const steerRead = events.findIndex(
            (e) => e.type === "steer.updated" && e.status === "completed",
          );
          assert.deepEqual(latestAssistantMessages(events.slice(0, steerRead)), []);
          assert.deepEqual(finalAssistantTexts(events), ["Port 8080."]);
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("defers a steer sent after a background wakeup's tool until the wakeup replies", () =>
      Effect.gen(function* () {
        const agy = yield* openRunningCommand(
          {},
          {
            agentVersion: "1.5.11",
            initialToolCalls: [AGY_USAGE, startJob],
            skipInitialReply: true,
            skipInitialUsage: true,
          },
        );
        const steerId = MessageId.make("steer-1");
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* Queue.take(agy.promptSettledWithBackgroundWork);
        yield* agy.send(u.cmdDone(job));
        yield* agy.send(readJobLog);

        yield* turn.steer("Which port?", { messageId: steerId });
        yield* agy.send(u.msg("The job finished."));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(u.msg("Port 8080."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();

        assert.deepEqual(steerEvents(agy.harness.events()), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("defers a steer sent before the previous steer is answered", () =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const secondSteerId = MessageId.make("steer-2");
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.send(u.msg("First answer."));
        yield* agy.send(AGY_USAGE);
        yield* turn.steer("Which config?", { messageId: MessageId.make("steer-1") });
        yield* turn.steer("Which port?", { messageId: secondSteerId });
        yield* agy.send(u.msg("config/prod.yaml."));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(u.msg("Port 8080."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();

        assert.deepEqual(steerEvents(agy.harness.events()), [
          [secondSteerId, "pending", false],
          [secondSteerId, "completed", true],
        ]);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("folds narration before a single-update tool call when it releases a steer", () =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const steerId = MessageId.make("steer-1");
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.send(u.msg("Let me check the config."));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );

        yield* turn.steer("Which port?", { messageId: steerId });
        yield* agy.send(
          u.tc("call_read", "cat config.yaml", "execute", "completed", {
            CommandLine: "cat config.yaml",
          }),
        );
        yield* agy.send(u.msg("Port 8080."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();

        assert.deepEqual(finalAssistantTexts(agy.harness.events()), []);
        assert.deepEqual(steerEvents(agy.harness.events()), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("marks a steer read after the MCP tool that asked for input completes", () =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const steerId = MessageId.make("steer-1");
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.send(u.tc("call_deploy", "deploy", "other", "in_progress"));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "call_deploy",
        );
        yield* turn.steer("Use staging from now on", { messageId: steerId });
        const elicitation = yield* agy
          .controller()
          .requestElicitation({
            sessionId: SESSION_ID,
            mode: "form",
            message: "Deploy where?",
            requestedSchema: {
              type: "object",
              properties: { target: { type: "string" } },
              required: ["target"],
            },
          })
          .pipe(Effect.forkScoped);
        const asked = yield* agy.harness.awaitEventOf(
          "runtime_request.updated",
          (e) => e.runtimeRequest.status === "pending",
        );

        yield* turn.respond({
          requestId: asked.runtimeRequest.id,
          answers: { target: "staging" },
        });
        yield* Fiber.join(elicitation);
        yield* agy.send(u.tcu("call_deploy", "completed"));
        yield* agy.send(u.msg("Deployed to staging."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();

        assert.deepEqual(steerEvents(agy.harness.events()), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("keeps a steer pending while a parallel tool awaits approval", () =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const steerId = MessageId.make("steer-1");
        const turn = yield* agy.thread.startTurn("prompt 1", {
          runtimePolicy: { runtimeMode: "approval-required", interactionMode: "default" },
        });
        yield* agy.send(startCheck);
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "call_check",
        );
        yield* turn.steer("Keep it brief", { messageId: steerId });
        const permission = yield* agy
          .controller()
          .requestPermission({
            sessionId: SESSION_ID,
            toolCall: {
              toolCallId: "call_build",
              kind: "execute",
              title: "vp build",
              status: "pending",
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          })
          .pipe(Effect.forkScoped);
        const asked = yield* agy.harness.awaitEventOf(
          "runtime_request.updated",
          (e) => e.runtimeRequest.status === "pending",
        );

        yield* agy.send(u.tcu("call_check", "completed"));
        yield* turn.respond({ requestId: asked.runtimeRequest.id, decision: "accept" });
        yield* Fiber.join(permission);
        yield* agy.send(u.tcu("call_build", "completed"));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === "call_build" &&
            e.turnItem.status === "completed",
        );
        assert.deepEqual(steerEvents(agy.harness.events()), [[steerId, "pending", false]]);

        yield* agy.send(u.msg("Built."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();
        assert.deepEqual(steerEvents(agy.harness.events()), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("keeps a long reply final when a background wakeup runs tools before replying", () =>
      Effect.gen(function* () {
        const encode = {
          toolCallId: "call_encode",
          kind: "execute",
          title: "node encode.mjs",
          rawInput: { CommandLine: "node encode.mjs" },
        } as const;
        const check = (id: string, command: string) =>
          u.tc(
            id,
            command,
            "execute",
            "completed",
            { CommandLine: command },
            { output: "ok", exit_code: 0 },
          );
        const narration = `The log has the encode's result. ${"Reading it and its size tells whether every frame was written. ".repeat(3)}`;
        const analysis = `## Codec tradeoffs\n\n${"AV1 keeps screen text sharp at the lowest bitrate. ".repeat(12)}`;
        const agy = yield* openRunningCommand(
          {},
          {
            skipInitialReply: true,
            skipInitialUsage: true,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...encode, status: "in_progress" },
              u.msg(analysis),
              AGY_USAGE,
              // agy reports a model step's usage before that step's tool calls.
              AGY_USAGE,
              check("call_ls", "ls -la"),
              check("call_ps", "ps -ef"),
              u.msg("The encode is still running."),
              AGY_USAGE,
              u.cmdDone(encode, "done"),
              u.msg(narration),
              AGY_USAGE,
              check("call_cat", "cat encode.log"),
              check("call_stat", "stat encode.log"),
              u.msg("The encode finished with no errors."),
              AGY_USAGE,
            ],
          },
        );
        const turn = yield* agy.thread.startTurn("Encode in the background and compare codecs");
        yield* turn.awaitTerminal();

        const finals = finalAssistantTexts(agy.harness.events());
        assert.include(finals, analysis);
        assert.notInclude(finals, narration);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      { when: "when no background work is active", beforeDraft: [] },
      {
        when: "after background work ended during a foreground tool",
        beforeDraft: [
          startJob,
          u.thought("Checking."),
          startCheck,
          u.cmdDone(job),
          u.tcu("call_check", "completed"),
        ],
      },
    ])("folds an unsteered Stop-hook draft $when", ({ beforeDraft }) =>
      Effect.gen(function* () {
        const draft = `Unsteered draft. ${"This rejected draft is long enough to qualify as substantive. ".repeat(3)}`;
        const agy = yield* openRunningCommand(
          {},
          {
            agentVersion: "1.5.11",
            skipInitialReply: true,
            skipInitialUsage: true,
            initialToolCalls: [
              ...beforeDraft,
              u.msg(draft, "msg-unsteered-draft"),
              AGY_USAGE,
              // agy reports the Stop-hook retry step's usage before its tool call.
              AGY_USAGE,
              u.tc("call_hook_0", "true", "execute", "completed", { CommandLine: "true" }),
              u.msg("Clean answer.", "msg-clean"),
              AGY_USAGE,
            ],
          },
        );
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* turn.awaitTerminal();

        assert.deepEqual(
          latestAssistantMessages(agy.harness.events()).map((item) => [item.text, item.phase]),
          [
            [draft, undefined],
            ["Clean answer.", undefined],
          ],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "folds a steered Stop-hook draft after a foreground tool when no background work is active",
      () =>
        Effect.gen(function* () {
          const agy = yield* openSteerHarness();
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* agy.send(u.thought("Reasoning about prompt 1."));
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type === "reasoning",
          );

          yield* turn.steer("Summarize concisely", { messageId: MessageId.make("steer-hook-1") });
          yield* agy.send(u.msg("Initial answer.", "msg-initial"));
          yield* agy.send(AGY_USAGE);
          yield* agy.send(
            u.tc("call_fg", "jj status", "execute", "in_progress", { CommandLine: "jj status" }),
          );
          yield* agy.send(u.tcu("call_fg", "completed"));
          const draft = `Steered draft. ${"This rejected draft is long enough to qualify as substantive. ".repeat(3)}`;
          yield* agy.send(u.msg(draft, "msg-draft-1"));
          yield* agy.send(AGY_USAGE);
          yield* agy.send(u.thought("Stop hook rejected the draft; retrying."));
          yield* agy.send(
            u.tc("call_hook_1", "true", "execute", "completed", { CommandLine: "true" }),
          );
          yield* agy.send(u.msg("Clean rewrite.", "msg-clean-1"));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
          yield* turn.awaitTerminal();

          assert.deepEqual(
            latestAssistantMessages(agy.harness.events()).map((item) => [item.text, item.phase]),
            [
              ["Initial answer.", "final_answer"],
              [draft, undefined],
              ["Clean rewrite.", undefined],
            ],
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "folds a steered Stop-hook draft when a steer arrives during a foreground command",
      () =>
        Effect.gen(function* () {
          const agy = yield* openSteerHarness();
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* agy.send(
            u.tc("call_fg", "jj status", "execute", "in_progress", { CommandLine: "jj status" }),
          );
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.nativeItemRef?.nativeId === "call_fg",
          );

          yield* turn.steer("Summarize concisely", {
            messageId: MessageId.make("steer-mid-fg-cmd"),
          });
          yield* agy.send(u.tcu("call_fg", "completed"));
          const draft = `Mid-tool draft. ${"This rejected draft is long enough to qualify as substantive. ".repeat(3)}`;
          yield* agy.send(u.msg(draft, "msg-mid-tool-draft"));
          yield* agy.send(AGY_USAGE);
          yield* agy.send(
            u.tc("call_hook_mid", "true", "execute", "completed", { CommandLine: "true" }),
          );
          yield* agy.send(u.msg("Clean rewrite.", "msg-mid-tool-clean"));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
          yield* turn.awaitTerminal();

          assert.deepEqual(
            latestAssistantMessages(agy.harness.events()).map((item) => [item.text, item.phase]),
            [
              [draft, undefined],
              ["Clean rewrite.", undefined],
            ],
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("folds a steered Stop-hook draft after a foreground permission request", () =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness();
        const turn = yield* agy.thread.startTurn("prompt 1", {
          runtimePolicy: { runtimeMode: "approval-required", interactionMode: "default" },
        });
        yield* agy.send(u.msg("First answer.", "msg-first"));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "First answer.",
        );

        const steerId = MessageId.make("steer-hook-perm");
        yield* turn.steer("One more check", { messageId: steerId });
        yield* agy.send(AGY_USAGE);
        const permFiber = yield* agy
          .controller()
          .requestPermission({
            sessionId: SESSION_ID,
            toolCall: {
              toolCallId: "call_perm",
              kind: "execute",
              title: "check",
              status: "pending",
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          })
          .pipe(Effect.forkScoped);
        const approvalEvt = yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "approval_request",
        );
        if (approvalEvt.turnItem.type !== "approval_request") {
          return assert.fail("expected approval request");
        }
        yield* turn.respond({ requestId: approvalEvt.turnItem.requestId, decision: "accept" });
        yield* Fiber.join(permFiber);
        yield* agy.send(u.tcu("call_perm", "completed"));
        yield* agy.send(u.msg("Rejected draft.", "msg-draft-2"));
        yield* agy.send(AGY_USAGE);
        yield* agy.send(
          u.tc("call_hook_2", "true", "execute", "completed", { CommandLine: "true" }),
        );
        yield* agy.send(u.msg("Clean terminal.", "msg-terminal"));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* turn.awaitTerminal();

        const events = agy.harness.events();
        assert.deepEqual(
          latestAssistantMessages(events).map((item) => [item.text, item.phase]),
          [
            ["First answer.", "final_answer"],
            ["Rejected draft.", undefined],
            ["Clean terminal.", undefined],
          ],
        );
        assert.deepStrictEqual(
          steerEvents(events).filter(([id]) => id === steerId),
          [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      { label: "with usage_update after the tool", usageAfterTool: true },
      { label: "without usage_update after the tool", usageAfterTool: false },
    ])(
      "marks a steer read at the next model step when no assistant text preceded it ($label)",
      ({ usageAfterTool }) =>
        Effect.gen(function* () {
          const agy = yield* openSteerHarness();
          const steerId = MessageId.make("message-antigravity-tool-only-steer");
          const stepTool = (id: string, status: "in_progress" | "completed") =>
            status === "in_progress"
              ? u.tc(id, `run ${id}`, "execute", status, { CommandLine: `run ${id}` })
              : u.tcu(id, status);
          const turn = yield* agy.thread.startTurn("prompt 1");
          yield* agy.send(stepTool("call_step_1", "in_progress"));
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type !== "user_message",
          );

          yield* turn.steer("Also run the integration suite", { messageId: steerId });
          yield* agy.send(stepTool("call_step_1", "completed"));
          if (usageAfterTool) yield* agy.send(AGY_USAGE);
          yield* agy.send(stepTool("call_step_2", "in_progress"));
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.nativeItemRef?.nativeId === "call_step_2",
          );
          assert.deepEqual(
            steerEvents(agy.harness.events()).filter(([id]) => id === steerId),
            [
              [steerId, "pending", false],
              [steerId, "completed", true],
            ],
          );
          yield* agy.send(stepTool("call_step_2", "completed"));
          if (usageAfterTool) yield* agy.send(AGY_USAGE);
          yield* agy.send(u.thought("Checking the integration suite output."));
          yield* agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.type === "reasoning" &&
              e.turnItem.text.includes("Checking the integration suite output."),
          );
          yield* agy.releaseSteer;
          yield* turn.awaitTerminal();
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      { label: "settles an absorbed steer in place", stop: false },
      {
        label:
          "leaves a deferred steer pending on Stop so orchestration reports delivery unconfirmed",
        stop: true,
      },
    ])("$label", ({ stop }) =>
      Effect.gen(function* () {
        const agy = yield* openSteerHarness(stop ? undefined : () => Effect.succeed(false));
        const steerId = MessageId.make(`message-antigravity-${stop ? "stop" : "settle"}-steer`);
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.send(u.thought("Thinking."));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "reasoning",
        );
        yield* turn.steer(stop ? "Stop before reading this" : "Keep it brief", {
          messageId: steerId,
        });
        if (stop) {
          const stopFiber = yield* turn
            .interrupt({ requestRuntimeRestart: true })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* agy.releaseSteer;
          yield* Fiber.join(stopFiber);
        } else {
          yield* agy.send(u.msg("First answer."));
          yield* agy.send(AGY_USAGE);
          yield* agy.releaseSteer;
        }
        yield* turn.awaitTerminal();
        assert.deepEqual(
          steerEvents(agy.harness.events()),
          stop
            ? [[steerId, "pending", false]]
            : [
                [steerId, "pending", false],
                [steerId, "completed", false],
              ],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    // Step order recorded from agy 1.6.5: a steer becomes user input only once agy takes it.
    it.effect.each([
      { label: "keeps a launch notice unread through the old step's own tool call", read: false },
      { label: "reports a launch notice answered in one reply after a tool", read: true },
    ])("$label", ({ read }) =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-notice-");
        yield* profile.appendStep(14, 3, "prompt 1");
        const agy = yield* openRunningCommand(
          {},
          {
            profileDirectory: profile.dir,
            agentVersion: "1.6.5",
            holdsFirstPrompt: true,
            initialToolCalls: [u.msg("Running the tests.")],
            skipInitialReply: true,
            skipInitialUsage: true,
            hasPendingReply: () => Effect.succeed(false),
          },
        );
        assert.isTrue(agy.harness.session.reportsLaunchNoticeReads);
        const notice = "The thread you launched ended.";
        const messageId = MessageId.make("launch-completed");
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        const tool = (status: "in_progress" | "completed") =>
          status === "completed"
            ? u.tcu("call_tests", status)
            : u.tc("call_tests", "vp test", "execute", status, { CommandLine: "vp test" });
        const steer = turn.steer(notice, { messageId, requeuedIfUnread: true });

        if (!read) yield* steer;
        yield* profile.appendStep(15, 3, "Running the tests.");
        yield* agy.send(AGY_USAGE);
        yield* agy.send(tool("in_progress"));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "call_tests",
        );
        if (read) {
          yield* steer;
          yield* agy.send(tool("completed"));
          yield* profile.appendStep(14, 3, notice);
          yield* profile.appendStep(15, 3, "The launched thread is done.");
          yield* agy.send(u.msg("The launched thread is done."));
          yield* agy.send(AGY_USAGE);
          // Reported while the turn runs, not only when it settles.
          yield* agy.harness.awaitEventOf("steer.updated", (e) => e.status === "completed");
          yield* agy.releaseSteer;
        } else {
          const stop = yield* turn
            .interrupt({ requestRuntimeRestart: true })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* agy.releaseSteer;
          yield* Fiber.join(stop);
        }
        yield* turn.awaitTerminal();
        assert.deepEqual(
          steerEvents(agy.harness.events()),
          read ? [[messageId, "completed", false]] : [],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    // regression: #51206 agy left the steer's session/prompt open after its final reply
    it.effect("completes a steered turn whose steer prompt stays open", () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-open-steer-");
        yield* profile.appendStep(14, 3, "prompt 1");
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 500 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.11",
            holdsFirstPrompt: true,
            skipInitialReply: true,
            skipInitialUsage: true,
            hasPendingReply: () => Effect.succeed(false),
          },
        );
        const steerId = MessageId.make("message-antigravity-open-steer");
        const turn = yield* agy.thread.startTurn("prompt 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId,
        );
        yield* turn.steer("Keep it brief", { messageId: steerId });
        yield* profile.appendStep(14, 3, "Keep it brief");
        yield* profile.appendStep(15, 3, "Brief answer.");
        yield* agy.send(u.msg("Brief answer."));
        yield* agy.send(AGY_USAGE);
        const terminal = yield* turn.awaitTerminal().pipe(Effect.forkScoped);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* Fiber.join(terminal)).status, "completed");
        assert.deepEqual(steerEvents(agy.harness.events()), [
          [steerId, "pending", false],
          [steerId, "completed", false],
        ]);
      }).pipe(Effect.provide(layerSession)),
    );
  });

  it.effect.each([
    { reports: "after the prompt ends", duringPrompt: false },
    { reports: "while the prompt runs", duringPrompt: true },
  ])("keeps a detached subagent running until it reports $reports", ({ duringPrompt }) =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-ag-kids-");
      yield* profile.seedSubagent("child-1");
      const report = profile.writeJson(SESSION_ID, "messages", "report.json", {
        sender: "child-1",
      });
      if (duringPrompt) yield* report;

      const agy = yield* openRunningCommand(
        {},
        { profileDirectory: profile.dir, detachedChild: true },
      );
      const turn = yield* agy.thread.startTurn("research");
      yield* agy.awaitPromptSettled();
      assert.equal(agy.harness.subagents().at(-1)?.status, duringPrompt ? "idle" : "running");
      if (!duringPrompt) {
        yield* TestClock.adjust("10 minutes");
        yield* report;
        yield* agy.send(u.msg("The researcher found it."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
      }
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.equal(agy.harness.subagents().at(-1)?.status, "idle");
      assert.equal(
        agy.harness.assistantText(turn).includes("The researcher found it."),
        !duringPrompt,
      );
      assert.lengthOf(agy.offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "projects Antigravity subagent transcript thinking, typed tools, and assistant reply live and keeps them when Idle",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-sub-live-");
        yield* profile.seedSubagent("child-1", {
          role: "Codebase Researcher",
          content: "Read README.md",
        });
        const baseSteps = [
          tStep(0, "SYSTEM_MESSAGE", "Read README.md"),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            model: "gemini-4-neon-high",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: { Path: '"/project/README.md"', Target: '"old"', Replacement: '"new"' },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          }),
          tStep(2, "GENERIC", "Created At: 2026-11-26T02:00:00+01:00\n1: old line"),
          tStep(3, "GENERIC", "Updated README.md"),
        ];
        yield* profile.writeTranscript("child-1", baseSteps);

        const agy = yield* openRunningCommand(
          {},
          { profileDirectory: profile.dir, detachedChild: true },
        );
        const turn = yield* agy.thread.startTurn("research");
        yield* agy.awaitPromptSettled();
        const childThreadId = agy.harness.eventsOf("app_thread.created")[0]?.appThread.id;
        assert.isDefined(childThreadId);
        yield* TestClock.adjust("1 second");

        yield* profile.writeTranscript("child-1", [
          ...baseSteps,
          tStep(4, "GENERIC", "All tests passed."),
          tStep(5, "PLANNER_RESPONSE", "Updated README.md and verified all tests pass."),
        ]);
        yield* profile.writeJson(SESSION_ID, "messages", "report.json", { sender: "child-1" });
        yield* agy.send(u.msg("The researcher finished."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        yield* turn.awaitTerminal();

        const childItems = agy.harness
          .turnItems()
          .filter((i) => i.threadId === childThreadId)
          .toSorted((a, b) => a.ordinal - b.ordinal);
        assert.deepEqual(
          childItems.map((i) => i.type),
          [
            "user_message",
            "reasoning",
            "dynamic_tool",
            "file_change",
            "command_execution",
            "assistant_message",
          ],
        );
        assert.equal(
          childItems[1]?.type === "reasoning" ? childItems[1].text : null,
          "Checking README.md and applying the fix.",
        );
        assert.deepEqual(
          childItems[2]?.type === "dynamic_tool"
            ? [childItems[2].toolName, childItems[2].output]
            : null,
          ["Read", "1: old line"],
        );
        assert.equal(
          childItems[3]?.type === "file_change" ? childItems[3].fileName : null,
          "/project/README.md",
        );
        assert.include(
          childItems[3]?.type === "file_change" ? (childItems[3].diffStr ?? "") : "",
          "-old",
        );
        assert.include(
          childItems[3]?.type === "file_change" ? (childItems[3].diffStr ?? "") : "",
          "+new",
        );
        assert.deepEqual(
          childItems[4]?.type === "command_execution"
            ? [childItems[4].input, childItems[4].output, childItems[4].status]
            : null,
          ["pnpm test", "All tests passed.", "completed"],
        );
        assert.equal(
          childItems[5]?.type === "assistant_message" ? childItems[5].text : null,
          "Updated README.md and verified all tests pass.",
        );

        const lastSub = agy.harness.subagents().at(-1);
        assert.equal(lastSub?.status, "idle");
        assert.equal(lastSub?.result, "Updated README.md and verified all tests pass.");
        assert.equal(lastSub?.model, "gemini-4-neon-high");
        assert.deepEqual(lastSub?.modelSelection, {
          instanceId: ProviderInstanceId.make("antigravity-test"),
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
        });
        assert.isTrue(
          agy.harness
            .eventsOf("subagent.updated")
            .some(
              (e) => e.subagent.status === "running" && e.subagent.model === "gemini-4-neon-high",
            ),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "captures a subagent's closing assistant reply written shortly after send_message marks it Idle",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-ag-sub-trail-");
        yield* profile.seedSubagent("child-1", {
          role: "Rich Format Tester",
          content: "Format a markdown summary",
        });
        const preReplySteps = [
          tStep(0, "SYSTEM_MESSAGE", "Format a markdown summary"),
          tStep(1, "PLANNER_RESPONSE", undefined, {
            tool_calls: [{ name: "send_message", args: { Message: '"Done!"' } }],
          }),
          tStep(2, "GENERIC", "Message sent."),
        ];
        yield* profile.writeTranscript("child-1", preReplySteps);
        yield* profile.writeJson(SESSION_ID, "messages", "report.json", { sender: "child-1" });

        const agy = yield* openRunningCommand(
          {},
          { profileDirectory: profile.dir, detachedChild: true },
        );
        const runKeepsIngesting = agy.harness.session.hasPendingBackgroundWorkForThread!(
          agy.thread.currentProviderThread(),
        );
        yield* agy.thread.startTurn("format");
        yield* agy.awaitPromptSettled();
        const childThreadId = agy.harness.eventsOf("app_thread.created")[0]?.appThread.id;
        assert.isDefined(childThreadId);
        assert.equal(agy.harness.subagents().at(-1)?.status, "idle");
        assert.isTrue(yield* runKeepsIngesting);

        yield* profile.writeTranscript("child-1", [
          ...preReplySteps,
          tStep(
            3,
            "PLANNER_RESPONSE",
            "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
          ),
        ]);
        yield* TestClock.adjust("2 seconds");
        const assistant = yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.threadId === childThreadId && e.turnItem.type === "assistant_message",
        );
        assert.equal(
          assistant.turnItem.type === "assistant_message" ? assistant.turnItem.text : null,
          "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
        );
        yield* TestClock.adjust("5 seconds");
        assert.isFalse(yield* runKeepsIngesting);
      }).pipe(Effect.provide(layerSession)),
  );

  const swarmAddTool = (
    id: string,
    name: string,
    brief: string,
    status: "in_progress" | "completed" = "completed",
    conversationId?: string,
  ) =>
    u.tc(
      id,
      "Run swarm",
      "other",
      status,
      { action: "add", name, brief },
      conversationId ? { conversation_id: conversationId, name } : undefined,
    );

  const openSwarmAuthor = Effect.fn("openSwarmAuthor")(function* (
    prefix: string,
    brief: string,
    wakeMode: "working" | "mentions",
  ) {
    const profile = yield* makeAgyProfile(prefix);
    const roundOneSteps = [
      tStep(0, "SYSTEM_MESSAGE", brief),
      tStep(1, "PLANNER_RESPONSE", "Round 1 completed."),
    ];
    yield* profile.seedSwarmWorker("worker-1", brief, wakeMode, roundOneSteps);
    const agy = yield* openRunningCommand(
      {},
      {
        profileDirectory: profile.dir,
        initialToolCalls: [
          swarmAddTool("call_swarm_author", "author", brief, "completed", "worker-1"),
        ],
      },
    );
    const authorFinal = () =>
      agy.harness.subagents().find((s) => s.nativeTaskRef?.nativeId === "call_swarm_author");
    return { profile, roundOneSteps, agy, authorFinal };
  });

  it.effect(
    "reactivates a parked swarm worker in a later turn, streams new transcript items without duplication, and settles back to idle",
    () =>
      Effect.gen(function* () {
        const { profile, roundOneSteps, agy, authorFinal } = yield* openSwarmAuthor(
          "t3-ag-swarm-re-",
          "Fix bug 1",
          "working",
        );
        const turn1 = yield* agy.thread.startTurn("round 1");
        yield* agy.awaitPromptSettled();
        const childThreadId = agy.harness.eventsOf("app_thread.created")[0]?.appThread.id;
        assert.isDefined(childThreadId);

        yield* profile.writeJson(SESSION_ID, "messages", "board-1.json", {
          sender: "worker-1",
          content: "[swarm] new board message #1",
        });
        yield* profile.writeMembers("worker-1", "mentions");
        yield* agy.send(u.msg("Round 1 summary."));
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        yield* turn1.awaitTerminal();
        assert.equal(agy.harness.subagents().at(-1)?.status, "idle");
        const idleStartedAt = agy.harness.subagents().at(-1)?.startedAt;

        const afterTurn1 = agy.harness.events().length;
        const turn2 = yield* agy.thread.startTurn("round 2");
        // regression: #66830 a parked worker's row belongs to the ended run and has no follower.
        yield* profile.writeMembers("worker-1", "mentions", "author", "gemini-test-switched");
        yield* agy.send(
          u.tc("call_swarm_model", "Run swarm", "other", "completed", {
            action: "model",
            name: "author",
            model: "gemini-test-switched",
          }),
        );
        const switched = yield* agy.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.model === "gemini-test-switched",
        );
        assert.deepInclude(switched.subagent, { status: "idle", parked: true });
        assert.isTrue(switched.sessionScoped);
        yield* profile.writeTranscript("worker-1", [
          ...roundOneSteps,
          tStep(
            2,
            "SYSTEM_MESSAGE",
            "<SYSTEM_MESSAGE>\n[Message] sender=mock-session-1 content=@author please run round 2\n</SYSTEM_MESSAGE>",
          ),
          tStep(3, "PLANNER_RESPONSE", "Round 2 verified."),
        ]);
        yield* profile.writeMembers("worker-1", "working");
        yield* agy.send(
          u.tc("call_post_round2", "Run post_message", "other", "completed", {
            text: "@author please run round 2",
          }),
        );
        yield* agy.send(u.msg("Waiting on @author for round 2."));
        yield* agy.harness.awaitEventOf("message.updated", (e) =>
          e.message.text.includes("Waiting on @author for round 2."),
        );
        const reactivated = agy.harness.eventsOf("subagent.updated").at(-1)?.subagent;
        assert.deepEqual([reactivated?.status, reactivated?.runId], ["running", turn2.runId]);
        assert.notDeepEqual(reactivated?.startedAt, idleStartedAt);

        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.threadId === childThreadId &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Round 2 verified.",
        );
        assert.isEmpty(
          agy.harness
            .events()
            .slice(afterTurn1)
            .filter(
              (e) =>
                e.type === "turn_item.updated" &&
                e.turnItem.threadId === childThreadId &&
                e.turnItem.type === "assistant_message" &&
                e.turnItem.text === "Round 1 completed.",
            ),
        );

        // In-flight sibling `swarm add` survives mid-turn coordination without idling.
        yield* agy.send(
          swarmAddTool("call_swarm_helper", "helper", "Assist round 2", "in_progress"),
        );
        yield* agy.send(
          u.tc("call_post_midturn", "Run post_message", "other", "completed", {
            text: "Status update while @helper spawns",
          }),
        );
        yield* agy.send(
          u.tcu("call_swarm_helper", "completed", {
            rawOutput: { conversation_id: "worker-2", name: "helper" },
          }),
        );
        yield* agy.send(u.msg("Helper spawned."));
        yield* agy.harness.awaitEventOf("message.updated", (e) =>
          e.message.text.includes("Helper spawned."),
        );
        const helperUpdates = agy.harness
          .eventsOf("subagent.updated")
          .filter((e) => e.subagent.nativeTaskRef?.nativeId === "call_swarm_helper")
          .map((e) => e.subagent);
        assert.isAbove(helperUpdates.length, 0);
        assert.isFalse(helperUpdates.some((s) => s.status === "idle"));
        assert.isString(helperUpdates.at(-1)?.providerThreadId);

        yield* profile.writeMembers("worker-1", "mentions");
        yield* agy.send(u.msg("Round 2 summary."));
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* TestClock.adjust("3 seconds");
        yield* turn2.awaitTerminal();
        assert.deepEqual(
          [authorFinal()?.status, authorFinal()?.result],
          ["idle", "Round 2 verified."],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "adopts a parked worker, retries a cancelled wake and clears Waiting on a quiet kill",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile();
        const first = [tStep(0, "SYSTEM_MESSAGE", "Write"), tStep(1, "PLANNER_RESPONSE", "First.")];
        yield* profile.seedSwarmWorker("worker-1", "Write", "mentions", first);
        // This session never saw the launch. Its post finishes before the worker wakes.
        const agy = yield* openRunningCommand(
          {},
          {
            profileDirectory: profile.dir,
            initialToolCalls: [
              u.tc("call_post", "Run post_message", "other", "completed", {
                text: "@author continue",
              }),
            ],
          },
        );
        const turn = yield* agy.thread.startTurn("post");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        const parked = agy.harness.subagents().at(-1);
        assert.deepInclude(parked, { status: "idle", parked: true });
        assert.isString(parked?.childThreadId);
        assert.isFalse(yield* agy.harness.session.hasPendingBackgroundWork!);

        const second = [...first, tStep(2, "PLANNER_RESPONSE", "Second.")];
        yield* profile.writeTranscript("worker-1", second);
        yield* profile.writeMembers("worker-1", "working");
        yield* agy.pollParkedSubagents;
        yield* Queue.take(agy.offered);
        assert.lengthOf(agy.offers, 1);
        assert.isTrue(Option.isSome(yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* agy.offers[0]!.onRunEndedWithoutStarting!();
        yield* agy.pollParkedSubagents;
        yield* Queue.take(agy.offered);
        assert.lengthOf(agy.offers, 2);
        assert.isTrue(Option.isSome(yield* agy.offers[1]!.dispatchIfCurrent!(Effect.void)));
        const wake = yield* agy.thread.startTurn("wake", agy.continuation);
        const revived = yield* agy.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.runId === wake.runId && e.subagent.status === "running",
        );
        assert.equal(revived.subagent.childThreadId, parked?.childThreadId);
        assert.notProperty(revived.subagent, "parked");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.threadId === parked?.childThreadId &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Second.",
        );
        yield* Queue.clear(agy.scheduledFinalizes);
        yield* agy.transcriptFollowerAsleep;
        yield* profile.writeMembers("worker-1", "mentions");
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");
        assert.deepInclude(agy.harness.subagents().at(-1), { status: "idle", parked: true });
        const replies = agy.harness
          .eventsOf("turn_item.updated")
          .filter((e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Second.");
        assert.deepEqual(
          [...new Set(replies.map((e) => e.turnItem.threadId))],
          [parked?.childThreadId],
        );
        assert.equal(new Set(replies.map((e) => e.turnItem.id)).size, 1);

        // The worker can reply and park again before its queued continuation starts.
        yield* profile.writeMembers("worker-1", "working");
        yield* agy.pollParkedSubagents;
        yield* Queue.take(agy.offered);
        assert.isTrue(Option.isSome(yield* agy.offers[2]!.dispatchIfCurrent!(Effect.void)));
        yield* profile.writeTranscript("worker-1", [
          ...second,
          tStep(3, "PLANNER_RESPONSE", "Third."),
        ]);
        yield* profile.writeMembers("worker-1", "mentions");
        // If the offer is cancelled now, the parked worker still needs a turn for its reply.
        yield* agy.offers[2]!.onRunEndedWithoutStarting!();
        yield* agy.pollParkedSubagents;
        yield* Queue.take(agy.offered);
        assert.isTrue(Option.isSome(yield* agy.offers[3]!.dispatchIfCurrent!(Effect.void)));
        const quick = yield* agy.thread.startTurn("quick", agy.continuation);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* quick.awaitTerminal()).status, "completed");
        const third = agy.harness
          .eventsOf("turn_item.updated")
          .filter((e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Third.");
        assert.deepEqual(
          third.map((e) => e.turnItem.threadId),
          [parked?.childThreadId],
        );

        assert.equal(agy.harness.subagents().at(-1)?.result, "Third.");
        yield* profile.writeJson(SESSION_ID, "swarm", "members.json", {
          members: { author: { conversation_id: "worker-1", role: "worker", killed: true } },
        });
        yield* agy.pollParkedSubagents;
        const killed = yield* agy.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.sessionScoped === true && e.subagent.status === "idle" && !e.subagent.parked,
        );
        assert.equal(killed.subagent.childThreadId, parked?.childThreadId);
        assert.lengthOf(agy.offers, 4);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("shares one launch lookup across running children adopted together, then polls", () =>
    Effect.gen(function* () {
      const children = ["call_a", "call_b"];
      const reads = yield* Queue.unbounded<string>();
      let batches = 0;
      const reader =
        (source: string): NonNullable<AcpAdapterFlavor["readSubagentTranscript"]> =>
        ({ nativeTaskId }) =>
          Queue.offer(reads, `${source}:${nativeTaskId}`).pipe(Effect.as({ entries: [] }));
      const agy = yield* openAgyHarness({
        flavorOverrides: {
          outlivingSubagentsAtWork: () =>
            Effect.succeed(
              children.map((id) => ({
                nativeTaskId: id,
                childSessionId: `session-${id}`,
                title: id,
                prompt: "Work",
                parked: false,
              })),
            ),
          subagentsOutlivingPrompt: () =>
            Effect.succeed({ atWork: children, parked: [], ended: [] }),
          readSubagentTranscript: reader("single"),
          makeSubagentTranscriptBatch: () => {
            const batch = `batch-${++batches}`;
            return (input) => reader(batch)(input);
          },
        },
      });
      yield* agy.thread.startTurn("work");
      const first = yield* Queue.takeN(reads, 2);
      const batch = first[0]!.split(":")[0];
      assert.match(batch!, /^batch-/);
      assert.sameMembers(
        first,
        children.map((id) => `${batch}:${id}`),
      );
      yield* TestClock.adjust("5 seconds");
      assert.sameMembers(
        yield* Queue.takeN(reads, 2),
        children.map((id) => `single:${id}`),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases a post-settle held turn when a reactivated swarm worker parks without another root update",
    () =>
      Effect.gen(function* () {
        const { profile, roundOneSteps, agy, authorFinal } = yield* openSwarmAuthor(
          "t3-ag-swarm-park-",
          "Initial task",
          "mentions",
        );
        const turn1 = yield* agy.thread.startTurn("round 1");
        yield* TestClock.adjust("3 seconds");
        yield* turn1.awaitTerminal();
        yield* Queue.clear(agy.scheduledFinalizes);
        yield* Queue.clear(agy.promptSettledWithBackgroundWork);

        const turn2 = yield* agy.thread.startTurn("round 2");
        yield* profile.writeTranscript("worker-1", [
          ...roundOneSteps,
          tStep(2, "PLANNER_RESPONSE", "Round 2 done after prompt settlement."),
        ]);
        yield* agy.send(
          u.tc("call_post_round2", "Run post_message", "other", "completed", {
            text: "@author continue after settle",
          }),
        );
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "call_post_round2",
        );
        yield* profile.writeMembers("worker-1", "working");
        yield* TestClock.adjust("3 seconds");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Round 2 done after prompt settlement.",
        );
        yield* agy.send(u.msg("Waiting on @author after settle."));
        yield* agy.harness.awaitEventOf("message.updated", (e) =>
          e.message.text.includes("Waiting on @author after settle."),
        );
        yield* agy.send(AGY_USAGE);
        yield* agy.releaseSteer;
        yield* Queue.take(agy.promptSettledWithBackgroundWork);

        yield* profile.writeMembers("worker-1", "mentions");
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(agy.scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.deepEqual(
          [authorFinal()?.status, authorFinal()?.result],
          ["idle", "Round 2 done after prompt settlement."],
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { ending: "Stop", cancels: 1, status: "interrupted" },
    { ending: "a new message", cancels: 0, status: "interrupted" },
    { ending: "the agent exiting", cancels: 0, status: "failed" },
  ] as const)(
    "ends a run held open by a running command on $ending",
    ({ ending, cancels, status }) =>
      Effect.gen(function* () {
        const agy = yield* openRunningCommand({ WaitMsBeforeAsync: 10000 });
        const turn = yield* agy.thread.startTurn("chart");
        yield* agy.awaitPromptSettled();
        if (ending === "the agent exiting")
          yield* agy.controller().terminate(acpTransportError("agent exited"));
        else yield* turn.interrupt(ending === "Stop" ? { requestRuntimeRestart: true } : {});
        assert.equal((yield* turn.awaitTerminal()).status, status);
        assert.equal(agy.controller().cancels(), cancels);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter executed model", () => {
  it.effect("records the model agy's transcript reports on the completed provider turn", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-model-");
      yield* profile.writeTranscript(SESSION_ID, [
        tStep(0, "USER_INPUT", undefined, { source: "USER_EXPLICIT" }),
        tStep(1, "PLANNER_RESPONSE", "T3 READY", { source: "MODEL", model: "gemini-test-high" }),
      ]);
      const agy = yield* openRunningCommand(
        {},
        { profileDirectory: profile.dir, initialToolCalls: [] },
      );
      assert.equal((yield* agy.thread.turn("hello")).terminal.status, "completed");
      assert.equal(
        agy.harness
          .eventsOf("provider_turn.updated")
          .findLast((e) => e.providerTurn.status === "completed")?.providerTurn.model,
        "gemini-test-high",
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

it.effect("runs at the catalog's default thinking level when the thread picked none", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("antigravity-thinking-test");
    const modelSelection = { instanceId, model: "gemini-test-low" };
    const agy = yield* openAgyHarness({
      instanceId,
      modelSelection,
      models: Effect.succeed([
        {
          slug: "gemini-test-low",
          name: "Gemini Test Low",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                currentValue: "medium",
                options: [
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ]),
      runtime: {
        configOptions: [
          ...agyConfigOptions(),
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    yield* agy.thread.turn("use the default");
    yield* agy.thread.turn("use high", {
      modelSelection: { ...modelSelection, options: [{ id: "thought_level", value: "high" }] },
    });
    yield* agy.thread.turn("return to the default", { modelSelection });
    assert.deepEqual(
      agy
        .controller()
        .configWrites()
        .filter(({ configId }) => configId === "thought_level")
        .map(({ value }) => value),
      ["medium", "high", "medium"],
    );
  }).pipe(Effect.provide(layerSession)),
);

describe("AntigravityAdapter runtime mode ceiling", () => {
  const modesSetFor = Effect.fn("modesSetFor")(function* (
    pickedMode: string,
    modes: Pick<ProviderAdapter.ProviderAdapterRuntimePolicy, "runtimeMode" | "maxRuntimeMode">,
  ) {
    const instanceId = ProviderInstanceId.make("antigravity-ceiling-test");
    const agy = yield* openAgyHarness({
      instanceId,
      modelSelection: {
        instanceId,
        model: "gemini-test-low",
        options: [{ id: "_t3/session-mode", value: pickedMode }],
      },
      runtimePolicy: modes,
      runtime: { onSetMode: () => Effect.succeed({}) },
    });
    return agy.controller().modeWrites();
  });

  it.effect("does not apply a picked session mode above the thread's runtime mode", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* modesSetFor("yolo", { runtimeMode: "approval-required" }), [
        "default",
      ]);
      assert.deepEqual(
        yield* modesSetFor("auto_edit", {
          runtimeMode: "approval-required",
          maxRuntimeMode: "auto-accept-edits",
        }),
        ["default"],
      );
      assert.deepEqual(yield* modesSetFor("default", { runtimeMode: "auto-accept-edits" }), [
        "auto_edit",
        "default",
      ]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("leaving Plan keeps the permission mode the thread has now", () =>
    Effect.gen(function* () {
      const agy = yield* openAgyHarness({ runtimeMode: "full-access", interactionMode: "plan" });
      yield* agy.thread.turn("proceed", {
        runtimePolicy: { runtimeMode: "approval-required", interactionMode: "default" },
      });
      assert.deepEqual(agy.controller().modeWrites().at(-1), "default");
    }).pipe(Effect.provide(layerSession)),
  );
});

// regression: #39917 a runtime replacing a dead agent must resume rather than dropping the model list
describe("AntigravityAdapter runtime restart", () => {
  const threadAfterExit = Effect.fn("threadAfterExit")(function* (omits: "load" | "first-resume") {
    const activations: Array<"load" | "resume"> = [];
    let resumeCalls = 0;
    let configOmitted = false;
    const unknownModelErr = () =>
      Effect.fail(
        acpRequestError({ code: -32602, message: "Unknown session config option: model" }),
      );
    const agy = yield* openAgyHarness({
      runtime: () => ({
        onLoadSession: (id) => {
          activations.push("load");
          configOmitted = omits === "load";
          return Effect.succeed(agyStartResult(id, { omitConfig: configOmitted }));
        },
        onResumeSession: (id) => {
          activations.push("resume");
          configOmitted = omits === "first-resume" && ++resumeCalls === 1;
          return Effect.succeed(agyStartResult(id, { omitConfig: configOmitted }));
        },
        onSetConfigOption: () =>
          configOmitted ? unknownModelErr() : Effect.succeed({ configOptions: agyConfigOptions() }),
        onSetModel: () => (configOmitted ? unknownModelErr() : Effect.void),
      }),
    });
    assert.equal((yield* agy.thread.turn("turn 1")).terminal.status, "completed");
    yield* agy.controller().terminate(acpTransportError("agent exited"));
    return { agy, activations };
  });

  it.effect("resumes the session when loading it would drop the model list", () =>
    Effect.gen(function* () {
      const { agy, activations } = yield* threadAfterExit("load");
      assert.equal((yield* agy.thread.turn("turn 2")).terminal.status, "completed");
      assert.deepEqual(activations, ["resume"]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("activates the session again on the send after its model was rejected", () =>
    Effect.gen(function* () {
      const { agy, activations } = yield* threadAfterExit("first-resume");
      assert.instanceOf(
        yield* agy.thread.turn("turn 2").pipe(Effect.flip),
        ProviderAdapter.ProviderAdapterTurnStartError,
      );
      assert.equal((yield* agy.thread.turn("turn 3")).terminal.status, "completed");
      assert.deepEqual(activations, ["resume", "resume"]);
    }).pipe(Effect.provide(layerSession)),
  );
});

// regression: #58400 agy ignores the cwd sent with session/resume
describe("AntigravityAdapter workspace change", () => {
  const NATIVE_SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
  const openAfterMove = Effect.fn("openAfterMove")(function* (recordedCwd: "old" | "new") {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profile = yield* makeAgyProfile("t3-agy-move-");
    const checkout = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-checkout-" });
    const worktree = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-worktree-" });
    yield* fileSystem.writeFileString(
      path.join(profile.dir, "antigravity-acp", "conversations", `${NATIVE_SESSION_ID}.meta`),
      JSON.stringify({ cwd: recordedCwd === "old" ? checkout : worktree }),
    );
    const resumeSessionIds: Array<string | undefined> = [];
    yield* openAgyHarness({
      profileDirectory: profile.dir,
      cwd: worktree,
      initialNativeThreadId: NATIVE_SESSION_ID,
      ensureThread: false,
      runtime: (_index, input) => {
        resumeSessionIds.push(input.resumeSessionId);
        return {};
      },
    });
    return resumeSessionIds;
  });

  it.effect("starts a fresh session when the native session belongs to another checkout", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* openAfterMove("old"), [NATIVE_SESSION_ID, undefined]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("resumes the native session recorded for the same checkout", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* openAfterMove("new"), [NATIVE_SESSION_ID]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter session system prompt", () => {
  it.effect(
    "carries PR linking once per turn on 1.5.1, which does not advertise a system prompt append",
    () =>
      Effect.gen(function* () {
        const agy = yield* openAgyHarness({ agentVersion: "1.5.1" });
        yield* agy.thread.turn("open a PR");
        const sent = encodeJson(agy.controller().prompts()[0]?.prompt);
        assert.include(sent, "through the Antigravity harness, as gemini-test-low");
        assert.include(sent, "<pull_request_linking>");
        assert.isUndefined(agy.controller().attachedInput().sessionMeta?.(agyInit("1.5.1")));
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter update_steps checklist", () => {
  it.effect("shows agy's update_steps calls as the thread's task list, not tool rows", () =>
    Effect.gen(function* () {
      const agy = yield* openAgyHarness({
        runtime: {
          onPrompt: Effect.fn("updateSteps.onPrompt")(function* (_p, _o, ctrl) {
            const emitNorm = (update: EffectAcpSchema.SessionUpdate) =>
              ctrl.emitSessionUpdate(
                normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
              );
            for (const [idx, steps] of [
              [
                { title: "Create a.txt", status: "in_progress" },
                { title: "Create b.txt", status: "pending" },
              ],
              [
                { title: "Create a.txt", status: "done" },
                { title: "Create b.txt", status: "in_progress" },
              ],
            ].entries()) {
              const id = `update-steps-${idx + 1}`;
              yield* emitNorm(u.tc(id, "Run update_steps", "other", "in_progress", { steps }));
              yield* emitNorm(u.tcu(id, "completed"));
            }
            return END_TURN;
          }),
        },
      });
      yield* agy.thread.turn("create a.txt and b.txt");
      assert.deepEqual(
        agy.harness.turnItems().filter((i) => i.type === "dynamic_tool"),
        [],
      );
      assert.deepEqual(
        agy.harness
          .eventsOf("plan.updated")
          .flatMap((e) =>
            e.plan.kind === "todo_list" ? [e.plan.steps.map((s) => [s.text, s.status])] : [],
          )
          .at(-1),
        [
          ["Create a.txt", "completed"],
          ["Create b.txt", "running"],
        ],
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter mid-turn restart recovery", () => {
  // regression: #47620 silent prompt after usage_update once native log finishes recycles runtime
  it.effect(
    "completes a silent prompt after usage_update once the native log finishes and recycles the runtime",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-silent-");
        let pendingReply = true;
        const resumedSessions: Array<string> = [];
        const usageSent = yield* Deferred.make<void>();
        const pendingReplyHeld = yield* Deferred.make<void>();
        const replyVerified = yield* Deferred.make<void>();

        const agy = yield* openAgyHarness({
          profileDirectory: profile.dir,
          flavorOverrides: {
            hasPendingReply: () =>
              Effect.sync(() => pendingReply).pipe(
                Effect.tap((p) =>
                  Deferred.succeed(p ? pendingReplyHeld : replyVerified, undefined),
                ),
              ),
          },
          runtime: (index) => ({
            onResumeSession: (id) => {
              resumedSessions.push(id);
              return Effect.succeed(agyStartResult(id));
            },
            onPrompt:
              index > 0
                ? () => Effect.succeed(END_TURN)
                : Effect.fn("silentVerify.onPrompt")(function* (_p, _o, ctrl) {
                    yield* ctrl.emitSessionUpdate(u.msg("Recovered reply."));
                    yield* profile.writePlannerStep(0, { status: 3 });
                    yield* ctrl.emitSessionUpdate(AGY_USAGE);
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  }),
          }),
        });
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* Deferred.await(usageSent);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(pendingReplyHeld);
        assert.isTrue(Exit.isFailure(yield* agy.thread.startTurn("blocked").pipe(Effect.exit)));

        pendingReply = false;
        yield* agy.controller().emitSessionUpdate(u.msg(" Done."));
        yield* profile.writePlannerStep(1, { status: 3 });
        yield* agy.controller().emitSessionUpdate(AGY_USAGE);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(replyVerified);

        const turn2 = yield* agy.thread.turn("turn 2");
        const firstTerminal = yield* turn1.awaitTerminal();
        assert.equal(firstTerminal.status, "completed");
        assert.isNull(firstTerminal.failure);
        assert.equal(turn2.terminal.status, "completed");
        assert.equal(agy.spawnCount(), 2);
        assert.deepEqual(resumedSessions, [SESSION_ID]);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #53466 detach running non-daemon command after reply end so queued turns run and wake
  it.effect(
    "detaches a running background command after reply end so queued turns run and its completion wakes",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-detach-");
        const turn2UsageSent = yield* Deferred.make<void>();
        const turn3UsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ attempt, send }) =>
              Effect.gen(function* () {
                if (attempt === 2) {
                  yield* send(u.msg("Next message answered."));
                  yield* profile.writePlannerStep(2, {
                    status: 3,
                    usage: { uncachedInput: 30, cachedRead: 300, output: 15, reasoning: 5 },
                  });
                  yield* send(AGY_USAGE);
                  yield* Deferred.succeed(turn3UsageSent, undefined);
                  return END_TURN;
                }
                yield* send(u.msg("Queued check-in answered."));
                yield* profile.writePlannerStep(1, {
                  status: 3,
                  usage: { uncachedInput: 20, cachedRead: 200, output: 10, reasoning: 4 },
                });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(turn2UsageSent, undefined);
                return undefined;
              }),
          },
        );
        assert.isTrue(agy.harness.session.backgroundTasksEndWithProcess);
        const pendingTask = [
          {
            taskId: agy.command.toolCallId,
            kind: "command" as const,
            description: agy.command.title,
            awaited: true as const,
          },
        ];

        const completedUsageOf = (turn: {
          readonly providerTurnId: Effect.Effect<string | undefined>;
        }) =>
          turn.providerTurnId.pipe(
            Effect.map((id) =>
              id === undefined
                ? null
                : (agy.harness
                    .eventsOf("provider_turn.updated")
                    .find((e) => e.providerTurn.id === id && e.providerTurn.status === "completed")
                    ?.providerTurn.turnTokenUsage ?? null),
            ),
          );

        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        const origCmd = agy.harness
          .turnItems(turn1)
          .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId);
        assert.isDefined(origCmd);
        yield* profile.writePlannerStep(0, {
          status: 3,
          usage: { uncachedInput: 10, cachedRead: 100, output: 8, reasoning: 3 },
        });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("5 seconds");
        yield* agy.send({
          sessionUpdate: "tool_call_update",
          ...agy.command,
          status: "in_progress",
          rawOutput: { output: "step 10/100" },
        });
        yield* TestClock.adjust("6 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.deepEqual(yield* completedUsageOf(turn1), {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 110,
          cachedInputTokens: 100,
          cacheCreationTokens: 0,
          outputTokens: 8,
          reasoningTokens: 3,
        });
        assert.equal(agy.controller().cancels(), 0);
        assert.isTrue(yield* Deferred.isDone(agy.prompts[0]!.released!));
        assert.equal(
          agy.harness.turnItems(turn1).find((i) => i.id === origCmd!.id)?.status,
          "running",
        );
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          pendingTask,
        );
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);

        const turn2 = yield* agy.thread.startTurn("turn 2");
        yield* Deferred.await(turn2UsageSent);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* turn2.awaitTerminal()).status, "completed");
        assert.deepEqual(yield* completedUsageOf(turn2), {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 220,
          cachedInputTokens: 200,
          cacheCreationTokens: 0,
          outputTokens: 10,
          reasoningTokens: 4,
        });
        assert.equal(agy.controller().cancels(), 0);
        assert.lengthOf(agy.prompts, 2);
        assert.isTrue(yield* Deferred.isDone(agy.prompts[1]!.released!));
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          pendingTask,
        );

        // regression: #57798 the next message must not wait for turn 2's still open RPC
        const turn3 = yield* agy.thread.startTurn("turn 3");
        yield* Deferred.await(turn3UsageSent);
        assert.lengthOf(agy.prompts, 3);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* turn3.awaitTerminal()).status, "completed");

        yield* agy.send(u.cmdDone(agy.command));
        const completedCmd = yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        assert.equal(completedCmd.turnItem.id, origCmd!.id);
        assert.lengthOf(agy.offers, 1);
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const wake = yield* agy.thread.startTurn("wake", agy.continuation);
        yield* TestClock.adjust("8 seconds");
        yield* agy.send(u.msg("Background fetch succeeded."));
        yield* profile.writePlannerStep(3, {
          status: 3,
          usage: { uncachedInput: 40, cachedRead: 400, output: 12, reasoning: 6 },
        });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");
        assert.deepEqual(yield* completedUsageOf(wake), {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 440,
          cachedInputTokens: 400,
          cacheCreationTokens: 0,
          outputTokens: 12,
          reasoningTokens: 6,
        });
        assert.include(agy.harness.assistantText(wake), "Background fetch succeeded.");
        assert.deepEqual(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks,
          [],
        );
        assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);
        yield* agy.releaseSteer;
        yield* Queue.take(agy.promptCallbacks);
        yield* Queue.take(agy.promptCallbacks);
        assert.isFalse(yield* agy.harness.session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #69323 agy leaves /compact unanswered while a background command runs
  it.effect("completes a finished /compact and keeps the background command running", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-compact-");
      const retiredOutcomes = yield* Queue.unbounded<unknown>();
      const compacted = yield* Deferred.make<void>();
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 500 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.6.6",
          holdsFirstPrompt: true,
          skipInitialUsage: true,
          watchPromptOutcome: (sessionId, turnStart) =>
            watchAntigravityPromptOutcome(profile.dir, sessionId, turnStart).pipe(
              Effect.map(
                (check): Effect.Success<ReturnType<typeof watchAntigravityPromptOutcome>> =>
                  (result, options) =>
                    check(result, options).pipe(
                      Effect.tap((outcome) =>
                        options?.retired === true
                          ? Queue.offer(retiredOutcomes, outcome)
                          : Effect.void,
                      ),
                    ),
              ),
            ),
          onFollowUpPrompt: Effect.fn("compact.onFollowUpPrompt")(function* ({ send }) {
            yield* profile.writeCompactionSteps(1);
            yield* send(AGY_USAGE);
            yield* Deferred.succeed(compacted, undefined);
            return undefined;
          }),
        },
      );
      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      yield* profile.writePlannerStep(0, { status: 3 });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("10 seconds");
      assert.equal(yield* Queue.take(retiredOutcomes), "completed");
      assert.equal((yield* turn1.awaitTerminal()).status, "completed");

      yield* agy
        .controller()
        .emitAvailableCommands([{ name: "compact", description: "Compact the conversation" }]);
      const compact = yield* agy.thread.startTurn("/compact");
      yield* Deferred.await(compacted);
      yield* TestClock.adjust("10 seconds");
      assert.equal(
        yield* Queue.take(retiredOutcomes),
        "completed",
        "the session log records the finished compaction",
      );
      assert.equal((yield* compact.awaitTerminal()).status, "completed");
      assert.equal(agy.controller().cancels(), 0);
      assert.equal(agy.spawnCount(), 1);
      assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #67079 the detached prompt belongs to the session the rewind dropped
  it.effect("opens a fresh session after a rewind while a detached command still runs", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-detach-rewind-");
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.29",
          holdsFirstPrompt: true,
          skipInitialUsage: true,
        },
      );
      const turn = yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      yield* profile.writePlannerStep(0, { status: 3 });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);

      yield* agy.harness.session.rollbackThread({
        providerThread: agy.thread.currentProviderThread(),
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-agy-detach-rewind"),
          appRunOrdinal: 0,
        },
      });
      const fresh = yield* agy.harness.ensureThread({ threadId: agy.threadId });

      assert.equal(agy.spawnCount(), 1);
      assert.equal(agy.controller().cancels(), 0);
      // The command's open prompt still keeps the process from being released.
      assert.isTrue(yield* agy.harness.session.hasPendingBackgroundWork!);

      // The dropped session's prompt returns while the edited message is being answered.
      const edited = yield* fresh.startTurn("turn 1, edited", { runOrdinal: 2 });
      yield* agy.releaseSteer;
      assert.equal((yield* edited.awaitTerminal()).status, "completed");
      assert.equal(agy.prompts.length, 2);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #55866 the wake turn must not keep advertising the command that woke it
  it.effect(
    "drops a finished detached command from pendingBackgroundTasks when its wake turn starts",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-wake-roster-");
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
          },
        );
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.lengthOf(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks ?? [],
          1,
        );

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const updatesBeforeWake = new Set(agy.harness.eventsOf("provider_thread.updated"));
        yield* agy.thread.startTurn("wake", agy.continuation);
        const wakeUpdate = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.status === "active" && !updatesBeforeWake.has(e),
        );
        assert.deepEqual(wakeUpdate.providerThread.pendingBackgroundTasks ?? [], []);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "drops a finished detached command from pendingBackgroundTasks when its wake ends without starting",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-abandoned-wake-roster-");
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
          },
        );
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        assert.lengthOf(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks ?? [],
          1,
        );

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        assert.lengthOf(agy.offers, 1);
        // While the wake is still pending, the roster keeps holding the thread until it runs.
        assert.lengthOf(
          agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks ?? [],
          1,
        );

        // The queued continuation ends before starting, so no wake turn will clear the roster.
        const updatesBeforeAbandon = new Set(agy.harness.eventsOf("provider_thread.updated"));
        yield* agy.offers[0]!.onRunEndedWithoutStarting!();
        const abandonedUpdate = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => !updatesBeforeAbandon.has(e),
        );
        assert.equal(abandonedUpdate.providerThread.status, "idle");
        assert.deepEqual(abandonedUpdate.providerThread.pendingBackgroundTasks ?? [], []);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #68420 the Waiting strip kept a finished command until the later turn ended
  it.effect(
    "drops a detached command from pendingBackgroundTasks when it ends in a later turn",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-later-turn-end-");
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ send }) => send(u.msg("On it.")).pipe(Effect.as(undefined)),
          },
        );
        const awaitReply = (text: string) =>
          agy.harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type === "assistant_message" && e.turnItem.text.includes(text),
          );
        const pendingTaskIds = () =>
          (
            agy.harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
              .pendingBackgroundTasks ?? []
          ).map((task) => task.taskId);
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* awaitReply("render once the fetch finishes");
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        yield* agy.thread.startTurn("turn 2");
        yield* awaitReply("On it.");
        assert.deepEqual(pendingTaskIds(), [agy.command.toolCallId]);

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        yield* agy.send(u.tc("call_later", "Run view_file", "read", "completed", {}));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "call_later",
        );
        assert.deepEqual(pendingTaskIds(), []);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #56585 a detached command blocked on stdin must not hold a finished thread forever
  it.effect("stops awaiting a detached command that never reports again", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-silent-");
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.29",
          holdsFirstPrompt: true,
          skipInitialUsage: true,
        },
      );
      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      yield* profile.writePlannerStep(0, { status: 3 });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn1.awaitTerminal()).status, "completed");
      const settledUpdates = new Set(agy.harness.eventsOf("provider_thread.updated"));
      assert.lengthOf([...settledUpdates].at(-1)?.providerThread.pendingBackgroundTasks ?? [], 1);

      yield* TestClock.adjust("3 hours");
      yield* Effect.yieldNow;
      const released = agy.harness
        .eventsOf("provider_thread.updated")
        .find(
          (event) =>
            !settledUpdates.has(event) &&
            (event.providerThread.pendingBackgroundTasks ?? []).length === 0,
        );
      assert.isDefined(released, "the thread still awaits a command silent for 3 hours");
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #68248 a later turn could not wait on a command an earlier turn left running
  it.effect("waits on a running command from an earlier turn by its native task ID", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-later-wait-");
      const endFollowUp = yield* Deferred.make<void>();
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.29",
          holdsFirstPrompt: true,
          skipInitialUsage: true,
          onFollowUpPrompt: ({ send }) =>
            send(u.msg("Waiting on it now.")).pipe(
              Effect.andThen(Deferred.await(endFollowUp)),
              Effect.andThen(send(AGY_USAGE)),
              Effect.as(END_TURN),
            ),
        },
      );
      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      yield* profile.writePlannerStep(0, { status: 3 });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn1.awaitTerminal()).status, "completed");
      yield* TestClock.adjust("3 hours");
      yield* profile.writeCommandStep(1, "call_finished");
      yield* profile.writeCommandStep(2, agy.command.toolCallId);

      const turn2 = yield* agy.thread.startTurn("wait for the command");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Waiting on it now.",
      );
      const taskIds = [`${SESSION_ID}/task-2`];
      assert.deepEqual(
        (yield* agy.harness.session.awaitBackgroundTasks!({
          providerThread: agy.thread.currentProviderThread(),
          taskIds: [`${SESSION_ID}/task-1`, ...taskIds],
          awaited: true,
        })).matched,
        taskIds,
      );
      yield* Deferred.succeed(endFollowUp, undefined);
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn2.awaitTerminal()).status, "completed");
      const pending = agy.harness.eventsOf("provider_thread.updated").at(-1)
        ?.providerThread.pendingBackgroundTasks;
      assert.deepEqual(
        pending?.map(({ taskId, awaited }) => ({ taskId, awaited })),
        [{ taskId: agy.command.toolCallId, awaited: true }],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { last: "waits again on", awaited: true },
    { last: "releases", awaited: false },
  ])("from a later turn, $last only the released command it names", ({ awaited }) =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-later-stale-");
      const endFollowUp = yield* Deferred.make<void>();
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.29",
          holdsFirstPrompt: true,
          skipInitialUsage: true,
          onFollowUpPrompt: ({ send }) =>
            send(u.msg("On it.")).pipe(
              Effect.andThen(Deferred.await(endFollowUp)),
              Effect.andThen(send(AGY_USAGE)),
              Effect.as(END_TURN),
            ),
        },
      );
      const wait = (taskId: string, awaited: boolean) =>
        agy.harness.session.awaitBackgroundTasks!({
          providerThread: agy.thread.currentProviderThread(),
          taskIds: [taskId],
          awaited,
        }).pipe(Effect.map(({ matched }) => matched));
      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      assert.deepEqual(yield* wait("task-2", false), ["task-2"]);
      yield* profile.writePlannerStep(0, { status: 3 });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn1.awaitTerminal()).status, "completed");

      yield* profile.writeCommandStep(1, "call_finished");
      yield* profile.writeCommandStep(2, agy.command.toolCallId);

      const turn2 = yield* agy.thread.startTurn("turn 2");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "On it.",
      );
      assert.deepEqual(yield* wait("task-1", true), []);
      assert.deepEqual(yield* wait("task-2", true), ["task-2"]);
      assert.deepEqual(yield* wait("task-1", false), []);
      if (!awaited) assert.deepEqual(yield* wait("task-2", false), ["task-2"]);
      yield* Deferred.succeed(endFollowUp, undefined);
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn2.awaitTerminal()).status, "completed");
      const pending = agy.harness.eventsOf("provider_thread.updated").at(-1)
        ?.providerThread.pendingBackgroundTasks;
      assert.deepEqual(
        (pending ?? []).map((task) => task.taskId),
        awaited ? [agy.command.toolCallId] : [],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { command: "an awaited", awaited: true },
    { command: "a released", awaited: false },
  ])("keeps $command running command when a provider error fails the turn", ({ awaited }) =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-error-command-");
      const failPrompt = yield* Deferred.make<void>();
      const providerError = profile.appendStep(
        17,
        3,
        "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
      );
      let followUps = 0;
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 500 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.6.1",
          beforeFirstPromptEnds: Deferred.await(failPrompt).pipe(Effect.andThen(providerError)),
          onFollowUpPrompt: ({ send }) => {
            followUps += 1;
            if (followUps === 1) return providerError.pipe(Effect.as(END_TURN));
            if (followUps === 2) {
              return Effect.gen(function* () {
                yield* profile.appendStep(15, 3, "Recovered reply.");
                yield* send(u.msg("The command is still running."));
                return END_TURN;
              });
            }
            return Effect.gen(function* () {
              yield* profile.appendStep(14, 3, "continue");
              yield* profile.appendStep(15, 7, "aborted planner");
              yield* profile.appendStep(17, 7, "stream reading error: unexpected EOF");
              return END_TURN;
            });
          },
        },
      );
      const commandStatuses = () =>
        agy.harness
          .eventsOf("turn_item.updated")
          .filter((e) => e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId)
          .map((e) => e.turnItem.status);

      const lastSnapshot = () => agy.harness.eventsOf("provider_thread.updated").at(-1);

      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      if (!awaited) {
        yield* agy.harness.session.awaitBackgroundTasks!({
          providerThread: agy.thread.currentProviderThread(),
          taskIds: ["task-1"],
          awaited: false,
        });
      }
      yield* Deferred.succeed(failPrompt, undefined);
      const failed = yield* turn1.awaitTerminal();
      assert.equal(failed.status, "failed");
      assert.equal(failed.failure?.code, "INVALID_ARGUMENT");
      assert.equal(commandStatuses().at(-1), "running");
      assert.lengthOf(lastSnapshot()?.providerThread.pendingBackgroundTasks ?? [], awaited ? 1 : 0);
      assert.isTrue(lastSnapshot()?.pendingBackgroundWork, "the failed run must keep reading");

      if (!awaited) {
        yield* agy.send(u.cmdDone(agy.command));
        const cleared = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.pendingBackgroundWork !== true && e.providerThread.status === "idle",
        );
        // The run stops at this snapshot, so the command's last row must come before it.
        const all = agy.harness.events();
        const lastRow = all.findLastIndex(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId,
        );
        assert.equal(commandStatuses().at(-1), "completed");
        assert.isBelow(lastRow, all.indexOf(cleared));
        return;
      }

      const spawned = agy.spawnCount();
      // The command now belongs to an earlier turn than the one that fails.
      const turn2 = yield* agy.thread.startTurn("turn 2");
      assert.equal((yield* turn2.awaitTerminal()).status, "failed");
      const turn3 = yield* agy.thread.startTurn("turn 3");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) =>
          e.turnItem.type === "assistant_message" &&
          e.turnItem.text === "The command is still running.",
      );
      yield* TestClock.adjust("31 minutes");
      assert.equal((yield* turn3.awaitTerminal()).status, "completed");
      assert.equal(agy.spawnCount(), spawned, "a restart would end the command");

      for (const label of ["first drop", "second drop"]) {
        const turn = yield* agy.thread.startTurn(label);
        const dropped = yield* turn.awaitTerminal();
        assert.equal(dropped.failure?.code, "NETWORK_ERROR");
        assert.equal(dropped.threadDisposition, "reusable");
        assert.equal(agy.spawnCount(), spawned);
        assert.equal(commandStatuses().at(-1), "running");
      }

      yield* agy.send(u.cmdDone(agy.command));
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) =>
          e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
          e.turnItem.status === "completed",
      );
      assert.notInclude(commandStatuses(), "failed");
      yield* agy.offers.at(-1)!.onRunEndedWithoutStarting!();

      const afterCommand = yield* agy.thread.startTurn("third drop");
      assert.equal((yield* afterCommand.awaitTerminal()).threadDisposition, "broken");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps a detached scheduled wake when a dropped stream fails a later turn", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-error-schedule-");
      const wake = { toolCallId: "call_wake", kind: "other", title: "Run schedule" } as const;
      const agy = yield* openRunningCommand(
        {},
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.13",
          initialToolCalls: [{ sessionUpdate: "tool_call", ...wake, status: "in_progress" }],
          onFollowUpPrompt: ({ attempt, send }) =>
            Effect.gen(function* () {
              yield* profile.appendStep(14, 3, "continue");
              if (attempt === 1) {
                yield* profile.appendStep(15, 7, "aborted planner");
                yield* profile.appendStep(17, 7, "stream reading error: unexpected EOF");
              } else {
                yield* profile.appendStep(15, 3, "Recovered reply.");
                yield* send(u.msg("Recovered reply."));
                yield* send(AGY_USAGE);
              }
              return END_TURN;
            }),
        },
      );
      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* agy.awaitPromptSettled();
      yield* agy.harness.session.awaitBackgroundTasks!({
        providerThread: agy.thread.currentProviderThread(),
        taskIds: [wake.toolCallId],
        awaited: false,
      });
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn1.awaitTerminal()).status, "completed");
      const spawned = agy.spawnCount();

      const turn2 = yield* agy.thread.startTurn("turn 2");
      const dropped = yield* turn2.awaitTerminal();
      assert.equal(dropped.failure?.code, "NETWORK_ERROR");
      assert.equal(dropped.threadDisposition, "reusable");

      const turn3 = yield* agy.thread.startTurn("turn 3");
      yield* TestClock.adjust("11 seconds");
      assert.equal((yield* turn3.awaitTerminal()).status, "completed");
      assert.equal(agy.spawnCount(), spawned, "a restart would end the wake");

      yield* agy.send(u.tcu(wake.toolCallId, "completed"));
      yield* agy.send(u.msg("The timer fired."));
      yield* Queue.take(agy.offered);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #60043 a command started by a wake must survive a follow-up after the wake's hold expires
  it.effect(
    "keeps agy running for a wake's command after its hold expires and a follow-up ends",
    () =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-wake-hold-");
        const followUpUsageSent = yield* Deferred.make<void>();
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
            onFollowUpPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* send(u.msg("The long build is still running."));
                yield* profile.writePlannerStep(2, { status: 3 });
                yield* send(AGY_USAGE);
                yield* Deferred.succeed(followUpUsageSent, undefined);
                return undefined;
              }),
          },
        );
        const longCommand = {
          toolCallId: "call_long_build",
          kind: "execute",
          title: "node long_build.mjs",
          rawInput: {
            CommandLine: "node long_build.mjs",
            WaitMsBeforeAsync: 5000,
            NotificationTimeoutSeconds: 3600,
          },
        } as const;

        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");

        yield* agy.send(u.cmdDone(agy.command));
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) =>
            e.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            e.turnItem.status === "completed",
        );
        assert.lengthOf(agy.offers, 1);
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        const wake = yield* agy.thread.startTurn("wake", agy.continuation);
        yield* agy.send({
          sessionUpdate: "tool_call",
          ...longCommand,
          status: "in_progress",
        } as EffectAcpSchema.SessionUpdate);
        yield* agy.send(u.msg("Started the long build in the background."));
        yield* profile.writePlannerStep(1, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("31 minutes");
        assert.equal((yield* wake.awaitTerminal()).status, "completed");

        const followUp = yield* agy.thread.startTurn("is the build done?");
        yield* Deferred.await(followUpUsageSent);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* followUp.awaitTerminal()).status, "completed");
        // A recycle after the follow-up kills agy and with it the long build; the next send respawns it.
        yield* agy.thread.startTurn("next message");
        yield* TestClock.adjust("11 seconds");
        assert.equal(agy.spawnCount(), 1, "agy was restarted while the long build still ran");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["exits", "times out"] as const)(
    "reports the earlier turn's lost command before clearing it when the agent %s",
    (reason) =>
      Effect.gen(function* () {
        const profile = yield* makeAgyProfile("t3-agy-exit-bg-");
        const agy = yield* openRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          {
            profileDirectory: profile.dir,
            agentVersion: "1.5.29",
            holdsFirstPrompt: true,
            skipInitialUsage: true,
          },
        );
        const turn1 = yield* agy.thread.startTurn("turn 1");
        yield* agy.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message",
        );
        yield* profile.writePlannerStep(0, { status: 3 });
        yield* agy.send(AGY_USAGE);
        yield* TestClock.adjust("11 seconds");
        assert.equal((yield* turn1.awaitTerminal()).status, "completed");
        const eventsBeforeExit = agy.harness.events().length;
        const updatesBeforeExit = new Set(agy.harness.eventsOf("provider_thread.updated"));

        if (reason === "times out") {
          const next = yield* agy.thread.startTurn("Check progress.");
          yield* TestClock.adjust("15 minutes");
          assert.equal((yield* next.awaitTerminal()).status, "failed");
        } else {
          yield* agy.controller().terminate(acpTransportError("agent exited"));
        }
        const clearedThread = yield* agy.harness.awaitEventOf(
          "provider_thread.updated",
          (event) =>
            !updatesBeforeExit.has(event) &&
            (event.providerThread.pendingBackgroundTasks ?? []).length === 0,
        );
        assert.equal(
          agy.harness
            .turnItems(turn1)
            .find((i) => i.nativeItemRef?.nativeId === agy.command.toolCallId)?.status,
          "failed",
        );
        assert.lengthOf(agy.harness.eventsOf("background_work.lost"), 1);
        const afterExit = agy.harness.events().slice(eventsBeforeExit);
        const lostIndex = afterExit.findIndex((event) => event.type === "background_work.lost");
        const clearIndex = afterExit.findIndex(
          (event) =>
            event.type === "provider_thread.updated" &&
            (event.providerThread.pendingBackgroundTasks ?? []).length === 0,
        );
        assert.isAtLeast(lostIndex, 0);
        assert.isBelow(lostIndex, clearIndex);
        const lost = afterExit[lostIndex];
        assert.equal(lost?.type, "background_work.lost");
        if (lost?.type === "background_work.lost") {
          assert.deepEqual(lost.tasks, [
            {
              taskId: agy.command.toolCallId,
              kind: "command",
              description: agy.command.title,
              awaited: true,
            },
          ]);
        }
        assert.equal(clearedThread.providerThread.status, reason === "exits" ? "idle" : "active");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an open prompt running when PLANNER_RESPONSE still has pending tool calls", () =>
    Effect.gen(function* () {
      const profile = yield* makeAgyProfile("t3-agy-toolcall-");
      const agy = yield* openRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        {
          profileDirectory: profile.dir,
          agentVersion: "1.5.29",
          holdsFirstPrompt: true,
          skipInitialUsage: true,
        },
      );
      yield* agy.thread.startTurn("turn 1");
      yield* agy.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      yield* profile.writePlannerStep(0, { status: 3, withToolCall: true });
      yield* agy.send(AGY_USAGE);
      yield* TestClock.adjust("2 minutes");
      assert.lengthOf(agy.harness.terminals(), 0);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #47620 Stop on an unsettled prompt recycles the desynchronized agy process
  it.effect("recycles the Antigravity runtime after Stop on an unsettled prompt", () =>
    Effect.gen(function* () {
      const resumedSessions: Array<string> = [];
      const promptStarted = yield* Deferred.make<void>();
      const promptCancelled = yield* Deferred.make<void>();
      const agy = yield* openAgyHarness({
        runtime: (index) => ({
          onResumeSession: (id) => {
            resumedSessions.push(id);
            return Effect.succeed(agyStartResult(id));
          },
          onCancel: () => Deferred.succeed(promptCancelled, undefined).pipe(Effect.asVoid),
          onPrompt:
            index > 0
              ? () => Effect.succeed(END_TURN)
              : Effect.fn("stopRecycle.onPrompt")(function* () {
                  yield* Deferred.succeed(promptStarted, undefined);
                  yield* Deferred.await(promptCancelled);
                  return { stopReason: "cancelled" as const };
                }),
        }),
      });
      const turn1 = yield* agy.thread.startTurn("turn 1");
      yield* Deferred.await(promptStarted);
      yield* turn1.interrupt({ requestRuntimeRestart: true });
      assert.equal((yield* turn1.awaitTerminal()).status, "interrupted");
      assert.equal((yield* agy.thread.turn("turn 2")).terminal.status, "completed");
      assert.equal(agy.spawnCount(), 2);
      assert.deepEqual(resumedSessions, [SESSION_ID]);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #47620 cancel agy auto-resume before RestartContinuation prompts unless detached subagents run
  it.effect.each([
    {
      label: "cancels before a restart continuation on a freshly resumed session",
      restartContinuation: true,
      withDetachedSubagent: false,
      expectedOps: ["cancel", "prompt", "prompt"],
    },
    {
      label: "skips cancel when detached subagents are still at work on disk",
      restartContinuation: true,
      withDetachedSubagent: true,
      expectedOps: ["prompt", "prompt"],
    },
    {
      label: "skips cancel on a regular turn after session/resume",
      restartContinuation: false,
      withDetachedSubagent: false,
      expectedOps: ["prompt", "prompt"],
    },
  ] as const)("$label", ({ restartContinuation, withDetachedSubagent, expectedOps }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* makeAgyProfile("t3-agy-resume-");
      if (withDetachedSubagent)
        yield* profile.seedSubagent("child-1", { toolCallId: "call_child" });
      const ops: Array<"cancel" | "prompt"> = [];
      const agy = yield* openAgyHarness({
        profileDirectory: profile.dir,
        initialNativeThreadId: SESSION_ID,
        runtime: {
          onCancel: () => Effect.sync(() => void ops.push("cancel")),
          onPrompt: Effect.fn("resumeCancel.onPrompt")(function* () {
            ops.push("prompt");
            if (withDetachedSubagent && ops.length === 1) {
              yield* fileSystem
                .remove(path.join(profile.brainDir(SESSION_ID, "subagents"), "child-1.json"))
                .pipe(Effect.ignore);
            }
            return END_TURN;
          }),
        },
      });
      const turnOpts: AdapterHarness.StartTurnOptions = restartContinuation
        ? {
            createdBy: "agent",
            creationSource: "server",
            restartContinuationOfRunId: RunId.make("run:cut-short"),
          }
        : {};
      assert.equal(
        (yield* agy.thread.turn(
          restartContinuation ? "Continue where you left off." : "Hello",
          turnOpts,
        )).terminal.status,
        "completed",
      );
      assert.equal(
        (yield* agy.thread.turn(
          "second",
          restartContinuation ? { restartContinuationOfRunId: RunId.make("run:cut-short") } : {},
        )).terminal.status,
        "completed",
      );
      assert.deepEqual(ops, [...expectedOps]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapter forwarded child tool calls", () => {
  it.effect(
    "drops forwarded child tool updates without splitting replies, overwriting plans, or corrupting read repair",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedPath = path.join(process.cwd(), "package.json");
        const childId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        const rootRead = {
          toolCallId: "call_root_read",
          kind: "read",
          title: "Running client_view_file",
          locations: [{ path: sharedPath }],
        } as const;
        const agy = yield* openAgyHarness({
          runtime: {
            onPrompt: Effect.fn("forwardedChild.onPrompt")(function* (_p, _o, ctrl) {
              const emit = (update: EffectAcpSchema.SessionUpdate) =>
                ctrl.emitSessionUpdate(
                  normalizeAntigravitySessionUpdate({ sessionId: SESSION_ID, update }).update,
                );
              const serveRead = () =>
                ctrl.readTextFile({ sessionId: SESSION_ID, path: sharedPath }).pipe(Effect.orDie);

              // Early child fs/read_text_file arrives before its tool_call announcement.
              yield* serveRead();
              yield* emit({
                sessionUpdate: "tool_call",
                toolCallId: `${childId}:call_early_read`,
                kind: "read",
                title: "Running client_view_file",
                status: "in_progress",
                locations: [{ path: sharedPath }],
              });
              yield* emit(u.tcu(`${childId}:call_early_read`, "completed"));

              // Parent streams a reply while a background child runs tools, checklist updates, and reads.
              yield* emit(u.msg("**every "));
              yield* emit(u.tc(`${childId}:call_edit`, "Edit src/child.ts", "edit", "in_progress"));
              yield* emit({
                sessionUpdate: "tool_call_content_chunk",
                toolCallId: `${childId}:call_edit`,
                content: { type: "content", content: { type: "text", text: "child patch" } },
              } as EffectAcpSchema.SessionUpdate);
              yield* emit(u.tcu(`${childId}:call_edit`, "completed"));
              yield* emit(
                u.tc(`${childId}:call_steps`, "Run update_steps", "other", "in_progress", {
                  steps: [{ title: "Child checklist item", status: "in_progress" }],
                }),
              );
              yield* emit({
                sessionUpdate: "tool_call",
                toolCallId: `${childId}:call_read`,
                kind: "read",
                title: "Running client_view_file",
                status: "in_progress",
                locations: [{ path: sharedPath }],
              });
              yield* serveRead();
              yield* emit(u.tcu(`${childId}:call_read`, "completed"));
              yield* emit(u.msg("delegated worker**"));
              yield* emit(AGY_USAGE);

              // Root's own read of the same path must not consume the child's early read outcome.
              yield* emit({ sessionUpdate: "tool_call", ...rootRead, status: "in_progress" });
              yield* emit({ sessionUpdate: "tool_call_update", ...rootRead, status: "completed" });
              return END_TURN;
            }),
          },
        });

        yield* agy.thread.turn("summarize the delegated work");
        const events = agy.harness.events();

        const completedReplies = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.status === "completed"
            ? [event.turnItem.text]
            : [],
        );
        assert.deepEqual(completedReplies, ["**every delegated worker**"]);

        const leakedChildItems = events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId?.startsWith(`${childId}:`) === true,
        );
        assert.deepEqual(leakedChildItems, []);
        assert.deepEqual(agy.harness.eventsOf("plan.updated"), []);

        const rootReadStatuses = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === rootRead.toolCallId
            ? [event.turnItem.status]
            : [],
        );
        assert.deepEqual(rootReadStatuses, ["running", "completed"]);
      }).pipe(Effect.provide(layerSession)),
  );
});
